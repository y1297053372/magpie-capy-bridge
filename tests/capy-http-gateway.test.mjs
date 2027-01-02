import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  cleanHeaderWorkDir, clientWorkDirOf, collectOutput, conversationOf, createGatewayFetch, createUsageEnricher,
  decodeHeaderPath, existingMessageRoot, extractClientCapabilities, extractDshWorkDir, isExistingDirectory, passthroughStream,
  readBodyText, readJsonBody, requestHeader,
} from "../src/capy/adapters/host/http-gateway.mjs"
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs"
import { ChatUseCase } from "../src/capy/application/chat.mjs"
import { ConversationRegistry, replyDigest } from "../src/capy/application/conversation.mjs"
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs"
import { CapyError } from "../src/capy/domain/errors.mjs"
import { HISTORY_TRUNCATION_PREFIX } from "../src/capy/application/tool-sniff.mjs"
import { buildTurnInput } from "../src/capy/application/turn-projection.mjs"
import { parseClientTools, readMediaDeclaration } from "../src/capy/application/tool-mapping.mjs"

const url = "https://example.test/v1/chat/completions"
const responseUrl = "https://example.test/v1/responses"
const json = '{"x":"甲"}'
const bytes = new TextEncoder().encode(json)
const exact = { maxBodyBytes: bytes.byteLength, limitText: "恰好" }
const short = { maxBodyBytes: bytes.byteLength - 1, limitText: "测试大小" }
const tooLarge = { name: "CapyError", kind: "invalid_request", status: 413, message: "请求体超过 测试大小 上限" }

for (const [name, body] of [["string", json], ["Uint8Array", bytes]]) {
  test(`${name} 按 UTF-8 字节计数，允许恰好达到上限`, async () => {
    assert.equal(await readBodyText(url, { body }, exact), json)
    assert.deepEqual(await readJsonBody(url, { body }, exact), { x: "甲" })
  })

  test(`${name} 超限先返回 413，未进入 JSON 解析`, async () => {
    await assert.rejects(readBodyText(url, { body }, short), tooLarge)
    await assert.rejects(readJsonBody(url, { body }, short), tooLarge)
  })
}

function splitBody() {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 7))
      controller.enqueue(bytes.subarray(7))
      controller.close()
    },
  })
}

test("ReadableStream 跨片解码多字节字符，支持 Request 自带 body", async () => {
  assert.equal(await readBodyText(url, { body: splitBody() }, exact), json)
  const input = new Request(url, { method: "POST", body: splitBody(), duplex: "half" })
  assert.deepEqual(await readJsonBody(input, {}, exact), { x: "甲" })
})

