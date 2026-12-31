import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CapyAuthPlugin } from "../index.mjs";
import { collectDiagnostics, formatDoctorReport, proxySummary, runtimeInfo } from "../scripts/doctor.mjs";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { CAPY_UPDATE_MANIFEST_URL, FALLBACK_DESKTOP_VERSION } from "../src/capy/adapters/capy/client-version.mjs";
import { CapyPublicClient } from "../src/capy/adapters/capy/public-client.mjs";
import { HeadlessDeviceRuntime } from "../src/capy/adapters/capy/device-tunnel.mjs";
import { MemoryCache } from "../src/capy/adapters/platform/memory-cache.mjs";
import { detectSqliteRuntime } from "../src/capy/adapters/platform/sqlite-adapter.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { buildUsage, money, UsageUseCase, withDeviceWindow } from "../src/capy/application/usage.mjs";
import { CapyError, createAdsNotLoadedError } from "../src/capy/domain/errors.mjs";
import { usage } from "../src/quota.mjs";

const mixed = { freeModelIds: ["free/a", "free/b"], hasPaidModels: true };

function routedShares(snapshot, model) {
  return usage(snapshot).windows.filter(w =>
    !w.aside && (!w.models || w.models.includes(model)) && !w.notModels?.includes(model)
  ).map(w => w.used);
}

test("无限额度优先，混合目录正余额保持单一可用窗口", () => {
  for (const balance of [{ unlimited: true }, { unlimited: true, remainingCents: 0 }]) {
    const value = buildUsage(null, balance, mixed);
    assert.equal(value.plan, "Unlimited");
    assert.deepEqual(value.windows, [{ name: "余额", used: 0, display: "无限额度", unit: "USD" }]);
  }
  const value = buildUsage({}, { remainingDollars: "12.5", currency: "usd", periodEnd: "2026-12-31" }, mixed);
  assert.equal(value.balance, "$12.50");
  assert.deepEqual(value.windows, [{
    name: "余额", used: 0, display: "$12.50 可用", unit: "USD", resetsAt: "2026-12-31T00:00:00.000Z"
  }]);
  assert.deepEqual(routedShares(value, "free/a"), [0]);
  assert.deepEqual(routedShares(value, "paid"), [0]);
  assert.equal(money(-2.5, "EUR"), "-EUR 2.50");
});

test("美元与美分别名支持数字和数字字符串，优先使用有效美元读数并保留零", () => {
  for (const name of ["remaining", "balance", "available", "credits"]) {
    for (const [unit, value] of [["Dollars", 3.25], ["Cents", 325]]) {
      for (const input of [value, ` ${value} `]) {
        const snapshot = buildUsage({}, { [name + unit]: input });
        assert.equal(snapshot.balance, "$3.25", name + unit);
        assert.equal(snapshot.windows[0].display, "$3.25 可用");
      }
    }
  }
  assert.equal(buildUsage({}, { remainingDollars: 0, availableDollars: 12, balanceCents: 100 }).balance, "$0");
  assert.equal(buildUsage({}, { remainingDollars: " ", balanceDollars: 4, remainingCents: 1 }).balance, "$4");
  assert.equal(buildUsage({}, { balanceDollars: Infinity, creditsCents: "1" }).balance, "$0.01");
});

test("非法余额不会变成耗尽状态，无目录时保留旧卡片及安全的时间处理", () => {
  for (const value of [null, undefined, true, false, NaN, Infinity, -Infinity, {}, [], "", " ", "1e999", "0x0", "3 USD"]) {
    const result = buildUsage(null, { remainingDollars: value, creditsCents: value, periodEnd: Infinity });
    assert.equal(result.balance, undefined);
    assert.equal(result.plan, undefined);
    assert.deepEqual(result.windows, [{ name: "余额", used: 0, display: "未返回余额 · 免费模型可用", unit: "USD" }]);
  }
  for (const freeModelIds of [null, "free", [], [1, " ", null, false]]) {
    const opts = { freeModelIds };
    assert.deepEqual(buildUsage({}, {}, opts), buildUsage({}, {}));
    assert.deepEqual(buildUsage({}, { balanceCents: 0 }, opts).windows, [
      { name: "余额", used: 100, display: "余额已用尽", unit: "USD" }
    ]);
  }
});

