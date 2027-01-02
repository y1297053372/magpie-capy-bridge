// tests/mount.test.mjs —— 入口 / 九钩子挂载契约
//
// 结构参照 magpie-loomy-auth/tests/mount.test.mjs（MIT），针对 Capy 插件：
//   ① 入口只导出一个函数（magpie 会把每个函数导出都当插件工厂调用）
//   ② _internal 是对象（helper 不暴露成插件）
//   ③ 九项钩子齐全
//   ④ config() 未登录也有模型（否则卡片显示 "0 models"）
//   ⑤ authorize() 是 async 且立刻返回形状（不在这里触发真实登录）
//   ⑥ loader() 给 baseURL / apiKey / fetch
//   ⑦ usage 构造器可用，窗口形状符合契约
//
// 全部离线；不需要 magpie 进程、不需要凭据。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import * as entry from "../index.mjs"
import { _internal } from "../index.mjs"
import { RuntimeLifecycle } from "../src/capy/adapters/host/http-gateway.mjs"
import { usage, usageWindow } from "../src/quota.mjs"

process.env.MAGPIE_CAPY_THREAD_PERSIST = "0"
// 模型目录只来自实时接口；离线测试用一份「实时快照」夹具验证 config()/provider.models 的快照路径。
const STATE_DIR = mkdtempSync(path.join(os.tmpdir(), "capy-mount-state-"))
process.env.MAGPIE_CAPY_STATE_DIR = STATE_DIR
mkdirSync(STATE_DIR, { recursive: true })
writeFileSync(path.join(STATE_DIR, "model-catalog.json"), JSON.stringify({
  version: 1,
  savedAt: "2026-12-26T00:00:00.000Z",
  models: [
    {
      id: "particle/particle-1", name: "Particle-1", vendor: "particle", free: true,
      contextLimit: 1048576, outputLimit: 131072, reasoningModes: ["none", "low", "medium", "high"],
      capabilities: { text: true, image: false, pdf: false, attachment: false, tools: true },
    },
    {
      id: "deepseek/deepseek-v4.1-flash-1214-ads", name: "DeepSeek V4.1 Flash 1214", vendor: "deepseek", free: true, ads: true,
      contextLimit: 1048576, outputLimit: 65536, reasoningModes: ["none", "low", "high", "max"],
      capabilities: { text: true, image: true, pdf: false, attachment: true, tools: true },
    },
    {
      id: "openai/gpt-5.4", name: "GPT-5.4", vendor: "openai", free: false,
      contextLimit: 400000, outputLimit: 128000, reasoningModes: ["low", "medium", "high"],
      capabilities: { text: true, image: false, pdf: false, attachment: false, tools: true },
    },
  ],
}))

const { CapyAuthPlugin } = entry

test("requestHeader/decodeHeaderPath：读取并解码 x-magpie-work-dir", () => {
  const encoded = encodeURIComponent("F:\\project\\tlbb-rewrite")
  assert.equal(
    _internal.requestHeader(new Request("http://example.test", { headers: { "x-magpie-work-dir": encoded } }), {}, "x-magpie-work-dir"),
    encoded,
  )
  assert.equal(
    _internal.requestHeader("http://example.test", { headers: { "X-Magpie-Work-Dir": encoded } }, "x-magpie-work-dir"),
    encoded,
  )
  assert.equal(_internal.decodeHeaderPath(encoded), "F:\\project\\tlbb-rewrite")
  assert.equal(_internal.decodeHeaderPath(""), "")
})