test("请求体读取监听 signal，取消停滞流时取消 reader 并抛出 AbortError", async () => {
  const controller = new AbortController()
  let cancelled = 0
  const body = new ReadableStream({ cancel() { cancelled++ } })
  const pending = readBodyText(url, { body }, { signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.equal(cancelled, 1)
})

for (const read of [readBodyText, readJsonBody]) {
  test(`${read.name} 流累计超限立即取消，取消失败也保留 413`, async () => {
    let pulls = 0
    let cancelled = 0
    const body = new ReadableStream({
      pull(controller) {
        pulls++
        if (pulls > 2) return controller.close()
        controller.enqueue(pulls === 1 ? bytes.subarray(0, 7) : bytes.subarray(7))
      },
      cancel() {
        cancelled++
        throw new Error("cancel failed")
      },
    }, { highWaterMark: 0 })
    await assert.rejects(read(url, { body }, short), tooLarge)
    assert.deepEqual([pulls, cancelled], [2, 1])
  })
}

test("无 body、空串、纯空白和空字节均为空对象", async () => {
  assert.equal(await readBodyText(url), "")
  for (const body of [undefined, "", " \n\t", new Uint8Array()])
    assert.deepEqual(await readJsonBody(url, { body }), {})
})

for (const [type, headers] of [
  ["Headers", new Headers({ "X-Test": "init" })],
  ["数组", [["x-other", "no"], ["x-TEST", "init"]]],
  ["对象", { "X-TEST": "init" }],
]) {
  test(`requestHeader 从${type}中忽略大小写，优先 init 并逐项回退到 Request`, () => {
    const input = new Request(url, { headers: { "x-test": "request", "X-Only": "fallback" } })
    assert.equal(requestHeader(input, { headers }, "X-Test"), "init")
    assert.equal(requestHeader(input, { headers }, "x-only"), "fallback")
    assert.equal(requestHeader(url, { headers }, "absent"), "")
  })
}

test("requestHeader 忽略 null 和无效数组项，保留数值及空串", () => {
  const input = new Request(url, { headers: { x: "from-request" } })
  assert.equal(requestHeader(input, { headers: [null, ["X", null], ["x", 0]] }, "x"), "0")
  assert.equal(requestHeader(input, { headers: { x: "" } }, "x"), "")
  assert.equal(requestHeader(input, { headers: { x: undefined } }, "x"), "from-request")
})

const generic = { "x-session-id": "generic" }
const claude = {
  ...generic, "x-claude-code-session-id": "cc", "x-claude-code-agent-id": "worker",
  "x-claude-code-parent-agent-id": "supervisor",
}
const openCode = { ...claude, "x-opencode-session-id": "oc", "x-opencode-session": "alias" }
const child = { ...openCode, "x-opencode-parent-session-id": "parent" }
for (const [name, headers, sessionId, subagentId, parentSubagentId] of [
  ["Magpie", { ...child, "x-magpie-session": " main ", "x-magpie-session-id": "alias",
    "x-magpie-subagent": "agent", "x-magpie-parent-subagent": "lead" }, "main", "agent", "lead"],
  ["Magpie 别名", { ...child, "x-magpie-session-id": "main", "x-magpie-subagent-id": "sub",
    "x-magpie-parent-subagent-id": "top" }, "main", "sub", "top"],
  ["仅 Magpie 子代理", { ...child, "x-magpie-subagent": "sub" }, "", "sub", ""],
  ["OpenCode 父子", child, "parent", "oc", ""],
  ["OpenCode 独立", openCode, "oc", "", ""],
  ["Claude Code", claude, "cc", "worker", "supervisor"],
  ["通用会话", { ...generic, "x-capy-session": "capy" }, "capy", "", ""],
  ["无声明", {}, "", "", ""],
]) {
  test(`conversationOf 保留${name}优先级和客户端指纹`, () => {
    const init = { headers: { ...headers, Originator: " editor ", "User-Agent": " client " } }
    assert.deepEqual(conversationOf(url, init, "/route"), {
      clientFingerprint: "/route|editor|client", sessionId, subagentId, parentSubagentId,
      declared: Boolean(sessionId || subagentId),
    })
  })
}

test("通用会话头按既有顺序回退并跳过空白", () => {
  const names = ["x-magpie-conversation", "x-capy-session", "x-session-id", "x-session-affinity", "session-id",
    "session_id", "x-conversation-id", "conversation-id", "x-multi-turn-session-id", "x-litellm-session-id", "x-tfy-conversation-id"]
  const headers = Object.fromEntries(names.map(name => [name, name]))
  for (const name of names) {
    assert.equal(conversationOf(url, { headers }).sessionId, name)
    headers[name] = " "
  }
  assert.equal(conversationOf(url, { headers }).declared, false)
})

test("decodeHeaderPath 兼容 URL 编码、无效转义和 Windows 下的 WSL 挂载路径", () => {
  const mount = "/mnt/f/demo dir/项目"
  assert.equal(decodeHeaderPath(encodeURIComponent(mount)), process.platform === "win32" ? "F:\\demo dir\\项目" : mount)
  assert.equal(decodeHeaderPath("bad%2"), "bad%2")
  assert.equal(decodeHeaderPath(""), "")
})

const snapshot = dir => `Current working directory: ${JSON.stringify(dir)}.`
const workDir = value => ({ headers: { "X-Magpie-Work-Dir": encodeURIComponent(value) } })

test("快照取非助手消息中的最后一条有效 JSON 路径，保留转义字符", () => {
  const last = 'F:\\test\\dir "quoted"'
  const messages = [
    { role: "system", content: snapshot("first") },
    { role: "user", content: [{ type: "text", text: [snapshot("second"), snapshot(last), snapshot(" ")].join("\n") }] },
    { role: "assistant", content: snapshot("ignored") },
  ]
  assert.equal(extractDshWorkDir(messages), last)
  assert.equal(cleanHeaderWorkDir(` ${JSON.stringify(last)}. `), last)
  assert.equal(cleanHeaderWorkDir(" plain. "), "plain.")
})

test("extractDshWorkDir 同步解析 Codex <environment_context><cwd> 并按最后出现位置取值", () => {
  const codexEnv = dir => `<environment_context>\n  <cwd>${dir}</cwd>\n  <shell>powershell</shell>\n</environment_context>`
  const messages = [
    { role: "user", content: codexEnv("F:\\project\\first") },
    { role: "assistant", content: codexEnv("F:\\project\\ignored") },
    { role: "user", content: [{ type: "input_text", text: `${snapshot("F:\\project\\dsh")}\n${codexEnv("F:\\project\\codex-last")}` }] },
  ]
  assert.equal(extractDshWorkDir(messages), "F:\\project\\codex-last")
  assert.equal(extractDshWorkDir([{ role: "user", content: "<cwd>F:\\project\\outside</cwd>" }]), "")
  assert.equal(extractDshWorkDir([{ role: "user", content: "<environment_context><cwd></cwd></environment_context>" }]), "")
})

test("真实快照优先，最后快照失效时回退到带引号或尾点的请求头", () => {
  const parent = mkdtempSync(path.join(tmpdir(), "capy-gateway-"))
  try {
    const dir = path.join(parent, "工作 目录")
    mkdirSync(dir)
    const init = workDir(`${JSON.stringify(parent)}.`)
    const messages = [{ role: "user", content: snapshot(dir) }]
    assert.equal(existingMessageRoot(messages), dir)
    assert.equal(clientWorkDirOf(url, init, messages), dir)
    messages.push({ role: "user", content: snapshot(path.join(parent, "missing")) })
    assert.equal(existingMessageRoot(messages), "")
    assert.equal(clientWorkDirOf(url, init, messages), parent)
    assert.equal(clientWorkDirOf(url, workDir(parent + "."), []), parent)
    const file = path.join(parent, "file")
    writeFileSync(file, "")
    for (const bad of [file, path.join(parent, "missing"), "relative", dir + "\0", ""]) {
      assert.equal(isExistingDirectory(bad), false)
      assert.equal(clientWorkDirOf(url, workDir(bad), [{ role: "user", content: snapshot(bad) }]), "")
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

const delta = text => ({ type: "delta", text })
const done = { type: "done" }
const call = { name: "read", arguments: "{}" }
const tool = { type: "tool", calls: [call] }
async function* eventsOf(...events) {
  yield* events
}

test("collectOutput 累加正文和推理，已有正文时不重复 final，默认 stop", async () => {
  const events = eventsOf(delta("a"), { type: "reasoning", text: "r" }, delta("b"),
    { type: "reasoning", text: "s" }, { type: "final", text: "ab" }, { type: "tool", calls: [] }, done)
  assert.deepEqual(await collectOutput(events), { text: "ab", reasoning: "rs", calls: [], finishReason: "stop" })
})

test("collectOutput 缺少 delta 时采用 final，并保留 length", async () => {
  const events = eventsOf({ type: "final", text: "last" }, { type: "done", finishReason: "length" })
  assert.deepEqual(await collectOutput(events), { text: "last", reasoning: "", calls: [], finishReason: "length" })
})

test("collectOutput 工具终态只为缺失编号的调用分配 ID，保留原始调用", async () => {
  const known = { ...call, id: "known" }
  const events = eventsOf(delta("intro"), { type: "tool", calls: [known, call] }, done)
  let count = 0
  assert.deepEqual(await collectOutput(events, { ulid: () => ++count }), {
    text: "intro", reasoning: "", finishReason: "tool_calls", calls: [known, { ...call, id: "call_1" }],
  })
  assert.equal(count, 1)
  assert.equal(call.id, undefined)
})

test("collectOutput 原样传播错误，半段正文断流报 upstream_unavailable", async () => {
  const error = new CapyError("upstream_error", "fixture")
  await assert.rejects(collectOutput(eventsOf({ type: "error", error })), e => e === error)
  await assert.rejects(collectOutput(eventsOf(delta("partial"))), { kind: "upstream_unavailable", status: 503 })
})

test("提前退出直达最底层迭代器，等待一次 return 完成且不读下一项", async () => {
  const trace = []
  const source = {
    [Symbol.asyncIterator]() { return this },
    async next() {
      trace.push("next")
      return { done: false, value: delta("first") }
    },
    async return() {
      await Promise.resolve()
      trace.push("closed")
      return { done: true }
    },
  }
  const run = { signal: new AbortController().signal }
  for await (const event of passthroughStream(source, { run, enrichUsage: assert.fail })) {
    assert.deepEqual(event, delta("first"))
    break
  }
  assert.deepEqual(trace, ["next", "closed"])
})

test("迭代中才进入 recoveryTextOnly 时拒绝迟到的工具，不补拉用量", async () => {
  const run = { signal: new AbortController().signal }
  let closed = 0
  async function* source() {
    try {
      yield delta("first")
      run.recoveryTextOnly = true
      yield tool
    } finally {
      closed++
    }
  }
  const stream = passthroughStream(source(), { run, enrichUsage: assert.fail })
  assert.deepEqual((await stream.next()).value, delta("first"))
  await assert.rejects(stream.next(), { kind: "invalid_request", status: 400, message: /只允许文字/ })
  assert.equal(closed, 1)
})

test("补拉用量期间取消请求时，不交付迟到的 done", async () => {
  const controller = new AbortController()
  const stream = passthroughStream(eventsOf(done), {
    run: { signal: controller.signal },
    enrichUsage: async () => controller.abort(),
  })
  await assert.rejects(stream.next(), { name: "AbortError" })
})

function usageFixture(getContextUsage) {
  const samples = []
  const run = { signal: new AbortController().signal }
  let threadId = ""
  const usage = createUsageEnricher({
    run, session: { orgId: "org", clientId: "client" }, promptTokens: 12,
    getThreadId: () => threadId,
    chat: { sessionJwt: async () => "fixture" },
    app: { getContextUsage },
    logger: { event: (name, data) => samples.push({ name, ...data }) },
  })
  return { ...usage, run, samples, onThread: id => { threadId = id } }
}

for (const terminal of [done, tool]) {
  test(`仅在 ${terminal.type} 补拉一次，终态读取最新线程与实时计数`, async () => {
    const reads = []
    const usage = usageFixture(async (_, org, jam, signal, client) => {
      reads.push([org, jam, signal.aborted, client])
      return { usedTokens: 70 }
    })
    const stream = passthroughStream(eventsOf(delta("a"), { type: "reasoning", text: "b" }, terminal, done), usage)
    await stream.next()
    await stream.next()
    assert.deepEqual(reads, [])
    assert.deepEqual(usage.samples, [])
    usage.onThread("thread")
    usage.run.realUsage = { promptTokens: 20, completionTokens: 7, cachedTokens: 2, cacheWriteTokens: 3, reasoningTokens: 1 }
    usage.run.contextBefore = { jamId: "thread", status: "ok", usage: { usedTokens: 60 } }
    usage.run.historyKind = "matched"
    assert.deepEqual(await Array.fromAsync(stream), [terminal, done])
    assert.deepEqual(reads, [["org", "thread", false, "client"]])
    assert.deepEqual(usage.samples.map(s => [s.name, s.boundary, s.historyKind, s.jamDelta, s.source]),
      [["context_usage_sample", terminal.type, "matched", 10, "jam"]])
    const state = usage.usageState
    assert.deepEqual([state.promptTokensOverride, state.completionTokensOverride, state.cachedTokens,
      state.cacheWriteTokens, state.reasoningTokens], [70, 7, 2, 3, 1])
  })
}

test("未传 run.signal 时仍按超时信号补拉用量并记录成功", async () => {
  const reads = []
  const usage = usageFixture(async (_, org, jam, signal) => {
    reads.push([org, jam, signal instanceof AbortSignal])
    return { usedTokens: 38 }
  })
  delete usage.run.signal
  usage.onThread("thread")
  await usage.enrichUsage("done")
  assert.deepEqual(reads, [["org", "thread", true]])
  assert.equal(usage.usageState.promptTokensOverride, 38)
  assert.deepEqual(usage.samples.map(s => [s.terminal, s.source, s.reads]), [["ok", "jam", 1]])
})

test("未传 run.signal 时正常透传并补齐用量，缺少迭代器时安全结束", async () => {
  const boundaries = []
  const options = { run: {}, enrichUsage: boundary => boundaries.push(boundary) }
  const events = [delta("ok"), done]
  assert.deepEqual(await Array.fromAsync(passthroughStream(eventsOf(...events), options)), events)
  for (const empty of [undefined, null, {}, { [Symbol.asyncIterator]: () => null }])
    assert.deepEqual(await Array.fromAsync(passthroughStream(empty, options)), [])
  assert.deepEqual(boundaries, ["done"])
})

test("没有线程时不发起查询，保留输入估算", async () => {
  const usage = usageFixture(assert.fail)
  await usage.enrichUsage("done")
  assert.equal(usage.usageState.promptTokensOverride, 12)
  assert.deepEqual(usage.samples.map(s => [s.terminal, s.reads]), [["skipped", 0]])
})

for (const mode of ["超时", "失败"]) {
  test(`补拉${mode}不阻断终态，保留实时零值并且不重试`, async t => {
    const deadline = new AbortController()
    const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal)
    let reads = 0
    let timedOut = false
    const usage = usageFixture(async (_, org, jam, signal) => {
      reads++
      if (mode === "超时") {
        deadline.abort(new DOMException("timeout", "TimeoutError"))
        timedOut = signal.aborted && signal.reason.name === "TimeoutError"
        signal.throwIfAborted()
      }
      throw new Error("offline")
    })
    usage.onThread("thread")
    usage.run.realUsage = { promptTokens: 0 }
    assert.deepEqual(await Array.fromAsync(passthroughStream(eventsOf(done, done), usage)), [done, done])
    assert.equal(reads, 1)
    assert.deepEqual(timeout.mock.calls.map(c => c.arguments[0]), [2500])
    assert.equal(timedOut, mode === "超时")
    assert.equal(usage.usageState.promptTokensOverride, 0)
    assert.deepEqual(usage.samples.map(s => [s.source, s.terminal, s.reads]), [["realtime", "error", 1]])
  })
}

const model = { id: "demo", name: "Demo", reasoningModes: ["high"] }
const chatBody = { model: model.id, messages: [{ role: "user", content: "hello" }] }
const post = body => ({ method: "POST", body: JSON.stringify(body) })

function gateway(overrides = {}) {
  let id = 0
  const offline = () => assert.fail("不应访问网络")
  return createGatewayFetch({
    getAuth: async () => ({
      type: "oauth", access: "fixture",
      refresh: { clientJwt: "fixture", sessionId: "session", orgId: "org", userId: "user" },
    }),
    providerId: "capy",
    modelsFor: async () => ({ demo: model }),
    loadCatalogFor: async () => ({ models: [model] }),
    conversations: { getResponse: () => undefined },
    chat: { stream: () => eventsOf(delta("ok"), done) },
    clock: { now: () => 5000 },
    ids: { ulid: () => String(++id) },
    logger: { event() {} },
    toolsEnabled: true,
    fetchImpl: offline, attachmentFetch: offline,
    ...overrides,
  })
}

for (const [name, endpoint, body] of [
  ["Chat", url, chatBody], ["Responses", responseUrl, { model: model.id, input: "hello" }],
]) {
  test(name + " 已结算结果未送达时返回不可重试的 409，流内错误保留相同标志", async () => {
    const error = new CapyError("upstream_unavailable", "工具结果暂未能送达 Capy 云端",
      { status: 409, retryable: false, hint: "" })
    const fetch = gateway({ chat: { stream: () => eventsOf({ type: "error", error }) } })
    const response = await fetch(endpoint, post(body))
    assert.equal(response.status, 409)
    assert.equal(response.headers.get("x-should-retry"), "false")
    assert.equal(response.headers.has("retry-after"), false)
    const payload = (await response.json()).error
    assert.deepEqual(payload, { code: error.kind, type: "upstream_error", message: error.message, status: 409, retryable: false })
    const stream = await fetch(endpoint, post({ ...body, stream: true }))
    assert.equal(stream.status, 200)
    assert.equal(stream.headers.get("x-should-retry"), "false")
    const raw = await stream.text()
    assert.equal(raw.match(/"status":409/g)?.length, name === "Chat" ? 1 : 2)
    assert.equal(raw.match(/"retryable":false/g)?.length, name === "Chat" ? 1 : 2)
    assert.doesNotMatch(raw, /"status":503|response\.completed/u)
  })
}

test("网关 POST 体读取取消保留 AbortError 语义并返回 499，而不是普通 400", async () => {
  const controller = new AbortController()
  let cancelled = 0
  const body = new ReadableStream({ cancel() { cancelled++ } })
  const pending = gateway()(url, { method: "POST", body, signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  const response = await pending
  assert.equal(response.status, 499)
  const { error } = await response.json()
  assert.equal(error.status, 499)
  assert.equal(error.code, "upstream_error")
  assert.equal(cancelled, 1)
})

test("GET /models 接受 URL 及查询串，每次请求重新获取登录态", async () => {
  let count = 0
  const fetch = gateway({
    getAuth: async () => ++count === 1
      ? { access: "fixture", refresh: { clientJwt: "fixture", sessionId: "session", orgId: "org" } }
      : null,
  })
  const input = new URL("https://example.test/v1/models?list=1")
  const response = await fetch(input)
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data, [{ id: "demo", object: "model", name: "Demo", created: 0, owned_by: "capy" }])
  const expired = await fetch(input)
  assert.equal(expired.status, 401)
  assert.equal(expired.headers.get("x-magpie-sign-in"), "expired")
})

test("鉴权加载失败也编码成统一的 401 JSON 响应", async () => {
  const fetch = gateway({ getAuth: async () => { throw new CapyError("session_expired", "fixture expired") } })
  const response = await fetch(url)
  assert.equal(response.status, 401)
  const { error } = await response.json()
  assert.equal(error.code, "session_expired")
  assert.equal(error.status, 401)
})

for (const [route, method, body, status, code, message] of [
  ["responses", "GET", "", 405, "invalid_request", /POST/],
  ["chat/completions", "PUT", "", 405, "invalid_request", /POST/],
  ["unknown", "POST", "{", 501, "not_implemented", /没有实现/],
  ["responses", "POST", "{", 400, "invalid_request", /合法 JSON/],
  ["chat/completions", "POST", json, 413, "invalid_request", /测试大小/],
]) {
  test(`${method} /${route} 流前返回 ${status}，不读取模型目录`, async () => {
    const fetch = gateway({ ...short, loadCatalogFor: assert.fail })
    const response = await fetch(`https://example.test/v1/${route}`, { method, body })
    assert.equal(response.status, status)
    const { error } = await response.json()
    assert.equal(error.code, code)
    assert.match(error.message, message)
  })
}

test("网关在附件占位后构造一次 TurnInput，目录、延迟上传和 chat.stream 复用同一批事实", async t => {
  const dir = process.cwd()
  const messages = [
    { role: "developer", content: snapshot(dir) },
    { role: "assistant", content: HISTORY_TRUNCATION_PREFIX + "旧答复" },
    { role: "user", content: [{ type: "image_url", image_url: "data:image/png;base64,AQ==" }] },
  ]
  let seen
  const fetch = gateway({
    chat: { stream(_session, request, run) {
      seen = { messages: request.messages, run }
      return eventsOf(delta("ok"), done)
    } },
    uploadAttachments: async (_session, items) => items.map(a => ({ file: { index: a.messageIndex } })),
  })
  const parse = t.mock.method(JSON, "parse")
  const response = await fetch(url, { ...post({ model: model.id, messages }), ...workDir(tmpdir()) })
  assert.equal(response.status, 200)
  assert.equal(parse.mock.calls.filter(c => c.arguments[0] === JSON.stringify(dir)).length, 1)
  parse.mock.restore()
  const { run, messages: prepared } = seen
  assert.equal(prepared[1].content, "旧答复")
  assert.equal(prepared[2].content[0].type, "text")
  assert.deepEqual(run.turnInput, buildTurnInput(prepared))
  assert.equal(run.turnInput[2].active, false)
  assert.equal(run.turnInput[2].passive, false)
  assert.equal(run.clientWorkDir, dir)
  const guarded = prepared.map(({ role }) => ({ role, get content() { assert.fail("重复读取工作目录") } }))
  assert.equal(clientWorkDirOf(url, workDir(tmpdir()), guarded, run.turnInput), dir)
  assert.equal(run.verifiedRoot(guarded, run.turnInput), dir)
  assert.equal(clientWorkDirOf(url, workDir(tmpdir()), prepared, run.turnInput.slice(1)), dir)
  prepared[2] = guarded[2]
  assert.deepEqual(await run.uploadFiles(0), [{ index: 2 }])
})

test("Responses 从同批事实拒绝合成或可疑结果借用引用，先于查找原会话", async () => {
  const source = readFileSync(new URL("../src/capy/adapters/host/http-gateway.mjs", import.meta.url), "utf8")
  assert.match(source, /hasSyntheticToolResultInFacts\(turnInput\)/u)
  assert.doesNotMatch(source, /classifySyntheticToolResult/u)
  const runs = []
  const fetch = gateway({
    conversations: { getResponse: assert.fail },
    chat: { stream(_session, _request, run) { runs.push(run); return eventsOf(delta("ok"), done) } },
  })
  for (const [synthetic, extra] of [["suspect", {}], ["fork", { id: "forked-tool-result-read-1", isError: true }]]) {
    const input = [{ type: "function_call_output", call_id: "read", output: "TOOL_OUTCOME_UNKNOWN", ...extra }]
    const send = fields => fetch(responseUrl, post({ model: model.id, input, ...fields }))
    assert.equal((await send({})).status, 200)
    assert.equal(runs.at(-1).turnInput[0].toolRelation.synthetic, synthetic)
    for (const fields of [{ previous_response_id: "prior" }, { conversation: "delta" }]) {
      const response = await send(fields)
      assert.equal(response.status, 409)
      assert.match((await response.json()).error.message, /侧边对话不能借用/u)
    }
  }
  assert.equal(runs.length, 2)
})

test("Responses 过期引用的工具回填流前拒绝，避免重复交付", async () => {
  const fetch = gateway({ chat: { stream: assert.fail } })
  const response = await fetch(responseUrl, post({
    model: model.id, stream: true, previous_response_id: "absent",
    input: [{ type: "function_call_output", call_id: "old", output: "fixture-output" }],
  }))
  assert.equal(response.status, 409)
  assert.equal(response.headers.get("x-should-retry"), "false")
  const { error } = await response.json()
  assert.equal(error.retryable, false)
  assert.match(error.message, /previous_response_id.*工具可能已执行/)
  assert.doesNotMatch(error.message, /fixture-output/)
})

test("Responses 非流式失效引用只在末尾有工具结果时提示核实并禁止重发", async () => {
  const fetch = gateway({ chat: { stream: assert.fail } })
  const input = [{ role: "user", content: "check" }]
  const send = () => fetch(responseUrl, post({ model: model.id, previous_response_id: "absent", input }))
  const plain = await send()
  assert.equal(plain.status, 400)
  const plainError = (await plain.json()).error
  assert.match(plainError.message, /previous_response_id 不存在或已过期/)
  assert.doesNotMatch(plainError.message, /工具可能已执行|不要重发旧结果/)

  input.push(
    { type: "function_call", name: "read", call_id: "old", arguments: "{}" },
    { type: "function_call_output", call_id: "old", output: "fixture-output" },
  )
  const returned = await send()
  assert.equal(returned.status, 409)
  assert.equal(returned.headers.get("x-should-retry"), "false")
  const { error } = await returned.json()
  assert.equal(error.code, "invalid_request")
  assert.match(error.message, /previous_response_id 不存在或已过期.*工具可能已执行.*不要重发旧结果/)
  assert.doesNotMatch(error.message, /fixture-output/)
})

test("Responses 按账号和组织取引用，store=false 只返回本次响应编号", async () => {
  const previous = {}
  let lookup
  let captured
  const fetch = gateway({
    conversations: { getResponse(id, scope) { lookup = [id, scope]; return previous } },
    chat: {
      stream(session, request, run) {
        captured = run
        return eventsOf(delta("ok"), done)
      },
    },
  })
  const input = new Request(responseUrl, post({
    model: model.id, input: "next", store: false, previous_response_id: "earlier",
  }))
  const response = await fetch(input)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).id, "resp_1")
  assert.deepEqual(lookup, ["earlier", { accountKey: "user@org", orgId: "org" }])
  assert.equal(captured.reuseEntry, previous)
  assert.equal(captured.deltaInput, true)
  assert.equal(captured.responseId, undefined)
})

test("Chat JSON 保留工具编号补齐、请求选项和唯一工具终态", async () => {
  let captured
  const fetch = gateway({
    chat: {
      stream(session, request, run) {
        captured = { request, run }
        return eventsOf(delta("intro"), tool, done)
      },
    },
  })
  const response = await fetch(url + "?ignore=1", post({
    ...chatBody, reasoning_effort: "high", response_format: { type: "json_object" }, conversation_id: "declared",
  }))
  const result = await response.json()
  assert.equal(response.status, 200)
  assert.equal(result.choices[0].finish_reason, "tool_calls")
  assert.equal(result.choices[0].message.tool_calls[0].id, "call_2")
  assert.equal(captured.run.reasoningMode, "high")
  assert.equal(captured.run.conversation.conversationId, "declared")
  assert.equal(captured.run.conversation.clientFingerprint, url + "||")
  assert.match(captured.request.responseDirective, /JSON 对象/)
})

test("网关只把请求显式提供的客户端能力传入桥接请求", async () => {
  let captured
  const fetch = gateway({
    chat: {
      stream(session, request) {
        captured = request
        return eventsOf(delta("ok"), done)
      },
    },
  })
  const response = await fetch(url, post({
    ...chatBody,
    capabilities: { coAuthorGuard: { parseable: false }, tools: { Read: { output: ["image"] } } },
  }))
  assert.equal(response.status, 200)
  assert.deepEqual(captured.clientCapabilities, {
    coAuthorGuard: { parseable: false }, tools: { Read: { output: ["image"] } },
  })
  assert.equal(extractClientCapabilities({ metadata: { coAuthorGuard: false } }, url, {}), undefined)
})

for (const [name, endpoint, body] of [
  ["Chat", url, chatBody], ["Responses", responseUrl, { model: model.id, input: "hello" }],
]) {
  test(name + " 按原名保留工具输出声明，能力头只作用于当前请求", async () => {
    const requests = []
    const fetch = gateway({ chat: { stream(_, request) {
      requests.push(request)
      return eventsOf(delta("ok"), done)
    } } })
    const functions = [
      { name: "read", description: "Reads images.", output_schema: { type: "string" } },
      { name: "viewer", outputTypes: ["text", "image"] },
    ]
    const tools = name === "Chat" ? functions.map(fn => ({ type: "function", function: fn }))
      : [{ type: "web_search" }, ...functions.map(fn => ({ type: "function", ...fn }))]
    const headers = { "x-magpie-client-capabilities": "co-author-guard=unparseable" }
    assert.equal((await fetch(endpoint, { ...post({ ...body, tools }), headers })).status, 200)
    assert.equal((await fetch(endpoint, post(body))).status, 200)
    const [first, second] = requests
    assert.deepEqual(first.clientCapabilities, { coAuthorGuard: "unparseable" })
    assert.equal(second.clientCapabilities, undefined)
    const parsed = parseClientTools(first.tools)
    assert.deepEqual(parsed.map(tool => readMediaDeclaration(tool)), ["text", "media"])
    for (const list of [first.tools, parsed]) assert.doesNotMatch(JSON.stringify(list), /output_schema|outputTypes/)
  })
}

test("能力头不从无关字段、损坏 JSON 或不完整值中推断剥离授权", () => {
  for (const value of ["no_co_author_guard=false", '{"x":"coauthor_guard=false"', "coauthor_guard=nope!"]) {
    assert.equal(extractClientCapabilities({}, url, { headers: { "x-client-capabilities": value } }), undefined)
  }
  assert.deepEqual(extractClientCapabilities({}, url, { headers: {
    "x-capy-client-capabilities": '{"co_author_guard":{"can_parse":false}}',
  } }), { co_author_guard: { can_parse: false } })
})

// 仅模拟 Capy 设备和两条上游流。真实回合、注册表、网关及两套编码器共用同一次投递。
function publicFallback(frames, { disconnect = false, store } = {}) {
  const conversations = new ConversationRegistry({ store })
  const log = []
  const app = {
    sessionJwt: async () => randomUUID(),
    async createJam(_, org, input) {
      log.push("create")
      return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null }
    },
    getJam: async () => ({ status: "idle" }),
    interruptJam: async () => {},
    getContextUsage: async () => undefined,
  }
  const chat = new ChatUseCase({
    app, conversations, ids: { ulid: randomUUID, uuid: randomUUID }, clock: Date,
    device: { ensure: async () => ({ id: "demo" }) },
    toolBridge: new ToolBridgeHub(), toolsEnabled: true, nativeBridgePrimary: true,
    realtime: { async *stream() {
      log.push("realtime")
      if (disconnect) throw new Error("offline")
      yield done
    } },
    publicApi: { async *streamThread() {
      log.push("public")
      yield* frames
      yield { event: "run", data: JSON.stringify({ phase: "end" }) }
    } },
  })
  return { fetch: gateway({ app, chat, conversations }), conversations, log }
}

const assistantFrame = text => ({ event: "assistant", data: JSON.stringify({ callId: "c1", text }) })
const droppedFrame = { event: "turn", data: JSON.stringify({ phase: "end", outcome: "dropped" }) }

for (const responses of [false, true]) {
  const route = responses ? responseUrl : url
  const protocol = responses ? "Responses" : "Chat"
  const body = responses ? { model: model.id, input: "hello" } : chatBody
  function truncated(events, realUsage) {
    return gateway({ chat: { async *stream(_, request, run) {
      run.historyTruncated = true
      run.realUsage = realUsage
      yield* events
    } } })
  }

  function readOutput(raw, stream) {
    const frames = stream ? raw.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6))) : []
    const result = stream ? responses ? frames.at(-1).response : frames.at(-1) : JSON.parse(raw)
    const content = responses ? result.output.find(item => item.type === "message").content[0].text
      : stream ? frames.map(frame => frame.choices?.[0]?.delta?.content).join("") : result.choices[0].message.content
    return { content, usage: result.usage }
  }

  for (const stream of [false, true]) {
    const mode = protocol + (stream ? " SSE" : " JSON")
    const request = extra => ({ ...post({ ...body, stream, ...extra }), headers: { "x-capy-session": "public" } })

    test(mode + " 公开流短帧不回退前缀，交付正文和落盘摘要一致", async t => {
      const dir = mkdtempSync(path.join(tmpdir(), "capy-public-"))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const store = new FileConversationStore({ dir })
      const { fetch, log } = publicFallback([
        ...["你", "你好", "你"].map(assistantFrame),
        { event: "transcript", data: JSON.stringify({ source: "assistant", callId: "c1", text: "你好！" }) },
      ], { store })
      const raw = await (await fetch(route, request())).text()
      assert.deepEqual(log, ["create", "realtime", "public"])
      const { content } = readOutput(raw, stream)
      assert.equal(content, "你好！")
      if (responses && stream) {
        const pieces = raw.split("\n").filter(line => line.startsWith("data: {"))
          .map(line => JSON.parse(line.slice(6))).filter(event => event.type === "response.output_text.delta")
        assert.equal(pieces.map(event => event.delta).join(""), content)
      }
      const [saved] = store.loadAll()
      assert.equal(saved.entries[0].replyHash, replyDigest({ role: "assistant", content }))
      assert.equal(saved.responses.length, responses ? 1 : 0)
    })

    for (const [label, frames, required, disconnect] of [
      ["实时流空结束后强制工具", [assistantFrame("正文")], true, false],
      ["实时流首帧前断开后强制工具", [assistantFrame("正文")], true, true],
      ["空结束", []],
      ["纯空白", [assistantFrame("  ")]],
      ["正文被丢弃", [assistantFrame("旧答"), droppedFrame]],
      ["丢弃后另有正文", [assistantFrame("旧答"), droppedFrame, assistantFrame("后答")]],
    ]) {
      test(mode + " 公开流" + label + "不提交成功引用", async () => {
        const { fetch, conversations, log } = publicFallback(frames, { disconnect })
        const fn = { name: "lookup", parameters: { type: "object" } }
        const tools = [responses ? { type: "function", ...fn } : { type: "function", function: fn }]
        const reply = await fetch(route, request(required ? { tools, tool_choice: "required" } : {}))
        const raw = await reply.text()
        assert.deepEqual(log, ["create", "realtime", "public"])
        assert.match(raw, required ? /tool_choice=required/ : /未收到最终答复/)
        if (stream) assert.match(raw, responses ? /event: response\.failed/ : /"error":/)
        else assert.ok(JSON.parse(raw).error)
        assert.doesNotMatch(raw, /response\.completed|"finish_reason":"stop"|后答/)
        // SSE 关闭下游后才会 return 上游生成器，等错误收尾再核对注册表。
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(conversations.responses.size, 0)
        const [entry] = conversations.entries.values()
        assert.equal(entry.needsProbe, true)
        assert.equal(entry.busy, false)
      })
    }

    test(mode + " 地区拒绝前或分片间的心跳透传，不放出拒绝正文", async () => {
      const refusal = "The free version of this model, supported by ads, is available only in these countries"
      const heartbeat = { type: "keepalive" }
      for (const events of [[heartbeat, delta(refusal)], [delta(refusal.slice(0, 20)), heartbeat, delta(refusal.slice(20))]]) {
        const fetch = gateway({ chat: { stream: () => eventsOf(...events, done) } })
        const raw = await (await fetch(route, request())).text()
        assert.match(raw, /region_unsupported/)
        assert.doesNotMatch(raw, /The free version|response\.completed|"finish_reason":"stop"/)
        if (stream) assert.match(raw, /: keepalive\n\n/)
      }
    })

    test(`${protocol} ${stream ? "SSE" : "JSON"} 裁剪后空流、快速失败和无效工具都不先发提示`, async () => {
      const error = { type: "error", error: new CapyError("upstream_unavailable", "fixture") }
      for (const events of [[], [done], [error], [{ type: "reasoning", text: "r" }, { type: "keepalive" }, delta("  "), done],
        [delta("The free version of this model, supported by ads, is available only in these countries"), done],
        [{ type: "tool", calls: [{ name: "" }] }]]) {
        const reply = await truncated(events)(route, post({ ...body, stream }))
        const raw = await reply.text()
        assert.ok(!raw.includes(HISTORY_TRUNCATION_PREFIX.trimEnd()))
        if (!stream) assert.ok(JSON.parse(raw).error)
        else if (responses) assert.match(raw, /event: response\.failed/u)
        else assert.match(raw, /"error":/u)
      }
      const reply = await truncated([delta("半"), delta("句"), error])(route, post({ ...body, stream }))
      const raw = await reply.text()
      assert.equal(raw.split(HISTORY_TRUNCATION_PREFIX.trimEnd()).length - 1, stream ? 1 : 0)
      assert.match(raw, /upstream_unavailable/u)
    })

    test(`${protocol} ${stream ? "SSE" : "JSON"} 结构化 JSON 不拼接提示，普通文本保留输出预算和真实用量`, async () => {
      const format = { type: "json_object" }
      const option = responses ? { text: { format } } : { response_format: format }
      const json = await truncated([delta('{"ok":true}'), done])(route, post({ ...body, ...option, stream }))
      const jsonRaw = await json.text()
      assert.ok(!jsonRaw.includes(HISTORY_TRUNCATION_PREFIX.trimEnd()))
      assert.deepEqual(JSON.parse(readOutput(jsonRaw, stream).content), { ok: true })
      const events = [{ type: "reasoning", text: "r" }, { type: "keepalive" }, delta(" "), delta("正文省略"), done]
      const limited = await truncated(events, { completionTokens: 17 })(route, post({
        ...body, stream, [responses ? "max_output_tokens" : "max_tokens"]: 3,
      }))
      const raw = await limited.text()
      const { content, usage } = readOutput(raw, stream)
      assert.equal(content, HISTORY_TRUNCATION_PREFIX + " 正文")
      assert.equal(responses ? usage.output_tokens : usage.completion_tokens, 17)
      assert.match(raw, responses ? /max_output_tokens/u : /"finish_reason":"length"/u)
    })
  }
}

