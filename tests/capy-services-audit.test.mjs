import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { AttachmentUploads, collectAttachments } from "../src/capy/application/attachments.mjs"
import { CatalogUseCase } from "../src/capy/application/catalog.mjs"
import { AppFreeModelCache, appModelRefresh, extractRoutingFreeIds, mergeFreeModelSources } from "../src/capy/application/app-free-models.mjs"
import { buildUsage } from "../src/capy/application/usage.mjs"
import { LoginUseCase } from "../src/capy/application/login.mjs"
import { PromptToolBridge, parseToolCalls } from "../src/capy/application/tools.mjs"
import { sniffToolPrefix, sniffToolStream } from "../src/capy/application/tool-sniff.mjs"
import { WorkspaceResolver } from "../src/capy/application/workspace-target.mjs"
import { EventQueue, JamSession } from "../src/capy/application/jam-session.mjs"
import { readTextResult, ToolOutputCache } from "../src/capy/application/tool-outputs.mjs"
import { DeviceUseCase } from "../src/capy/application/device.mjs"
import { NativeToolGuard } from "../src/capy/application/native-tool-guard.mjs"
import { ClerkClient } from "../src/capy/adapters/capy/clerk-client.mjs"
import { combineCookieInputs, cookieCredentialOf } from "../src/capy/adapters/capy/cookie-login.mjs"
import { ModelSnapshotStore } from "../src/capy/adapters/capy/model-snapshot-store.mjs"
import { CapyPublicClient } from "../src/capy/adapters/capy/public-client.mjs"
import { MemoryCache } from "../src/capy/adapters/platform/memory-cache.mjs"
import { CAPY_APP_ORIGIN } from "../src/capy/adapters/capy/endpoints.mjs"
import { UA } from "../src/capy/adapters/capy/client-version.mjs"
import {
  findBrowser,
  isCapyCookieDomain,
  isCapyPageUrl,
  isChromiumBrowserExecutable,
  parseWinCommandExe,
  resolveDefaultChromiumBrowser,
} from "../src/capy/adapters/capy/browser-login.mjs"
import { PublicSseNormalizer } from "../src/capy/application/stream.mjs"
import { CapyError } from "../src/capy/domain/errors.mjs"

async function* eventsOf(items) {
  yield* items
}

function fakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.sig`
}

function responseJson(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function outputRegistry(text = "command output") {
  const item = {
    scope: "account@org",
    jamId: "jam_a",
    invocationId: "call_a",
    callId: "call_a",
    generation: 1,
    envelope: {
      status: "succeeded",
      result: { kind: "bash", stdout: text, exitCode: 0, durationMs: 1, timedOut: false, stderr: "", isError: false },
    },
    deliveryId: 1,
  }
  return {
    pending: new Map(),
    results: new Map([["result-a", item]]),
    ledger: { records: new Map(), ttl: 30 * 60_000 },
    lookup: (_id, _scope) => ({ entry: item }),
  }
}

function outputEntry() {
  return {
    scope: "account@org",
    jamId: "jam_a",
    invocationId: "call_a",
    callId: "call_a",
    ledgerKey: { key: "ledger-a", nonce: "nonce-a" },
  }
}

test("attachments keep failed in-flight uploads retryable and reject empty data", async () => {
  let now = 1
  const uploads = new AttachmentUploads({ now: () => now })
  let attempts = 0
  const attachment = { name: "a.txt", mediaType: "text/plain", bytes: Buffer.from("a"), sha256: "digest-a" }
  await assert.rejects(
    uploads.upload("account", [attachment], undefined, async () => {
      attempts += 1
      throw new Error("temporary")
    }),
  )
  const result = await uploads.upload("account", [attachment], undefined, async () => {
    attempts += 1
    return [{ fileId: "file-a" }]
  })
  assert.equal(attempts, 2)
  assert.equal(result[0].file.fileId, "file-a")
  await assert.rejects(
    collectAttachments([{ role: "user", content: [{ type: "file", data: "data:text/plain;base64," }] }], { limits: {} }),
    (error) => error instanceof CapyError && error.kind === "invalid_request",
  )
  now += 1
})

test("attachments reject malformed message content instead of leaking a TypeError", async () => {
  await assert.rejects(
    collectAttachments([{ role: "user", content: null }], { limits: {} }),
    (error) => error instanceof CapyError && error.kind === "invalid_request",
  )
})

test("attachments validate data URL MIME and align generated names with the declared type", async () => {
  const body = Buffer.from("image bytes").toString("base64")
  const result = await collectAttachments([{ role: "user", content: [{ type: "file", name: "payload.exe", data: `data:image/jpeg;base64,${body}` }] }], { limits: {} })
  assert.equal(result.attachments[0].name, "payload.jpg")
  await assert.rejects(
    collectAttachments([{ role: "user", content: [{ type: "file", data: `data:bad mime;base64,${body}` }] }], { limits: {} }),
    (error) => error instanceof CapyError && error.kind === "invalid_request",
  )
})

test("catalog skips malformed entries, deduplicates ids, and keeps free models first", () => {
  const catalog = new CatalogUseCase({ toolsEnabled: true })
  const models = catalog.describe([
    null,
    { id: "paid/model", name: "Paid" },
    { id: "free/model", name: "Free", free: true },
    { id: "free/model", name: "Free duplicate", free: true, reasoningModes: ["low"] },
  ])
  assert.deepEqual(models.map((model) => model.id), ["free/model", "paid/model"])
  assert.deepEqual(models[0].reasoningModes, ["low"])
})

test("free model discovery tolerates malformed routing and cache responses", async () => {
  assert.deepEqual(extractRoutingFreeIds({ credentials: { ticks: [] } }), [])
  assert.deepEqual(mergeFreeModelSources(null, { credentials: [] }, null), [])
  const cache = new AppFreeModelCache({ ttlMs: 0, now: () => 1 })
  assert.deepEqual(await cache.load("malformed", async () => null), [])
})

test("AppFreeModelCache 冷启动失败或返回空数组时不写入 5 分钟正缓存，下次请求立即自愈", async () => {
  let now = 1000
  const cache = new AppFreeModelCache({ ttlMs: 5 * 60_000, now: () => now })
  let calls = 0
  await assert.rejects(cache.load("k", async () => { calls++; throw new Error("ECONNRESET") }), /ECONNRESET/)
  assert.deepEqual(await cache.load("k", async () => { calls++; return [] }), [])
  now += 1000
  const recovered = await cache.load("k", async () => { calls++; return [{ id: "deepseek/demo-ads", free: true, ads: true }] })
  assert.equal(calls, 3)
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].id, "deepseek/demo-ads")
  // 命中有效结果后才进入 TTL 缓存
  const cached = await cache.load("k", async () => { calls++; return [] })
  assert.equal(calls, 3)
  assert.equal(cached[0].id, "deepseek/demo-ads")
})

test("AppFreeModelCache 过期后失败、空表、部分结果保留旧条目，单飞结束即可重试", async () => {
  let now = 10
  const cache = new AppFreeModelCache({ ttlMs: 15, now: () => now })
  const before = [{ id: "demo/old" }]
  await cache.load("a", async () => before)
  now += 15
  assert.deepEqual(await cache.load("a", () => { throw new Error("offline") }), before)
  assert.deepEqual(await cache.load("a", async () => []), before)
  let calls = 0
  const partial = () => cache.loadResult("a", async () => {
    calls++
    return { complete: false, models: [{ id: "demo/new" }] }
  })
  const [a, b] = await Promise.all([partial(), partial()])
  assert.equal(calls, 1)
  assert.equal(a.complete, false)
  assert.deepEqual(a.models.map(m => m.id), ["demo/old", "demo/new"])
  assert.deepEqual(b, a)
  assert.deepEqual(await cache.load("other", async () => []), [])
  assert.deepEqual(await cache.load("a", async () => [{ id: "demo/only" }]), [{ id: "demo/only" }])
  assert.deepEqual(await cache.load("a", async () => []), [{ id: "demo/only" }])
})

test("App 部分刷新仅移除明确排除的旧模型，随后断网也不复活或续期", async () => {
  let now = 0
  const cache = new AppFreeModelCache({ ttlMs: 10, now: () => now })
  const previous = ["gone", "byok", "external", "missing"].map(id => ({ id, free: true }))
  await cache.load("a", async () => previous)
  now += 10
  const offline = { status: "rejected", reason: new Error("offline") }
  const refresh = items => cache.loadResult("a", async () =>
    appModelRefresh(items ? { status: "fulfilled", value: { items } } : offline, offline))
  assert.deepEqual((await refresh()).staleModels, previous)
  const partial = await refresh([
    { id: " gone ", unavailable: true }, { id: "byok", byok: true }, { id: "external", auth: "other" },
  ])
  assert.deepEqual(partial.staleModels, [previous[3]])
  assert.deepEqual((await refresh()).models, [previous[3]])
  assert.deepEqual(await cache.load("a", async () => previous), previous)
})

test("App 排除最后一个旧模型时 routing 同名广告不能补回，断网后可立即刷新", async () => {
  let now = 0
  const cache = new AppFreeModelCache({ ttlMs: 10, now: () => now })
  const id = "demo-ads"
  const saved = await cache.loadResult("a", async () => ({ complete: true, models: [{ id, free: true }] }))
  now += 10
  const refresh = await cache.loadResult("a", async () => appModelRefresh(
    { status: "fulfilled", value: [{ id, unavailable: "region" }] },
    { status: "fulfilled", value: { credentials: [{ ticks: [{ models: [{ entryId: id }] }] }] } },
  ))
  assert.equal(refresh.complete, false)
  assert.deepEqual(refresh.models, [])
  assert.deepEqual(saved.models, [{ id, free: true }])
  await assert.rejects(cache.load("a", async () => { throw new Error("offline") }), /offline/)
  assert.deepEqual(await cache.load("a", async () => [{ id, free: false }]), [{ id, free: false }])
})

test("公共目录经真实适配器过滤坏项后仍标为部分结果，空表和部分结果均可立即重试", async () => {
  const replies = [[], [null, { id: "only" }], [{ id: "new" }]]
  let calls = 0
  const publicPort = new CapyPublicClient(async () => responseJson({ items: replies[calls++] }))
  const catalog = new CatalogUseCase({ publicPort, cache: new MemoryCache(() => 10) })
  assert.equal((await catalog.load("sample")).complete, false)
  const partial = await catalog.load("sample")
  assert.equal(partial.complete, false)
  assert.deepEqual(partial.models.map(m => m.id), ["only"])
  const recovered = await catalog.load("sample")
  assert.equal(recovered.complete, true)
  assert.deepEqual(recovered.models.map(m => m.id), ["new"])
  assert.deepEqual(await catalog.load("sample"), recovered)
  assert.equal(calls, 3)
})

test("routing 父级关闭时，ticked:true 的子项不能单独补入免费目录", () => {
  const models = [{ entryId: "test/child-ads", ticked: true, ads: true }]
  const active = { enabled: true, status: "active", ticks: [{ ticked: true, models }] }
  for (const override of [
    { enabled: false }, { ticks: [{ ticked: false, models }] },
    ...["auth_required", "revoked", "error", "disabled", " Inactive ", "unavailable", "expired", "SUSPENDED"]
      .map(status => ({ status })),
  ]) {
    const routing = { credentials: [{ ...active, ...override }] }
    assert.deepEqual(extractRoutingFreeIds(routing), [], JSON.stringify(override))
    assert.deepEqual(mergeFreeModelSources(null, routing), [])
  }
})

test("routing 兼容旧目录与未知状态，过滤仅作用于当前来源和当前 tick", () => {
  const duplicate = { entryId: "test/same-ads", ticked: true }
  const routing = { credentials: [
    { enabled: false, ticks: [{ models: [{ ...duplicate, name: "disabled" }] }] },
    { enabled: true, status: "active", ticks: [
      { ticked: false, models: [{ ...duplicate, name: "unchecked" }] },
      { ticked: true, models: [
        { ...duplicate, name: "active" }, { id: "test/skip-ads", ticked: false }, { id: "test/paid-ads", ads: false },
      ] },
    ] },
    { ticks: [{ models: [{ id: "test/legacy-ads" }] }] },
    { status: "future", ticks: [{ models: [{ entryId: "test/unknown-ads" }] }] },
  ] }
  const items = mergeFreeModelSources([], routing)
  assert.deepEqual(items.map(m => m.id), ["test/same-ads", "test/legacy-ads", "test/unknown-ads"])
  assert.equal(items[0].name, "active")
  assert.ok(items.every(m => m.free && m.ads))
})

test("usage ignores blank, boolean, and negative token fields", () => {
  const blank = buildUsage({ tokens: { inputTokens: " ", outputTokens: null } }, {})
  assert.equal(blank.windows.length, 1)
  const invalidBalance = buildUsage({}, { remainingDollars: true })
  assert.equal(invalidBalance.windows[0].display, "未返回余额 · 免费模型可用")
  const negativeTokens = buildUsage({ tokens: { inputTokens: -5, outputTokens: -2 } }, {})
  assert.equal(negativeTokens.windows.length, 1)
})

test("login rejects malformed app response shapes with CapyError", async () => {
  const jwt = fakeJwt({ id: "client" })
  const app = {
    async discoverSessionId() { return "sess" },
    async sessionJwt() { return "session-jwt" },
    async me() { return null },
    async organizations() { return {} },
  }
  const login = new LoginUseCase({ app, sources: { local: async () => ({}), browser: async () => ({}) } })
  await assert.rejects(
    login.complete({ clientJwt: jwt, sessionId: "sess", userId: "user" }),
    (error) => error instanceof CapyError,
  )
})

test("tool serialization tolerates malformed definitions and missing allowlists", () => {
  const bridge = new PromptToolBridge()
  assert.doesNotThrow(() => bridge.instruction([null, { function: null }, { function: { name: "ok", parameters: [] } }]))
  assert.match(bridge.instruction([{ function: { name: "ok", parameters: [] } }]), /ok/u)
  assert.equal(parseToolCalls('{"tool_calls":[]}', undefined), null)
})

test("tool sniffing accepts fenced envelopes and enforces the byte cap before parsing", async () => {
  const envelope = JSON.stringify({ tool_calls: [{ name: "run", arguments: { text: "x" } }] })
  const fenced = `\`\`\`json\n${envelope}\n\`\`\``
  const fencedResult = await sniffToolPrefix(eventsOf([{ type: "delta", text: fenced }]), ["run"])
  assert.equal(fencedResult.kind, "tool")
  const oversized = JSON.stringify({ tool_calls: [{ name: "run", arguments: { text: "x".repeat(70 * 1024) } }] })
  const oversizedResult = await sniffToolPrefix(eventsOf([{ type: "delta", text: oversized }]), ["run"])
  assert.equal(oversizedResult.kind, "text")
  const stream = [...(await (async () => {
    const out = []
    for await (const event of sniffToolStream(eventsOf([{ type: "delta", text: oversized }]), ["run"])) out.push(event)
    return out
  })())]
  assert.equal(stream[0].type, "delta")
})