test("零余额、负余额隔离两类模型，免费路由独立于余额重置时间、Token 与设备", () => {
  const freeModelIds = Object.freeze([" free/a ", "", "free/b", null, 42, "free/a", "  "]);
  for (const wallet of [{ remainingDollars: 0 }, { balanceCents: "-50" }]) {
    const snapshot = buildUsage({ tokens: { inputTokens: 4 } }, { ...wallet, periodEnd: 1 }, { freeModelIds });
    assert.equal(snapshot.balance, wallet.balanceCents ? "-$0.50" : "$0");
    assert.deepEqual(snapshot.windows.slice(0, 2), [
      {
        name: "余额", used: 100, display: "余额已用尽", unit: "USD",
        notModels: mixed.freeModelIds, resetsAt: "1970-01-01T00:00:01.000Z"
      },
      { name: "免费模型", used: 0, display: "免费/广告模型可用", models: mixed.freeModelIds }
    ]);
    const full = withDeviceWindow(snapshot, { connected: false });
    assert.deepEqual(routedShares(full, "paid"), [100]);
    for (const model of mixed.freeModelIds) assert.deepEqual(routedShares(full, model), [0]);
  }
});

test("无余额且有免费模型时显示 Free (Ads)，混合目录仅确认免费模型可用", () => {
  const free = buildUsage({}, { remainingDollars: null }, { ...mixed, hasPaidModels: false });
  assert.deepEqual(free, {
    plan: "Free (Ads)", windows: [{ name: "免费模型", used: 0, display: "免费/广告模型可用" }]
  });
  const unknown = buildUsage(null, { creditsCents: "invalid" }, mixed);
  assert.equal(unknown.plan, "Free (Ads)");
  assert.deepEqual(unknown.windows[0].models, mixed.freeModelIds);
  assert.deepEqual(routedShares(unknown, "paid"), []);
  assert.deepEqual(routedShares(unknown, "free/b"), [0]);
});

test("Token 旧版文案兼容，传入目录后单位只显示一次，设备提示不参与路由", () => {
  const data = {
    from: "2026-12-01",
    tokens: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 120, cacheWriteTokens: 20 }
  };
  const display = "自 12/01 输入 1.2k（缓存读 120 / 写 20） / 输出 300";
  assert.equal(buildUsage(data, {}).windows[1].display, display + " tokens");
  const snapshot = buildUsage(data, {}, mixed);
  assert.deepEqual(snapshot.windows[1], { name: "Token", aside: true, used: 0, unit: "tokens", display });
  for (const [device, text] of [
    [{ connected: true, name: "demo" }, "已连接 · demo"],
    [{ connected: true }, "已连接"],
    [{ connected: false, name: "ignored" }, "未连接 · 对话时自动连接"]
  ]) {
    const copy = withDeviceWindow(snapshot, device);
    assert.deepEqual(copy.windows.at(-1), { name: "无头设备", used: 0, aside: true, display: text });
    assert.deepEqual(routedShares(copy, "free/b"), [0]);
    assert.equal(snapshot.windows.length, 2);
  }
  const error = { error: "offline", windows: [] };
  assert.deepEqual(withDeviceWindow(error, { connected: false }), error);
});

test("市场卡片前 60 字同时说明原生隧道占位 MCP 工具桥、跨端压缩、Agent 与配置提醒", () => {
  const packageJson = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  const registry = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../registry-entry.json", import.meta.url)), "utf8"));
  for (const text of [packageJson.description, registry.summary.zh]) {
    const head = text.slice(0, 58);
    for (const phrase of ["CapyBridge", "原生隧道", "占位MCP", "工具", "跨端压缩", "Agent", "免费模型", "bridge", "压缩阈值"])
      assert.ok(head.includes(phrase), `${phrase}: ${head}`);
    assert.match(head, /配bridge MCP.*压缩阈值/u);
    assert.ok(text.includes("Magpie") && text.includes("SQLite"));
  }
});