test("clientWorkDirOf：优先取 DSH 最后一条工作目录快照，兼容头回退与本地存在性校验", () => {
  const dirA = mkdtempSync(path.join(os.tmpdir(), "capy-wd-a-"))
  const dirB = mkdtempSync(path.join(os.tmpdir(), "capy-wd-b-"))
  try {
    const messages = [
      { role: "user", content: `Current working directory: ${JSON.stringify(dirA)}.` },
      { role: "assistant", content: `Current working directory: ${JSON.stringify("C:\\not-real-assistant")}.` },
      { role: "user", content: `<system-reminder>\nCurrent working directory: ${JSON.stringify(dirB)}.\n</system-reminder>` },
    ]
    assert.equal(_internal.clientWorkDirOf("http://example.test", {}, messages), path.resolve(dirB))
    const headerInit = { headers: { "x-magpie-work-dir": encodeURIComponent(`${JSON.stringify(dirA)}.`) } }
    assert.equal(_internal.clientWorkDirOf("http://example.test", headerInit, messages), path.resolve(dirB), "消息快照优先于请求头")
    assert.equal(_internal.clientWorkDirOf("http://example.test", headerInit, []), path.resolve(dirA), "Magpie 抓入引号与尾点时可正确还原")
    const badInit = { headers: { "x-magpie-work-dir": encodeURIComponent("relative/not-absolute") } }
    assert.equal(_internal.clientWorkDirOf("http://example.test", badInit, []), "")
  } finally {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test("conversationOf：读取 x-capy-session / x-opencode-session / 通用会话头", () => {
  const route = "/v1/chat/completions"
  const capy = _internal.conversationOf(new Request("http://example.test/v1/chat/completions", {
    headers: { "x-capy-session": "capy_sess_1", "user-agent": "client-a" },
  }), {}, route)
  assert.equal(capy.sessionId, "capy_sess_1")
  assert.equal(capy.declared, true)
  assert.match(capy.clientFingerprint, /client-a/u)

  const opencode = _internal.conversationOf("http://example.test/v1/chat/completions", {
    headers: { "x-opencode-session": "oc_sess_1" },
  }, route)
  assert.equal(opencode.sessionId, "oc_sess_1")

  const generic = _internal.conversationOf("http://example.test/v1/chat/completions", {
    headers: { "x-conversation-id": "conv_header_1" },
  }, route)
  assert.equal(generic.sessionId, "conv_header_1")
})

test("入口只导出一个函数（插件工厂）", () => {
  const functions = Object.entries(entry)
    .filter(([, value]) => typeof value === "function")
    .map(([key]) => key)
  assert.deepEqual(functions, ["CapyAuthPlugin"])
})

test("_internal 是对象，helper 不暴露成顶层函数导出", () => {
  assert.equal(typeof _internal, "object")
  assert.equal(typeof _internal.PROVIDER, "string")
  assert.equal(_internal.PROVIDER, "capy")
  assert.equal(typeof _internal.toMagpieModel, "function")
  assert.equal(_internal.staticModels, undefined, "不再暴露静态模型表构造器")
  assert.equal(_internal.MODELS, undefined, "不再暴露硬编码模型表")
})

test("核心钩子齐全，且不暴露无意义的签到钩子", async () => {
  const plugin = await CapyAuthPlugin({ client: {}, directory: undefined })
  assert.equal(typeof plugin.config, "function")
  assert.ok(plugin.auth && typeof plugin.auth === "object")
  assert.equal(plugin.auth.provider, _internal.PROVIDER)
  assert.equal(typeof plugin.auth.refresh, "function")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(plugin.auth.checkin, undefined, "Capy 无每日签到，不应暴露 auth.checkin 钩子")
  assert.ok(Array.isArray(plugin.auth.methods) && plugin.auth.methods.length === 3)
  for (const method of plugin.auth.methods) {
    assert.equal(typeof method.authorize, "function")
    assert.equal(method.authorize.constructor.name, "AsyncFunction")
  }
  assert.equal(typeof plugin.provider.models, "function")
  assert.equal(typeof plugin["chat.headers"], "function")
  assert.equal(plugin.provider.id, _internal.PROVIDER)
  assert.ok(plugin.auth.icon?.startsWith("data:image/"), "图标必须内嵌（外部 URL 在 git 源下不渲染）")
  assert.ok(Number.isInteger(plugin.auth.maxConcurrency) && plugin.auth.maxConcurrency >= 1)
})

test("config() 未登录也声明了模型，且 modalities / 五个 input 布尔都在", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  const cfg = {}
  await plugin.config(cfg)
  const provider = cfg.provider?.[_internal.PROVIDER]
  assert.equal(provider.name, "Capy")
  assert.equal(provider.api, _internal.BASE)
  const models = provider?.models
  assert.ok(models && Object.keys(models).length > 0, "config.models 不能为空（铁律 1）")
  for (const [id, model] of Object.entries(models)) {
    assert.ok(Array.isArray(model.modalities.input) && model.modalities.input.includes("text"), `${id}.modalities.input 必须给`)
    assert.deepEqual(model.modalities.output, ["text"], `${id}.modalities.output 必须给`)
    if (id.includes("1214-ads"))
      assert.equal(model.capabilities.input.image, true, "已验证支持图片的 1214 必须声明 image")
    for (const key of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof model.capabilities.input[key], "boolean", `${id}.capabilities.input.${key} 必须是布尔`)
      assert.equal(typeof model.capabilities.output[key], "boolean", `${id}.capabilities.output.${key} 必须是布尔`)
    }
    assert.equal(typeof model.capabilities.toolcall, "boolean")
    assert.equal(model.capabilities.temperature, false)
    assert.equal(model.capabilities.interleaved, false)
  }
})

test("authorize 是 async 函数；Cookie 方式有两个文本 prompt", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  const cookie = plugin.auth.methods.find((method) => Array.isArray(method.prompts))
  assert.ok(cookie, "必须有 Cookie 登录方式")
  assert.equal(cookie.prompts.length, 2)
  for (const prompt of cookie.prompts) {
    assert.equal(prompt.type, "text")
    assert.ok(prompt.key && prompt.message)
  }
})