test("tool output reads normalize invalid paging and expire idle files before access", () => {
  assert.deepEqual(readTextResult("x", "a\nb", { offset: 1.9, limit: 1 }), {
    kind: "read", path: "x", content: "a", offset: 1, totalLines: 2, isError: false,
  })
  assert.equal(readTextResult("x", null, undefined).content, "")
  let now = 0
  const cache = new ToolOutputCache({ now: () => now, outputIdleMs: 10 })
  const registry = outputRegistry()
  const entry = outputEntry()
  const pathName = "~/.capy/tool-outputs/jam_a:call_a.log"
  const written = cache.handle(registry, entry, "write", { path: pathName, content: "command output" }, undefined, false)
  assert.equal(written.status, "succeeded")
  now = 11
  const expired = cache.handle(registry, entry, "read", { path: pathName }, undefined, false)
  assert.equal(expired.status, "failed")
})

test("event queues and jam subscription waits remain idempotent under races", async () => {
  const queue = new EventQueue()
  const next = queue[Symbol.asyncIterator]().next()
  queue.close()
  queue.close()
  queue.push("late")
  assert.deepEqual(await next, { value: undefined, done: true })

  let returned = 0
  const iterator = {
    async next() { return await new Promise(() => {}) },
    return() {
      returned += 1
      return Promise.reject(new Error("close failed"))
    },
  }
  const realtime = {
    connectTimeoutMs: 50,
    stream({ onOpen }) {
      onOpen()
      return { [Symbol.asyncIterator]: () => iterator }
    },
  }
  const session = new JamSession({ jamId: "jam_a", realtime, token: "token" })
  session.start()
  const first = session.waitSubscribed(5)
  const second = session.waitSubscribed(5)
  const keepAlive = new Promise((resolve) => setTimeout(resolve, 80))
  const values = await Promise.all([first, second])
  await keepAlive
  assert.deepEqual(values, [false, false])
  session.close()
  session.close()
  assert.equal(returned, 1)
})

