import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describeModel, freeFirst, mergeCatalog } from "../src/capy/domain/model.mjs";
import { AppFreeModelCache, appModelEntries, appModelRefresh, isZeroCostFirstParty } from "../src/capy/application/app-free-models.mjs";
import { CatalogUseCase, ModelCatalogService } from "../src/capy/application/catalog.mjs";
import { ModelSnapshotStore } from "../src/capy/adapters/capy/model-snapshot-store.mjs";
import { CapyPublicClient } from "../src/capy/adapters/capy/public-client.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

function tmpDir() {
  return mkdtempSync(path.join(os.tmpdir(), "capy-model-catalog-"));
}

test("describeModel：免费标记来自实时 billing，上限来自实时 limits，未知模型不虚报多模态", () => {
  const free = describeModel({ id: "particle/particle-1", name: "Particle-1", billing: "Free", reasoningModes: ["none", "low"] }, { toolsEnabled: true });
  assert.equal(free.free, true);
  assert.equal(free.capabilities.image, false);
  assert.equal(free.capabilities.pdf, false);
  assert.deepEqual(free.reasoningModes, ["none", "low"]);

  const paid = describeModel({ id: "google/gemini-4-argon", name: "Gemini 4 Argon", billing: "Capy API", reasoningModes: ["low", "medium", "high"] }, { toolsEnabled: true });
  assert.equal(paid.free, false);
  assert.equal(paid.capabilities.image, false, "实时接口没有声明多模态时按纯文本处理");

  const app = describeModel({ id: "openai/gpt-6.3-astra", name: "GPT", efforts: ["low", "high"], limits: { context: 1050000, output: 128000 }, free: false, ads: true }, { toolsEnabled: false });
  assert.equal(app.free, false);
  assert.equal(app.ads, true);
  assert.equal(app.contextLimit, 1050000);
  assert.equal(app.outputLimit, 128000);
  assert.deepEqual(app.reasoningModes, ["low", "high"]);
  assert.equal(app.capabilities.tools, false);
});

test("mergeCatalog：公共目录 + app 目录取并集，推理档并集、app 上限优先、app 独有模型追加", () => {
  const pub = [
    { id: "anthropic/claude-haiku-4-5", name: "Claude Haiku 4.5", billing: "Capy API", reasoningModes: ["none", "low", "medium", "high"] },
    { id: "particle/particle-1", name: "Particle-1", billing: "Free", reasoningModes: ["none", "low", "medium", "high"] },
  ];
  const app = [
    { id: "anthropic/claude-haiku-4-5", name: "Haiku app", reasoningModes: ["low", "high"], contextLimit: 200000, outputLimit: 64000, free: false },
    { id: "particle/particle-1", name: "Particle-1", reasoningModes: ["low", "medium", "high"], contextLimit: 1048576, outputLimit: 131072, free: true },
    { id: "deepseek/deepseek-v4.1-flash-1214-ads", name: "DeepSeek V4.1 Flash 1214", reasoningModes: ["none", "low", "high", "max"], contextLimit: 1048576, outputLimit: 65536, free: true, ads: true },
  ];
  const merged = mergeCatalog(pub, app);
  assert.equal(merged.length, 3, "app 独有模型要追加，不能丢");
  const haiku = merged.find((m) => m.id === "anthropic/claude-haiku-4-5");
  assert.deepEqual(haiku.reasoningModes, ["none", "low", "medium", "high"], "公共目录独有的推理档不能丢");
  assert.equal(haiku.contextLimit, 200000);
  assert.equal(haiku.name, "Claude Haiku 4.5");
  const particle = merged.find((m) => m.id === "particle/particle-1");
  assert.equal(particle.free, true);
  assert.equal(particle.contextLimit, 1048576);
  const ads = merged.find((m) => m.id === "deepseek/deepseek-v4.1-flash-1214-ads");
  assert.equal(ads.free, true);
  assert.equal(ads.ads, true);
  assert.equal(ads.outputLimit, 65536);

  const sorted = freeFirst(merged.map((m) => describeModel(m, { toolsEnabled: true })));
  assert.equal(sorted[0].free, true);
  assert.equal(sorted[0].id, "particle/particle-1");
});