test("无头设备同步状态会显示在额度卡片，auth.usage 也沿用该状态", t => {
  const status = { value: "missing" };
  t.mock.method(ToolBridgeHub.prototype, "mcpSyncOverview", () => status.value);
  t.mock.method(HeadlessDeviceRuntime.prototype, "peek", () => ({ connected: true, name: "demo-device" }));
  return withPlugin(t, async plugin => {
    for (const [next, uid, expected] of [
      ["missing", "usage-missing", "已连接 · demo-device · 未检测到 MCP 同步（请在 Capy 配 bridge 占位 MCP）"],
      ["synced", "usage-synced", "已连接 · demo-device · MCP 已同步"],
      ["unknown", "usage-unknown", "已连接 · demo-device"],
    ]) {
      status.value = next;
      const card = await plugin.auth.usage(offlineAccount(uid));
      assert.equal(card.windows.at(-1).display, expected);
    }
  });
});

test("同账号按当前目录重建视图，原始读数按账号和 TTL 隔离，保留取消信号", async () => {
  let now = 0;
  const signal = new AbortController().signal;
  const calls = [];
  const useCase = new UsageUseCase({
    cache: new MemoryCache(() => now), cacheTtlMs: 10,
    publicApi: {
      async usage(id, received) {
        assert.equal(received, signal);
        calls.push("usage " + id);
        return {};
      },
      async balance(id, received) {
        assert.equal(received, signal);
        calls.push("balance " + id);
        return id === "first" ? { remainingCents: 0 } : {};
      }
    }
  });
  const load = opts => useCase.load("first", signal, opts);
  assert.equal((await load()).windows.length, 1);
  const value = await load(mixed);
  assert.deepEqual(value.windows[1].models, mixed.freeModelIds);
  value.windows[1].models.push("mutation");
  assert.deepEqual((await load({ freeModelIds: ["other"] })).windows[0].notModels, ["other"]);
  assert.deepEqual((await load(mixed)).windows[1].models, mixed.freeModelIds);
  assert.equal((await load()).windows[0].notModels, undefined);
  assert.deepEqual(calls, ["usage first", "balance first"]);
  assert.equal((await useCase.load("second", signal, mixed)).plan, "Free (Ads)");
  assert.equal((await useCase.load("second", signal, { ...mixed, hasPaidModels: false })).windows[0].models, undefined);
  assert.equal(calls.length, 4);
  now = 10;
  await load(mixed);
  assert.equal(calls.length, 6);
});

test("鉴权错误原样抛出，普通错误保留空窗口且不写入成功缓存", async () => {
  let failure;
  const useCase = new UsageUseCase({
    cache: new MemoryCache(),
    publicApi: {
      usage: async () => ({}),
      balance: async () => {
        if (failure) throw failure;
        return { creditsDollars: 2 };
      }
    }
  });
  for (const kind of ["sign_in_required", "session_expired"]) {
    failure = new CapyError(kind, "请登录");
    await assert.rejects(useCase.load("sample", undefined, mixed), error => error === failure);
  }
  failure = new Error("offline");
  assert.deepEqual(await useCase.load("sample"), { windows: [], error: "offline" });
  failure = null;
  assert.equal((await useCase.load("sample")).balance, "$2");
});