test("loader() 给 baseURL / apiKey / fetch；未登录返回空对象", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  const out = await plugin.auth.loader(async () => ({ type: "oauth", access: "access-token" }), { id: "capy" })
  assert.equal(typeof out.fetch, "function")
  assert.equal(typeof out.baseURL, "string")
  assert.ok(out.baseURL.startsWith("http"))
  assert.equal(out.apiKey, "access-token")
  assert.equal(out.headers["user-agent"], _internal.UA)

  const empty = await plugin.auth.loader(async () => null, { id: "capy" })
  assert.deepEqual(empty, {})
})

test("loader.fetch：无效登录态返回 401；不支持的端点返回 501；非法 JSON 返回 400", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  const invalid = await plugin.auth.loader(async () => ({ type: "oauth", access: "x" }), { id: "capy" })
  const unauthorized = await invalid.fetch("https://api.capy.ai/api/v1/models", { method: "GET" })
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.headers.get("x-magpie-sign-in"), "expired")
  const unauthorizedBody = await unauthorized.json()
  assert.equal(unauthorizedBody.error.code, "sign_in_required")

  const refresh = JSON.stringify({
    v: 1,
    clientJwt: "header.payload.signature",
    sessionId: "sess_test",
    orgId: "org_test",
    userId: "user_test",
    clientId: "0123456789abcdef0123456789abcdef",
  })
  const auth = {
    type: "oauth",
    access: "capy_test_key",
    refresh,
    accountId: "tester@example.com",
    uid: "user_test",
    metadata: { orgId: "org_test", userId: "user_test", clientId: "0123456789abcdef0123456789abcdef" },
  }
  const valid = await plugin.auth.loader(async () => auth, { id: "capy" })
  const notImplemented = await valid.fetch("https://api.capy.ai/api/v1/embeddings", { method: "POST" })
  assert.equal(notImplemented.status, 501)
  assert.equal((await notImplemented.json()).error.code, "not_implemented")

  const badJson = await valid.fetch("https://api.capy.ai/api/v1/chat/completions", {
    method: "POST",
    body: "{not-json",
  })
  assert.equal(badJson.status, 400)
  assert.equal((await badJson.json()).error.code, "invalid_request")

  const tooLarge = await valid.fetch("https://api.capy.ai/api/v1/chat/completions", {
    method: "POST",
    body: "x".repeat(64 * 1024 * 1024 + 1),
  })
  assert.equal(tooLarge.status, 413)
  assert.equal((await tooLarge.json()).error.code, "invalid_request")
})