test("workspace and device services fail closed on malformed lists and deduplicate ensure", async () => {
  const resolver = new WorkspaceResolver({
    app: {
      async listProjects() { return {} },
      async listDeviceWorkspaces() { return {} },
    },
  })
  assert.equal(await resolver.resolve({ uid: "u", orgId: "o" }, "jwt", "C:/work"), undefined)

  let calls = 0
  let release
  const runtime = {
    ensure() {
      calls += 1
      return new Promise((resolve) => { release = resolve })
    },
    peek() { return null },
    close() {},
  }
  const device = new DeviceUseCase(runtime)
  const a = device.ensure({ uid: "u", orgId: "o" })
  const b = device.ensure({ uid: "u", orgId: "o" })
  assert.equal(calls, 1)
  release("device")
  assert.deepEqual(await Promise.all([a, b]), ["device", "device"])
})

test("native guard blocks even with an empty diagnostic reason", () => {
  const guard = new NativeToolGuard()
  guard.block("jam_a", "")
  assert.equal(guard.isBlocked("jam_a"), true)
  guard.unblock("jam_a")
  assert.equal(guard.isBlocked("jam_a"), false)
})

test("SSE normalizer is safe on malformed frames and idempotent after early completion", () => {
  const normalizer = new PublicSseNormalizer()
  assert.deepEqual(normalizer.push(null), [])
  assert.deepEqual(normalizer.push({ event: "assistant", data: JSON.stringify({ callId: "call", text: "hi" }) }), [{ type: "delta", text: "hi" }])
  const early = normalizer.finish()
  assert.equal(early[0].type, "error")
  assert.deepEqual(normalizer.finish(), [])
  assert.deepEqual(normalizer.push({ event: "assistant", data: "{}" }), [])
})