async function withState(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capy-doctor-test-"));
  try {
    return await run(dir, { MAGPIE_CAPY_STATE_DIR: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function offlineAccount(uid = "demo") {
  return async () => ({
    type: "oauth", uid, access: uid,
    refresh: { clientJwt: "offline", sessionId: uid, orgId: "offline", userId: uid }
  });
}

function withPlugin(t, run, { models, appModels, balance, option, options } = {}) {
  return withState(async (dir, env) => {
    const overrides = {
      ...env, MAGPIE_CAPY_COMPACTION_BRIDGE: "0", MAGPIE_CAPY_PROVIDER_ID: "capy",
      MAGPIE_CAPY_WAIT_ON_ADS: undefined, MAGPIE_CAPY_OPEN_ON_ADS: undefined,
      MAGPIE_CAPY_ADS_WAIT_MS: undefined, MAGPIE_CAPY_ADS_RETRY_MS: undefined,
      MAGPIE_CAPY_ADS_KEEPALIVE_MS: undefined
    };
    const previous = new Map(Object.keys(overrides).map(key => [key, process.env[key]]));
    const set = (key, value) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    const app = CapyAppClient.prototype;
    const api = CapyPublicClient.prototype;
    const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("禁止联网"); });
    t.mock.method(app, "sessionJwt", async () => "offline");
    t.mock.method(app, "listAppModels", appModels ?? (async () => []));
    t.mock.method(app, "listModelsRouting", async () => ({}));
    t.mock.method(api, "listModels", models ?? (async () => [{ id: "paid" }]));
    t.mock.method(api, "usage", async () => ({ tokens: { inputTokens: 4 } }));
    t.mock.method(api, "balance", balance ?? (async () => ({ remainingDollars: 0 })));
    let plugin;
    try {
      for (const [key, value] of Object.entries(overrides)) set(key, value);
      plugin = await CapyAuthPlugin({ magpie: { option } }, {
        deviceId: "offline-device", proxy: false, prewarmDevice: false, ...options
      });
      await run(plugin, dir);
      assert.equal(network.mock.callCount(), 0);
    } finally {
      try { await plugin?.dispose(); } finally {
        for (const [key, value] of previous) set(key, value);
      }
    }
  });
}

test("auth.usage 合并公共与 App 目录，零余额只影响付费模型", t => withPlugin(t, async plugin => {
  const card = await plugin.auth.usage(offlineAccount());
  assert.equal(card.balance, "$0");
  assert.deepEqual(card.windows[0].notModels, ["app-free"]);
  assert.deepEqual(card.windows[1].models, ["app-free"]);
  assert.deepEqual(routedShares(card, "paid"), [100]);
  assert.deepEqual(routedShares(card, "app-free"), [0]);
  assert.equal(card.windows.at(-1).name, "无头设备");
}, {
  appModels: async () => [{ id: "app-free", auth: "capy", pricing: { input: 0, output: 0 } }]
}));

test("auth.usage 区分纯免费与余额未知的混合账号，按账号隔离", t => withPlugin(t, async plugin => {
  const free = await plugin.auth.usage(offlineAccount("free"));
  assert.equal(free.plan, "Free (Ads)");
  assert.equal(free.windows[0].display, "免费/广告模型可用");
  assert.equal(free.windows[0].models, undefined);
  const both = await plugin.auth.usage(offlineAccount("mixed"));
  assert.deepEqual(both.windows[0].models, ["public-free"]);
  assert.deepEqual(routedShares(both, "paid"), []);
}, {
  models: async id => [{ id: "public-free", billing: "free" }, ...id === "mixed" ? [{ id: "paid" }] : []],
  balance: async () => ({ remainingDollars: null })
}));

test("auth.usage 目录失败不跨账号使用落盘快照，仍保留余额接口的鉴权错误", t => withPlugin(t, async (plugin, dir) => {
  await plugin.auth.usage(offlineAccount("first"));
  assert.ok(fs.existsSync(path.join(dir, "model-catalog.json")));
  const card = await plugin.auth.usage(offlineAccount("second"));
  assert.equal(card.windows[0].used, 100);
  assert.equal(card.windows[0].notModels, undefined);
  assert.ok(!card.windows.some(w => w.name === "免费模型"));
  assert.equal((await plugin.auth.usage(offlineAccount("expired"))).signIn, "expired");
}, {
  models: async id => {
    if (id === "first") return [{ id: "other-free", free: true }];
    throw new Error("offline");
  },
  balance: async id => {
    if (id === "expired") throw new CapyError("session_expired", "请登录");
    return { balanceCents: 0 };
  }
}));

test("auth.usage 不被挂起的目录阻塞，单独的等待上限不取消共享查询", t => {
  let signal;
  return withPlugin(t, async plugin => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const card = plugin.auth.usage(offlineAccount());
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(2000);
    assert.equal((await card).balance, "$0");
    assert.equal(signal.aborted, false);
  }, {
    models: async () => [],
    appModels: async (_jwt, _org, sig) => {
      signal = sig;
      return new Promise(resolve => sig.addEventListener("abort", () => resolve([]), { once: true }));
    }
  });
});

async function blockedRequest(loader) {
  const response = await loader.fetch("https://example.invalid/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "paid", messages: [{ role: "user", content: "demo" }] })
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "ads_not_loaded");
}

test("auth.loader 构造选项可以覆盖界面开启等待，环境变量 0 仍可关闭", t => {
  const opened = [];
  t.mock.method(CapyAppClient.prototype, "createJam", async () => { throw createAdsNotLoadedError(); });
  return withPlugin(t, async plugin => {
    const loader = await plugin.auth.loader(offlineAccount());
    await blockedRequest(loader);
    assert.equal(opened.length, 1);
    process.env.MAGPIE_CAPY_WAIT_ON_ADS = "0";
    await blockedRequest(loader);
    assert.equal(opened.length, 1);
  }, { option: () => false, options: { waitOnAds: true, openUrl: url => opened.push(url) } });
});

test("auth.loader 每回合读取 wait-on-ads，环境变量优先于构造选项与界面，打开链接走注入钩子", async t => {
  const opened = [];
  let ui = false;
  const config = t.mock.method(ChatUseCase.prototype, "adsResumeConfig");
  t.mock.method(CapyAppClient.prototype, "createJam", async () => { throw createAdsNotLoadedError(); });
  await withPlugin(t, async plugin => {
    const option = plugin.auth.options.find(item => item.key === "wait-on-ads");
    assert.equal(option.default, false);
    assert.equal(option.placement, "top");
    assert.equal(option.label, "广告拦截时等待并自动续跑");
    const loader = await plugin.auth.loader(offlineAccount());
    async function blocked() {
      await blockedRequest(loader);
      return config.mock.calls.at(-1).result;
    }
    assert.equal((await blocked()).waitOnAds, false);
    ui = true;
    assert.equal((await blocked()).waitOnAds, true);
    assert.equal(opened.length, 1);
    assert.match(opened[0], /^https:\/\/capy\.ai\/threads\/jam_[\w-]+$/u);
    process.env.MAGPIE_CAPY_WAIT_ON_ADS = "0";
    assert.equal((await blocked()).waitOnAds, false);
    assert.equal(opened.length, 1);
    ui = false;
    process.env.MAGPIE_CAPY_WAIT_ON_ADS = "1";
    process.env.MAGPIE_CAPY_OPEN_ON_ADS = "0";
    process.env.MAGPIE_CAPY_ADS_WAIT_MS = "12000";
    process.env.MAGPIE_CAPY_ADS_RETRY_MS = "3000";
    process.env.MAGPIE_CAPY_ADS_KEEPALIVE_MS = "2000";
    assert.deepEqual(await blocked(), {
      waitOnAds: true, openOnAds: false, waitMs: 12000, retryMs: 3000, keepaliveMs: 2000
    });
    assert.equal(opened.length, 1);
  }, {
    option: (id, key) => id === "capy" && key === "wait-on-ads" ? ui : undefined,
    options: { openUrl: url => opened.push(url), adsWaitMs: 6000 }
  });
});

const marker = "do-not-display";
const proxyEnv = {
  MAGPIE_CAPY_PROXY: [`https://fixture:${marker}`, `proxy.example.org:9443/${marker}?q=${marker}#frag`].join("@"),
  HTTPS_PROXY: ["http://fixture:encoded%40value", "localhost"].join("@"),
  HTTP_PROXY: "socks5://[::1]:1081/private",
  NO_PROXY: `localhost,${marker}`
};

function assertClean(text) {
  assert.doesNotMatch(text, /do-not-display|capy-doctor-test-|fixture|encoded|private|#frag|@|[a-z]:[\\/]+Users[\\/]/iu);
}

test("doctor 校验 Node 支持区间及 Bun 声明的兼容版本", () => {
  for (const node of ["22.19.0", "22.24.1", "24.0.0", "25.1.2", "26.0.0"]) {
    assert.equal(runtimeInfo({ node }).nodeSupported, true, node);
  }
  for (const node of ["20.19.1", "22.18.9", "23.9.0", "24.0.0-rc.1", null]) {
    assert.equal(runtimeInfo({ node }).nodeSupported, false);
  }
  assert.deepEqual(runtimeInfo({ bun: "1.3.1", node: "22.19.0" }), {
    name: "bun", version: "1.3.1", nodeVersion: "22.19.0", nodeRange: "^22.19.0 || >=24.0.0", nodeSupported: true
  });
});

test("doctor 只披露代理协议、主机和端口，不披露例外列表和非法配置", () => {
  const config = proxySummary(proxyEnv);
  assertClean(JSON.stringify(config));
  assert.equal(config.MAGPIE_CAPY_PROXY.endpoint, "https://proxy.example.org:9443");
  assert.equal(config.HTTPS_PROXY.endpoint, "http://localhost:80");
  assert.equal(config.HTTP_PROXY.endpoint, "socks5://[::1]:1081");
  assert.deepEqual(config.NO_PROXY, { configured: true });
  const disabled = proxySummary({ MAGPIE_CAPY_PROXY: " OFF ", https_proxy: "https://localhost" });
  assert.equal(disabled.MAGPIE_CAPY_PROXY.disabled, true);
  assert.equal(disabled.HTTPS_PROXY.endpoint, "https://localhost:443");
  assert.equal(disabled.HTTP_PROXY.configured, false);
  for (const raw of [marker, "http://[", "file:///" + marker, "custom://" + marker, "http://invalid port"]) {
    assert.deepEqual(proxySummary({ HTTP_PROXY: raw }).HTTP_PROXY, { configured: true, endpoint: null });
  }
  for (const separator of ["/", "\\", "?", "#"]) {
    const raw = ["https://" + marker + separator + "fixture", "localhost:8080"].join("@");
    assert.deepEqual(proxySummary({ HTTPS_PROXY: raw }).HTTPS_PROXY, { configured: true, endpoint: null });
  }
});

test("doctor 离线只读取版本文件，统计两种会话存储和缓存龄，不打开密钥或联网", t => withState(async (dir, env) => {
  const at = new Date("2026-12-01T00:00:00Z");
  const versionFile = path.join(dir, "desktop-version.json");
  const sensitive = JSON.stringify({ example: marker });
  for (const name of [
    "conversations.sqlite", `threads-${marker}.json`, "threads-other.json", "threads-other.json.tmp",
    "client-tools.json", "model-catalog.json", `headless-${marker}.json`, "compaction-bridge.json"
  ]) fs.writeFileSync(path.join(dir, name), sensitive);
  fs.writeFileSync(versionFile, JSON.stringify({ version: "0.9.2", extra: marker }));
  fs.utimesSync(versionFile, at, at);
  fs.mkdirSync(path.join(dir, "threads-dir.json"));
  const metadata = () => fs.readdirSync(dir).map(name => {
    const stat = fs.lstatSync(path.join(dir, name));
    return [name, stat.size, stat.mtimeMs];
  });
  const before = metadata();
  const originalRead = fs.readFileSync;
  const reads = [];
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    reads.push(path.basename(file));
    if (file !== versionFile) throw new Error("禁止读取");
    return originalRead(file, ...args);
  });
  const asyncRead = t.mock.method(fs.promises, "readFile", async () => { throw new Error("禁止读取"); });
  const fetchImpl = t.mock.fn(() => { throw new Error("禁止联网"); });
  const report = await collectDiagnostics({ ...env, ...proxyEnv, MAGPIE_CAPY_STORE: "file" }, {
    offline: true, platform: "linux", now: at.getTime() + 7200000, fetchImpl
  });
  assert.deepEqual(reads, ["desktop-version.json"]);
  assert.equal(asyncRead.mock.callCount(), 0);
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.deepEqual(metadata(), before);
  assert.equal(report.state.status, "ok");
  assert.equal(report.state.sqlite, true);
  assert.equal(report.state.threads, 2);
  assert.equal(report.state.caches["desktop-version.json"].ageSeconds, 7200);
  for (const name of ["client-tools.json", "model-catalog.json"]) {
    assert.equal(report.state.caches[name].status, "ok");
    assert.ok(report.state.caches[name].ageSeconds >= 0);
  }
  assert.equal(report.gitBash, "skipped");
  assert.equal(report.storage.driver, detectSqliteRuntime());
  assert.equal(report.storage.sqliteWal, detectSqliteRuntime() !== "none");
  assert.equal(report.storage.backend, "file");
  assert.equal(report.desktop.status, "offline");
  assert.equal(report.desktop.cached, "0.9.2");
  assert.equal(report.desktop.fallback, FALLBACK_DESKTOP_VERSION);
  const text = formatDoctorReport(report);
  assert.match(text, /desktop-version\.json 2 小时前/u);
  assert.match(text, /threads-\*\.json 2 份/u);
  assertClean(text);
  assertClean(JSON.stringify(report));
}));

