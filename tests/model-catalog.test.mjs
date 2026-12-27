import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describeModel, freeFirst, mergeCatalog } from "../src/capy/domain/model.mjs";
import { appModelEntries, isZeroCostFirstParty } from "../src/capy/application/app-free-models.mjs";
import { CatalogUseCase } from "../src/capy/application/catalog.mjs";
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