test("provider.models：未登录返回最近一次实时目录快照；条目 API 字段完整；free 来自快照的实时标记", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  const models = await plugin.provider.models({}, { auth: null })
  assert.ok(models && Object.keys(models).length > 0)
  const freeIds = Object.values(models).filter((model) => model.free === true).map((model) => model.id).sort()
  assert.deepEqual(freeIds, [
    "deepseek/deepseek-v4.1-flash-1214-ads",
    "particle/particle-1",
  ])
  for (const [id, model] of Object.entries(models)) {
    assert.equal(model.id, id)
    assert.equal(model.api.url, _internal.BASE)
    assert.equal(model.api.npm, "@ai-sdk/openai-compatible")
    assert.equal(typeof model.capabilities.toolcall, "boolean")
    assert.equal(model.capabilities.input.text, true)
    assert.equal(typeof model.capabilities.input.image, "boolean")
    assert.equal(typeof model.capabilities.input.pdf, "boolean")
    assert.equal(model.capabilities.output.text, true)
    assert.ok(model.modalities.input.includes("text"))
    if (id.includes("1214-ads")) {
      assert.equal(model.capabilities.input.image, true)
      assert.equal(model.capabilities.input.pdf, false, "插件没有 PDF 解析路径，不能虚报")
    }
  }
})

test("provider.models：登录态不完整时抛 signIn expired", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  await assert.rejects(
    () => plugin.provider.models({}, { auth: { type: "oauth", access: "x" } }),
    (error) => error?.signIn === "expired",
  )
})

test("usage 构造器可用：至少造一条参与路由的窗口", () => {
  const value = usage({
    plan: "Test",
    windows: [usageWindow({ name: "5 小时", used: 37, span: 18_000, resetsAt: "2026-10-30T12:00:00Z" })],
  })
  assert.equal(typeof value.plan, "string")
  assert.equal(value.windows.length, 1)
  assert.equal(Number.isFinite(value.windows[0].used), true)
  assert.equal(typeof value.windows[0].aside === "boolean" || value.windows[0].aside === undefined, true)
})

test("usage() 未登录 / 登录态不完整时给出 error 而不是伪造 0", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  const anonymous = await plugin.auth.usage(async () => null, { id: "capy" })
  assert.equal(anonymous.error, "未登录")
  assert.deepEqual(anonymous.windows, [])

  const withAuth = await plugin.auth.usage(async () => ({ type: "oauth", access: "x" }), { id: "capy" })
  assert.equal(typeof withAuth.error, "string")
  assert.deepEqual(withAuth.windows, [])
})

test("Capy 无每日签到，未暴露 auth.checkin 钩子", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  assert.equal("checkin" in plugin.auth, false)
})

test("refresh：登录态不完整时抛 signIn expired", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  await assert.rejects(
    () => plugin.auth.refresh({ type: "oauth", refresh: "refresh-only-credential" }),
    (error) => error?.signIn === "expired",
  )
})

test("chat.headers 只给本 provider 的请求加头", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  const header = `x-${_internal.PROVIDER}-session`
  const mine = { headers: {} }
  await plugin["chat.headers"]({ model: { providerID: _internal.PROVIDER }, sessionID: "sess-1" }, mine)
  assert.equal(mine.headers[header], "sess-1")

  const other = { headers: {} }
  await plugin["chat.headers"]({ model: { providerID: "other" }, sessionID: "sess-1" }, other)
  assert.deepEqual(other.headers, {})
})

test("auth.options 声明了插件选项栏，且默认置顶（placement: top）", async () => {
  const plugin = await CapyAuthPlugin({ client: {} })
  const options = plugin.auth.options
  assert.ok(Array.isArray(options) && options.length > 0)
  assert.ok(options.length <= 16)
  const keys = new Set()
  for (const o of options) {
    assert.match(o.key, /^[a-z0-9_-]{1,40}$/)
    assert.ok(!keys.has(o.key))
    keys.add(o.key)
    assert.equal(typeof o.label, "string")
    assert.ok(o.label.trim().length > 0 && o.label.length <= 60)
    if (o.description !== undefined) assert.ok(o.description.length <= 300)
    assert.equal(o.placement, "top")
  }
})

test("auth.options 的开关真的接到 chat.headers 上：off 不加头，读不到按 default", async () => {
  const header = `x-${_internal.PROVIDER}-session`
  const on = await CapyAuthPlugin({ client: {}, magpie: { option: () => true } })
  const kept = { headers: {} }
  await on["chat.headers"]({ model: { providerID: _internal.PROVIDER }, sessionID: "sess-1" }, kept)
  assert.equal(kept.headers[header], "sess-1")

  const off = await CapyAuthPlugin({ client: {}, magpie: { option: (provider, key) => (key === "session-header" ? false : true) } })
  const skipped = { headers: {} }
  await off["chat.headers"]({ model: { providerID: _internal.PROVIDER }, sessionID: "sess-1" }, skipped)
  assert.deepEqual(skipped.headers, {})

  const older = await CapyAuthPlugin({ client: {} })
  const fallback = { headers: {} }
  await older["chat.headers"]({ model: { providerID: _internal.PROVIDER }, sessionID: "sess-1" }, fallback)
  assert.equal(fallback.headers[header], "sess-1")
})