test("doctor 检测缺失、默认及非目录状态，跳过桌面端私有目录，不创建文件", () => withState(async (dir, env) => {
  const options = { offline: true, platform: "linux" };
  const defaults = { XDG_STATE_HOME: dir };
  const missing = await collectDiagnostics(defaults, options);
  assert.deepEqual(missing.state, { status: "missing", source: "default" });
  assert.deepEqual(fs.readdirSync(dir), []);
  const base = path.join(dir, "magpie-capy-desktop");
  fs.mkdirSync(base);
  const empty = await collectDiagnostics(defaults, options);
  assert.equal(empty.state.sqlite, false);
  assert.equal(empty.state.threads, 0);
  assert.equal(empty.state.caches["model-catalog.json"].status, "missing");
  const file = path.join(dir, marker);
  fs.writeFileSync(file, marker);
  const bad = await collectDiagnostics({ MAGPIE_CAPY_STATE_DIR: file }, options);
  assert.equal(bad.state.status, "notDirectory");
  assertClean(formatDoctorReport(bad));
  const blocked = await collectDiagnostics({ APPDATA: dir, MAGPIE_CAPY_STATE_DIR: path.join(dir, "Capy") }, options);
  assert.equal(blocked.state.status, "skipped");
  const versionFile = path.join(dir, "desktop-version.json");
  fs.writeFileSync(versionFile, JSON.stringify({ version: marker }));
  const invalid = await collectDiagnostics(env, options);
  assert.equal(invalid.desktop.cached, null);
  assertClean(JSON.stringify(invalid));
}));