test("裁剪提示在旧信封识别后输出，工具参数不变，正文后接工具不重复提示", async () => {
  for (const intro of [false, true]) {
    const fetch = gateway({ chat: { async *stream(_, request, run) {
      run.historyTruncated = true
      if (intro) {
        yield delta("开始")
        yield tool
      } else {
        run.toolTrackStrategy = { mode: "legacy", acceptTextEnvelope: true, allowNewCalls: true, allowedNames: ["read"] }
        yield delta(JSON.stringify({ tool_calls: [{ name: "read", arguments: {} }] }))
      }
      yield done
    } } })
    const reply = await fetch(url, post(chatBody))
    const { choices } = await reply.json()
    assert.equal(choices[0].message.content, HISTORY_TRUNCATION_PREFIX + (intro ? "开始" : ""))
    assert.equal(choices[0].finish_reason, "tool_calls")
    assert.deepEqual(choices[0].message.tool_calls.map(c => c.function), [call])
  }
})

test("Responses SSE 恢复首轮拦住正文后的工具，只交付失败终态并关闭底层流", async () => {
  let closed = 0
  const samples = []
  const fetch = gateway({
    chat: {
      async *stream(session, request, run) {
        try {
          yield delta("intro")
          run.recoveryTextOnly = true
          yield tool
        } finally {
          closed++
        }
      },
    },
    logger: { event: name => samples.push(name) },
  })
  const response = await fetch(responseUrl, post({ model: model.id, input: "hello", stream: true }))
  assert.equal(response.status, 200)
  const raw = await response.text()
  assert.equal(raw.match(/event: response\.failed/g)?.length, 1)
  assert.match(raw, /只允许文字/)
  assert.doesNotMatch(raw, /response\.completed|function_call/)
  assert.equal(closed, 1)
  assert.ok(!samples.includes("context_usage_sample"))
})