test("RuntimeLifecycle：dispose 幂等并清空延迟清理，EOF 仅排空不提前关闭在途资源", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const order = []
  const abort = new AbortController()
  const lifecycle = new RuntimeLifecycle({
    prewarmAbort: abort,
    conversations: { markHeldToolsDisposed: () => order.push("held") },
    conversationStore: { close: () => order.push("store") },
    device: { close: () => order.push("device") },
    closeCompactionBridge: async () => order.push("bridge"),
    cleanupOwnedJam: async () => order.push("cleanup"),
  })
  lifecycle.setStopWatching(() => order.push("stop"))
  assert.equal(lifecycle.scheduleOwnedJamCleanup({ jamId: "jam", orgId: "org", accountKey: "user@org" }), true)
  const first = lifecycle.dispose()
  assert.strictEqual(lifecycle.dispose(), first)
  await first
  t.mock.timers.tick(20_000)
  assert.deepEqual(order, ["stop", "held", "bridge", "store", "device"])
  assert.equal(abort.signal.aborted, true)
  assert.equal(lifecycle.scheduleOwnedJamCleanup({ jamId: "jam2", orgId: "org", accountKey: "user@org" }), false)

  const eofOrder = []
  const eofAbort = new AbortController()
  const eof = new RuntimeLifecycle({
    prewarmAbort: eofAbort,
    conversations: { retireHost: () => eofOrder.push("retire"), markHeldToolsDisposed: () => eofOrder.push("held") },
    closeCompactionBridge: async () => eofOrder.push("bridge"),
    conversationStore: { close: () => eofOrder.push("store") },
    device: { close: () => eofOrder.push("device") },
    cleanupOwnedJam: async () => eofOrder.push("cleanup"),
  })
  eof.setStopWatching(() => eofOrder.push("stop"))
  assert.equal(eof.scheduleOwnedJamCleanup({ jamId: "jam", orgId: "org", accountKey: "user@org" }), true)
  eof.retireHost()
  eof.retireHost()
  t.mock.timers.tick(20_000)
  assert.equal(eofAbort.signal.aborted, true)
  assert.equal(eof.scheduleOwnedJamCleanup({ jamId: "jam2", orgId: "org", accountKey: "user@org" }), false)
  // EOF 热重载排空窗口不得提前关闭 store / device / bridge，确保在途长流和尾部工具交付正常落盘。
  assert.deepEqual(eofOrder, ["stop", "retire"])
  await eof.dispose()
  assert.deepEqual(eofOrder, ["stop", "retire", "held", "bridge", "store", "device"])
})

test("usage 的账号 key 用 uid 或凭据指纹，不用可重名的 accountId", () => {
  const source = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  assert.match(source, /const usageKey = uidOf\(auth\)/)
  assert.doesNotMatch(source, /auth\.uid \?\? auth\.accountId/)
  assert.doesNotMatch(source, /auth\.uid \|\| auth\.accountId/)
})

test("auth.usage 接入 SWR，并给无旧值读取设置上限", () => {
  const source = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  assert.match(source, /usageCache\.readSWR\(String\(usageKey\), \(\) => fetchUsage\(auth\), \{ timeoutMs: 10_000 \}\)/)
})

test("index.mjs 不再保留空壳 auth.checkin 钩子或 checkinLock", () => {
  const source = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  assert.doesNotMatch(source, /\bcheckinLock\b/)
  assert.doesNotMatch(source, /async\s+checkin\s*\(/)
})

test("auth.refresh 走 refresh lock，而不是裸调 exchangeRefresh", () => {
  const source = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  assert.match(source, /import \{ createRefreshLock \} from "\.\/src\/refresh-lock\.mjs"/)
  assert.match(source, /refreshLock\.run\(\s*`\$\{PROVIDER\}\\n\$\{auth\.refresh\}`/)
})