test("doctor Windows 探测 Git Bash 及 DSH 和 Codex 提示，不执行程序", () => withState(async (dir, env) => {
  const windows = { ...env, ProgramFiles: dir, "ProgramFiles(x86)": dir, LOCALAPPDATA: dir };
  const options = { offline: true, platform: "win32" };
  const missing = await collectDiagnostics(windows, options);
  assert.equal(missing.gitBash, "missing");
  assert.match(formatDoctorReport(missing), /Git Bash .*DSH PowerShell.*Codex exec_command/u);
  const bin = path.join(dir, "Programs", "Git", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "bash.exe"), marker);
  const found = await collectDiagnostics(windows, options);
  assert.equal(found.gitBash, "ok");
  assertClean(formatDoctorReport(found));
}));

test("doctor 模拟公开清单比较版本，4 秒超时，丢弃网络错误与无效正文", t => withState(async (dir, env) => {
  fs.writeFileSync(path.join(dir, "desktop-version.json"), JSON.stringify({ version: "0.9.1" }));
  const deadlines = [];
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", ms => {
    deadlines.push(ms);
    return controller.signal;
  });
  const request = t.mock.fn(async () => ({ ok: true, text: async () => `version: 0.10.0\nextra: ${marker}` }));
  const online = await collectDiagnostics(env, { fetchImpl: request });
  assert.deepEqual(deadlines, [4000]);
  assert.equal(request.mock.callCount(), 1);
  const [url, init] = request.mock.calls[0].arguments;
  assert.equal(url, CAPY_UPDATE_MANIFEST_URL);
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "error");
  assert.equal(init.signal, controller.signal);
  assert.equal(online.desktop.latest, "0.10.0");
  assert.equal(online.desktop.cachedComparison, "older");
  assertClean(JSON.stringify(online));
  const manifest = async version => collectDiagnostics(env, {
    fetchImpl: async () => ({ ok: true, text: async () => "version: " + version })
  });
  assert.equal((await manifest(FALLBACK_DESKTOP_VERSION)).desktop.fallbackComparison, "same");
  assert.equal((await manifest("0.9.0")).desktop.cachedComparison, "newer");
  const invalid = await manifest(marker);
  assert.equal(invalid.desktop.status, "invalid");
  assertClean(formatDoctorReport(invalid));
  for (const fetchImpl of [
    async () => { throw new Error(marker); },
    async () => ({ ok: false, status: 503, statusText: marker })
  ]) {
    const failed = await collectDiagnostics(env, { fetchImpl });
    assert.equal(failed.desktop.status, "unavailable");
    assertClean(JSON.stringify(failed));
  }
  const timedOut = await collectDiagnostics(env, {
    fetchImpl: async () => ({ ok: true, text() { controller.abort(); throw new Error(marker); } })
  });
  assert.equal(timedOut.desktop.status, "timeout");
  assertClean(formatDoctorReport(timedOut));
  assert.deepEqual(fs.readdirSync(dir), ["desktop-version.json"]);
}));