test("browser login accepts only HTTPS Capy pages and Capy cookie domains", () => {
  assert.equal(isCapyPageUrl("https://capy.ai/sign-in"), true)
  assert.equal(isCapyPageUrl("http://capy.ai/sign-in"), false)
  assert.equal(isCapyPageUrl("https://evil.example/"), false)
  assert.equal(isCapyCookieDomain(".clerk.capy.ai"), true)
  assert.equal(isCapyCookieDomain("capy.example"), false)
})

test("Clerk keeps the credential unchanged and does not retain response secrets on failure", async () => {
  const leaked = fakeJwt({ sid: "secret" })
  const client = new ClerkClient(async () => responseJson({ token: leaked }, 401, { authorization: "Bearer rotated" }))
  const clerk = { clientJwt: "original", sessionId: "sess" }
  await assert.rejects(client.sessionJwt(clerk), (error) => {
    assert.equal(error instanceof CapyError, true)
    assert.equal(error.detail, undefined)
    return true
  })
  assert.equal(clerk.clientJwt, "original")
})

test("cookie parsing rejects malformed JWTs without echoing their value", () => {
  const payload = Buffer.from(JSON.stringify({ id: "client" })).toString("base64url")
  const malformed = `header.${payload}`
  const input = combineCookieInputs(`__client=${malformed}`, "session-id")
  assert.throws(() => cookieCredentialOf(input), (error) => {
    assert.equal(error instanceof CapyError, true)
    assert.doesNotMatch(error.message, new RegExp(payload, "u"))
    return true
  })
})