test("appModelEntries：只收第一方可用的实时模型，免费/广告标记来自实时 pricing/ads", () => {
  const entries = appModelEntries([
    { id: "deepseek/deepseek-v4.1-flash-1214-ads", name: "1214", auth: "capy", byok: false, ads: true, efforts: ["none", "low"], limits: { context: 1048576, output: 65536 }, pricing: { input: 0, output: 0, cacheRead: 0 } },
    { id: "zai/glm-5.3-flash-ads", name: "glm paid", auth: "capy", byok: false, ads: true, pricing: { input: 0.1, output: 0.2 } },
    { id: "byok/model", name: "byok", auth: "capy", byok: true, pricing: { input: 0, output: 0 } },
    { id: "down/model", name: "down", auth: "capy", unavailable: "region", pricing: { input: 0, output: 0 } },
    { id: "other/model", name: "other", auth: "openrouter", pricing: { input: 0, output: 0 } },
  ]);
  assert.deepEqual(entries.map((m) => m.id), ["deepseek/deepseek-v4.1-flash-1214-ads", "zai/glm-5.3-flash-ads"]);
  assert.equal(entries[0].free, true);
  assert.equal(entries[0].ads, true);
  assert.equal(entries[0].contextLimit, 1048576);
  assert.equal(entries[1].free, false, "app 明确收费的模型不能标免费");
  assert.equal(isZeroCostFirstParty({ id: "x", auth: "capy", pricing: { input: 0, output: 0 } }), true);
});

test("CatalogUseCase：只信实时 /models，不再回退任何静态表", async () => {
  const publicPort = {
    async listModels() {
      return { items: [{ id: "particle/particle-1", name: "Particle-1", billing: "Free", reasoningModes: ["low", "high"] }, { id: "openai/gpt-5.4", name: "GPT-5.4", billing: "Capy API", reasoningModes: ["low", "high"] }] };
    },
  };
  const catalog = new CatalogUseCase({ publicPort, toolsEnabled: true });
  const snapshot = await catalog.load("key-1");
  assert.equal(snapshot.models.length, 2);
  assert.equal(snapshot.models[0].id, "particle/particle-1");
  assert.equal(snapshot.models[0].free, true);
  assert.equal(snapshot.models[1].free, false);
  assert.equal(snapshot.models[1].contextLimit, undefined, "实时接口没给的上下文不猜");

  const failing = new CatalogUseCase({
    publicPort: { async listModels() { throw new CapyError("upstream_unavailable", "boom"); } },
    toolsEnabled: true,
  });
  await assert.rejects(() => failing.load("key-2"), (error) => error instanceof CapyError && error.kind === "upstream_unavailable");

  const unauthorized = new CatalogUseCase({
    publicPort: { async listModels() { throw new CapyError("session_expired", "bad key", { status: 401 }); } },
    toolsEnabled: true,
  });
  await assert.rejects(() => unauthorized.load("key-3"), (error) => error instanceof CapyError && error.kind === "session_expired");
});

test("CatalogUseCase：同 key 并发只打一次实时接口", async () => {
  let calls = 0;
  const catalog = new CatalogUseCase({
    publicPort: {
      async listModels() {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { items: [{ id: "particle/particle-1", name: "Particle-1", billing: "Free" }] };
      },
    },
    toolsEnabled: true,
  });
  const [a, b] = await Promise.all([catalog.load("same-key"), catalog.load("same-key")]);
  assert.equal(calls, 1);
  assert.equal(a.models[0].id, "particle/particle-1");
  assert.equal(b.models[0].id, "particle/particle-1");
});

test("public-client rawModels 保留实时 billing 与上限字段", async () => {
  const client = new CapyPublicClient(async () => new Response(JSON.stringify({
    items: [
      { id: "particle/particle-1", name: "Particle-1", billing: "Free", route: "capy", reasoningModes: ["low"], contextLimit: 1000 },
      { id: "openai/gpt-5.4", name: "GPT-5.4", billing: "Capy API", reasoningModes: ["high"] },
    ],
    default: { modelId: "openai/gpt-5.4", source: "platform", skipped: [] },
  }), { status: 200, headers: { "content-type": "application/json" } }));
  const live = await client.listModels("token");
  assert.equal(live.items.length, 2);
  assert.equal(live.items[0].billing, "Free");
  assert.equal(live.items[0].contextLimit, 1000);
  assert.equal(live.items[1].billing, "Capy API");
  assert.equal(live.default.modelId, "openai/gpt-5.4");
});