test("Chat SSE 附件先预检，范围与下标取交集，选定线程后释放附件", async () => {
  const selected = []
  let signal
  const ranges = []
  const fetch = gateway({
    uploadAttachments: async (session, attachments, runSignal) => {
      signal = runSignal
      selected.push(attachments.map(a => a.messageIndex))
      return attachments.map(a => ({ file: { fileId: String(a.messageIndex) } }))
    },
    app: { getContextUsage: async () => ({ usedTokens: 42 }) },
    chat: {
      sessionJwt: async () => "fixture",
      stream: assert.fail,
      async openAttachmentStream(session, request, run) {
        ranges.push(await run.uploadFiles(1, 3, new Set([0, 2, 3])))
        ranges.push(await run.uploadFiles(3))
        assert.equal(signal, run.signal)
        run.onThread({ id: "thread" })
        ranges.push(await run.uploadFiles(0))
        return eventsOf(delta("ok"), done)
      },
    },
  })
  const messages = Array.from({ length: 4 }, () => ({
    role: "user", content: [{ type: "image_url", image_url: "data:image/png;base64,AQ==" }],
  }))
  const response = await fetch(url, post({ model: model.id, messages, stream: true }))
  assert.equal(response.status, 200)
  assert.deepEqual(selected, [[2], [3]])
  assert.deepEqual(ranges, [[{ fileId: "2" }], [{ fileId: "3" }], []])
  const raw = await response.text()
  assert.match(raw, /"prompt_tokens":42/)
  assert.equal(raw.match(/data: \[DONE\]/g)?.length, 1)
})