test("snapshot loading degrades corrupt JSON and removes failed atomic temp files", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "capy-services-audit-"))
  try {
    const warnings = []
    const store = new ModelSnapshotStore({ dir, onWarn: message => warnings.push(message) })
    writeFileSync(path.join(dir, "model-catalog.json"), "{broken", "utf8")
    assert.deepEqual(store.load(), [])
    const originalRename = fs.renameSync
    fs.renameSync = () => { throw new Error("rename failed") }
    try {
      store.save([{ id: "model/a" }])
    } finally {
      fs.renameSync = originalRename
    }
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), [])
    assert.deepEqual(warnings, ["model_catalog_save_failed"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("attachments retry a failed shared upload instead of retaining the rejected in-flight job", async () => {
  const uploads = new AttachmentUploads({ now: () => 0 })
  const attachment = { name: "a.txt", mediaType: "text/plain", bytes: Buffer.from("a"), sha256: "digest-retry" }
  let attempts = 0
  const failed = await Promise.allSettled([
    uploads.upload("account", [attachment], undefined, async () => {
      attempts += 1
      throw new Error("temporary upload failure")
    }),
    uploads.upload("account", [attachment], undefined, async () => {
      attempts += 1
      throw new Error("temporary upload failure")
    }),
  ])
  assert.equal(attempts, 1)
  assert.deepEqual(failed.map((item) => item.status), ["rejected", "rejected"])
  const retried = await uploads.upload("account", [attachment], undefined, async () => {
    attempts += 1
    return [{ fileId: "file-after-retry" }]
  })
  assert.equal(attempts, 2)
  assert.equal(retried[0].file.fileId, "file-after-retry")
})

test("tool sniff stream falls back after 64 KiB and stops buffering later chunks", async () => {
  let returned = 0
  const prefix = '{"tool_calls":[{"name":"run","arguments":{"text":"'
  const chunks = [prefix, "x".repeat(70 * 1024), '"}}]}', "tail after fallback"]
  async function* source() {
    try {
      for (const text of chunks)
        yield { type: "delta", text }
    } finally {
      returned += 1
    }
  }
  const output = []
  for await (const event of sniffToolStream(source(), ["run"]))
    output.push(event)
  assert.equal(output.some((event) => event.type === "tool"), false)
  assert.equal(output.filter((event) => event.type === "delta").map((event) => event.text).join(""), chunks.join(""))
  assert.equal(returned, 1)
})

test("expired tool output is a miss and a new same-sequence record can be written", () => {
  let now = 0
  const cache = new ToolOutputCache({ now: () => now, outputIdleMs: 10 })
  const oldRegistry = outputRegistry("old output")
  const oldEntry = outputEntry()
  const outputPath = "~/.capy/tool-outputs/jam_a:call_a.log"
  assert.equal(cache.handle(oldRegistry, oldEntry, "write", { path: outputPath, content: "old output" }, undefined, false).status, "succeeded")
  now = 11
  const stale = cache.handle(oldRegistry, oldEntry, "read", { path: outputPath }, undefined, false)
  assert.equal(stale.status, "failed")
  const freshRegistry = outputRegistry("new output")
  const freshEntry = outputEntry()
  freshEntry.ledgerKey.nonce = "nonce-new"
  assert.equal(cache.handle(freshRegistry, freshEntry, "write", { path: outputPath, content: "new output" }, undefined, false).status, "succeeded")
  const freshRead = cache.handle(freshRegistry, freshEntry, "read", { path: outputPath }, undefined, false)
  assert.equal(freshRead.result.content, "new output")
})

test("all concurrent subscription waits resolve cleanly when a jam closes early", async () => {
  let returned = 0
  const iterator = {
    async next() { return await new Promise(() => {}) },
    return() {
      returned += 1
      return Promise.reject(new Error("iterator already closed"))
    },
  }
  const session = new JamSession({
    jamId: "jam_a",
    token: "token",
    realtime: { stream: () => ({ [Symbol.asyncIterator]: () => iterator }) },
  })
  session.start()
  const waits = [session.waitSubscribed(100), session.waitSubscribed(100), session.waitSubscribed(100)]
  session.close()
  assert.deepEqual(await Promise.all(waits), [false, false, false])
  await new Promise((resolve) => setTimeout(resolve, 0))
  session.close()
  assert.equal(returned, 1)
})

test("Clerk native request headers and query contract remain intact", async () => {
  const clientJwt = fakeJwt({ id: "client" })
  const exchangedJwt = fakeJwt({ azp: CAPY_APP_ORIGIN })
  let request
  const clerk = new ClerkClient(async (url, init) => {
    request = { url, init }
    return responseJson({ jwt: exchangedJwt })
  })
  assert.equal(await clerk.sessionJwt({ clientJwt, sessionId: "sess_active" }), exchangedJwt)
  assert.match(request.url, /\/v1\/client\/sessions\/sess_active\/tokens\?_is_native=1&__clerk_api_version=2026-08-20&_clerk_js_version=6\.43\.1$/u)
  assert.equal(request.init.headers.origin, CAPY_APP_ORIGIN)
  assert.equal(request.init.headers["accept-language"], "en-US")
  assert.equal(request.init.headers.priority, "u=4, i")
  assert.equal(request.init.headers["sec-fetch-site"], "cross-site")
  assert.equal(request.init.headers["user-agent"], UA)
  assert.equal(request.init.headers.authorization.endsWith(clientJwt), true)
  assert.equal(request.init.headers["content-type"], "application/x-www-form-urlencoded")
})

test("a corrupt snapshot can be atomically replaced and loaded again", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "capy-services-audit-recover-"))
  try {
    const store = new ModelSnapshotStore({ dir })
    writeFileSync(path.join(dir, "model-catalog.json"), "not json", "utf8")
    assert.deepEqual(store.load(), [])
    store.save([{ id: "model/recovered", name: "Recovered" }])
    assert.deepEqual(store.load(), [{ id: "model/recovered", name: "Recovered" }])
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("browser-login：优先选用系统默认 Chromium 浏览器（如 Edge），非 Chromium 默认浏览器安全回退", () => {
  const edgeExe = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
  const chromeExe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  const customExe = "C:\\Browsers\\Brave\\brave.exe"
  const firefoxExe = "C:\\Program Files\\Mozilla Firefox\\firefox.exe"
  const existing = new Set([edgeExe, chromeExe, customExe, firefoxExe])
  const existsFn = (file) => existing.has(file)

  assert.equal(parseWinCommandExe(`"${edgeExe}" --single-argument %1`), edgeExe)
  assert.equal(
    parseWinCommandExe("%LOCALAPPDATA%\\Vivaldi\\Application\\vivaldi.exe %1", { LOCALAPPDATA: "F:\\Portable\\LocalAppData" }),
    "F:\\Portable\\LocalAppData\\Vivaldi\\Application\\vivaldi.exe",
  )
  assert.equal(isChromiumBrowserExecutable(edgeExe), true)
  assert.equal(isChromiumBrowserExecutable(firefoxExe), false)

  // 默认浏览器为 Edge 时，即使同时装了 Chrome 也优先打开 Edge
  const pickedEdge = findBrowser({
    platform: "win32",
    env: { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)" },
    existsFn,
    execFile: (_file, args) => {
      if (args.includes("ProgId")) return "    ProgId    REG_SZ    MSEdgeHTM\r\n"
      return `    (Default)    REG_SZ    "${edgeExe}" --single-argument %1\r\n`
    },
  })
  assert.equal(pickedEdge, edgeExe)

  // 显式 MAGPIE_CAPY_BROWSER 始终优先级最高
  const pickedExplicit = findBrowser({
    platform: "win32",
    env: { MAGPIE_CAPY_BROWSER: `"${customExe}"`, PROGRAMFILES: "C:\\Program Files" },
    existsFn,
    execFile: () => { throw new Error("should not query registry when explicit env is set") },
  })
  assert.equal(pickedExplicit, customExe)

  // 默认浏览器为 Firefox（非 Chromium）时跳过并安全回退到已安装的 Chrome
  const pickedFallback = findBrowser({
    platform: "win32",
    env: { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)" },
    existsFn,
    execFile: (_file, args) => {
      if (args.includes("ProgId")) return "    ProgId    REG_SZ    FirefoxURL-308046B0AF4A39CB\r\n"
      return `    (Default)    REG_SZ    "${firefoxExe}" -osint -url "%1"\r\n`
    },
  })
  assert.equal(pickedFallback, chromeExe)

  // 非法 ProgId 或查询异常时安全返回空并回退，不抛错
  const badProg = resolveDefaultChromiumBrowser({
    platform: "win32",
    env: {},
    existsFn,
    execFile: () => "    ProgId    REG_SZ    bad key;whoami\r\n",
  })
  assert.equal(badProg, "")
})