test("ModelSnapshotStore：实时目录快照可落盘回读；缺失或损坏时返回空表", () => {
  const dir = tmpDir();
  try {
    const store = new ModelSnapshotStore({ dir });
    assert.deepEqual(store.load(), []);
    const models = [describeModel({ id: "particle/particle-1", name: "Particle-1", billing: "Free", reasoningModes: ["low"], limits: { context: 1048576, output: 131072 } }, { toolsEnabled: true })];
    store.save(models);
    const loaded = store.load();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, "particle/particle-1");
    assert.equal(loaded[0].free, true);
    assert.equal(loaded[0].contextLimit, 1048576);
    assert.equal(loaded[0].reasoningModes[0], "low");
    writeFileSync(path.join(dir, "model-catalog.json"), "{broken", "utf8");
    assert.deepEqual(store.load(), []);
    assert.match(readFileSync(path.join(dir, "model-catalog.json"), "utf8"), /broken/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelCatalogService：App 明确下线后，models 降级不从磁盘或旧可见目录复活", async () => {
  const dir = tmpDir();
  let phase = 0;
  let now = 0;
  const session = { uid: "catalog-user", orgId: "catalog-org", accessToken: "catalog-token" };
  const service = new ModelCatalogService({
    snapshotDir: dir,
    cache: undefined,
    appFreeCache: new AppFreeModelCache({ ttlMs: 0, now: () => now }),
    publicPort: {
      async listModels() {
        if (phase) throw new Error("offline");
        return { items: [{ id: "retired/model" }, { id: "live/model" }] };
      },
    },
    appModelLoader: async () => phase
      ? appModelRefresh(
        { status: "fulfilled", value: [{ id: "retired/model", unavailable: "region" }] },
        { status: "fulfilled", value: { credentials: [] } },
      )
      : appModelRefresh(
        { status: "fulfilled", value: [{ id: "retired/model", pricing: { input: 0, output: 0 } }] },
        { status: "fulfilled", value: { credentials: [{ ticks: [{ models: [{ entryId: "retired/model" }] }] }] } },
      ),
  });
  try {
    assert.deepEqual((await service.loadCatalogFor(session)).models.map(model => model.id).sort(), ["live/model", "retired/model"]);
    phase = 1;
    now += 1;
    const degraded = await service.loadCatalogFor(session, undefined, { scope: "models" });
    assert.deepEqual(degraded.models.map(model => model.id), ["live/model"]);
    assert.deepEqual(service.snapshotModels().map(model => model.id).sort(), ["live/model", "retired/model"]);

    // usage 禁止读取共享磁盘快照及可能混入快照的 visibleCatalogs；此处公共源离线且旧 App 模型已被明确下线，应直接拒绝。
    await assert.rejects(
      () => service.loadCatalogFor(session, undefined, { scope: "usage" }),
      { kind: "upstream_unavailable" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelCatalogService：models 降级读入磁盘快照后，同账号 usage 不得经 visibleCatalogs 泄漏快照", async () => {
  const dir = tmpDir();
  const session = { uid: "second-user", orgId: "second-org", accessToken: "[REDACTED_TOKEN]" };
  const store = new ModelSnapshotStore({ dir });
  store.save([describeModel({ id: "other/free-ads", billing: "Free" }, { toolsEnabled: true })]);
  const service = new ModelCatalogService({
    snapshotStore: store,
    cache: undefined,
    publicPort: {
      async listModels() {
        return { items: [{ id: "paid/model" }] };
      },
    },
    appModelLoader: async () => appModelRefresh(
      { status: "rejected", reason: Object.assign(new Error("unauthorized"), { status: 401 }) },
      { status: "rejected", reason: new Error("skipped") },
    ),
  });
  try {
    const models = await service.loadCatalogFor(session, undefined, { scope: "models" });
    assert.deepEqual(models.models.map(model => model.id).sort(), ["other/free-ads", "paid/model"]);
    const usage = await service.loadCatalogFor(session, undefined, { scope: "usage" });
    assert.deepEqual(usage.models.map(model => model.id), ["paid/model"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelCatalogService：Clerk 换票 401 时 usage 向上抛鉴权失效，models 仍降级保留快照", async () => {
  const dir = tmpDir();
  const session = { uid: "clerk-401-user", orgId: "clerk-401-org", accessToken: "[REDACTED_TOKEN]" };
  const store = new ModelSnapshotStore({ dir });
  store.save([describeModel({ id: "snap/free-ads", billing: "Free" }, { toolsEnabled: true })]);
  const service = new ModelCatalogService({
    snapshotStore: store,
    cache: undefined,
    publicPort: {
      async listModels() {
        return { items: [{ id: "paid/model" }] };
      },
    },
    appModelLoader: async () => {
      throw new CapyError("session_expired", "Capy 会话换票失败（HTTP 401），请重新登录");
    },
  });
  try {
    const models = await service.loadCatalogFor(session, undefined, { scope: "models" });
    assert.deepEqual(models.models.map(model => model.id).sort(), ["paid/model", "snap/free-ads"]);
    await assert.rejects(
      () => service.loadCatalogFor(session, undefined, { scope: "usage" }),
      { kind: "session_expired" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