test("doctor --offline 直接运行文本与 JSON，清单完整且不回显路径、账户或代理凭据", () => withState((dir, env) => {
  const script = fileURLToPath(new URL("../scripts/doctor.mjs", import.meta.url));
  fs.writeFileSync(path.join(dir, "compaction-bridge.json"), marker);
  fs.writeFileSync(path.join(dir, "headless-demo.json"), marker);
  for (const json of [false, true]) {
    const args = ["--no-warnings", script, "--offline"];
    if (json) args.push("--json");
    const child = spawnSync(process.execPath, args, {
      env: { ...env, ...proxyEnv, SystemRoot: process.env.SystemRoot, LOCALAPPDATA: dir, APPDATA: dir },
      encoding: "utf8", timeout: 10000, windowsHide: true
    });
    assert.equal(child.status, 0);
    assert.equal(child.stderr, "");
    assertClean(child.stdout);
    for (const item of [
      "stdio MCP", "Name: CapyBridge", "Key: bridge", "Command: node -e 0",
      "Project: All projects", "Compact at: 1,048,576", "Instructions: 留空"
    ]) assert.ok(child.stdout.includes(item), item);
    if (json) {
      const report = JSON.parse(child.stdout);
      assert.equal(report.state.status, "ok");
      assert.equal(report.desktop.status, "offline");
      assert.equal(report.proxies.MAGPIE_CAPY_PROXY.endpoint, "https://proxy.example.org:9443");
    } else {
      assert.match(child.stdout, /CapyBridge 自检.*离线跳过.*Capy 端必配核对清单/su);
    }
  }
}));
