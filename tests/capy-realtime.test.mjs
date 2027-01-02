// tests/capy-realtime.test.mjs —— 桌面端 realtime WebSocket 协议与回退边界
//
// 全部离线：WebSocket 用假实现，不发真实连接。

import test from "node:test"
import assert from "node:assert/strict"

import { RealtimeClient, RealtimeUnavailableError } from "../src/capy/adapters/capy/realtime-client.mjs"
import { CAPY_APP_ORIGIN, CAPY_REALTIME } from "../src/capy/adapters/capy/endpoints.mjs"
import { UA } from "../src/capy/adapters/capy/client-version.mjs"
import { JamSession } from "../src/capy/application/jam-session.mjs"

class FakeWebSocket {
  static instances = []
  constructor(url, options = {}) {
    this.url = url
    this.options = options
    this.readyState = 0
    this.listeners = new Map()
    this.sent = []
    FakeWebSocket.instances.push(this)
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(fn)
  }
  emit(type, event = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event)
  }
  send(data) {
    this.sent.push(data)
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit("close", { code, reason })
  }
  open() {
    this.readyState = 1
    this.emit("open", {})
  }
  message(data) {
    this.emit("message", { data })
  }
}

function delta(jamId, value) {
  return JSON.stringify({ type: "delta", jamId, delta: value })
}

const messageCall = (id, text, files = ["private-path"]) => ({
  type: "tool-call", id, name: "message_user", input: { state: "final", text, files },
})
const delivered = id => ({ type: "tool-result", id, name: "message_user", result: { ok: true } })
const flush = () => new Promise(resolve => setImmediate(resolve))

function deliveryStream(options = {}) {
  const logs = [], events = []
  const logger = { event(name, fields) { logs.push({ name, fields }) } }
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, logger, settleMs: 10, nativeToolSettleMs: 50 })
  const stream = client.stream({ jamId: "private-jam", ...options })
  const end = (async () => { for await (const event of stream) events.push(event) })()
  const ws = FakeWebSocket.instances.at(-1)
  ws.open()
  const send = value => ws.message(delta("private-jam", value))
  const llm = event => send({ type: "llm-event", event })
  const done = () => { send({ type: "run-end", status: "done" }); return end }
  return { ws, logs, events, send, llm, done, end }
}

test("附件失败后省略 files 的旧调用回声不能抢占无附件重答", async () => {
  const { events, llm, done } = deliveryStream()
  const call = messageCall("failed", "旧稿")
  llm(call)
  llm({ ...delivered(call.id), type: "tool-error" })
  llm({ ...call, input: { state: "final", text: "旧稿" } })
  llm(delivered(call.id))
  llm(messageCall("replacement", "新稿", []))
  await done()
  assert.deepEqual(events, [{ type: "delta", text: "新稿" }, { type: "done" }])
})

test("确认后的重复调用和结果不能取消或延长已安排的结算", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  const { events, llm, send, end, ws } = deliveryStream()
  const call = messageCall("proof", "答复")
  llm(call)
  send({ type: "turn-end", outcome: "settled" })
  llm(delivered(call.id))
  t.mock.timers.tick(9)
  llm(call)
  llm(delivered(call.id))
  t.mock.timers.tick(1)
  assert.equal(ws.readyState, 3)
  await end
  assert.deepEqual(events, [{ type: "delta", text: "答复" }, { type: "done" }])
})

test("实时 dropped 清理待定附件并保留丢弃信号，迟到的确认不能充当答复", async () => {
  const { events, llm, send, done } = deliveryStream()
  llm(messageCall("discard", "候选"))
  send({ type: "turn-end", outcome: "dropped" })
  llm(delivered("discard"))
  await done()
  assert.deepEqual(events, [{ type: "dropped" }, { type: "done" }])
})

test("官方 text 结果在 run-end 前立即确认附件正文，重复回声与后续工具不重交", async () => {
  const { events, logs, llm, done } = deliveryStream()
  const call = messageCall("upload", "报告已发出。")
  const result = {
    type: "tool-result", name: call.name, id: call.id,
    result: { type: "text", value: "Message delivered." },
    output: { structured: null, content: [] },
  }
  llm(call)
  await flush()
  assert.deepEqual(events, [])
  llm(result)
  await flush()
  assert.deepEqual(events, [{ type: "delta", text: call.input.text }])
  assert.deepEqual(logs.map(l => [l.fields.action, l.fields.reason]), [["pending", "files"], ["commit", "confirmed"]])
  llm(result)
  llm({ type: "text-delta", text: call.input.text })
  llm({ type: "tool-call", id: "next", name: "execute", input: {} })
  await done()
  assert.deepEqual(events.map(e => e.type), ["delta", "native_tool", "done"])
  assert.equal(logs.length, 2)
})

test("官方 json 结果确认时保留调用前进度，只补调用后已流出正文的后缀", async () => {
  const { events, logs, llm, done } = deliveryStream()
  llm({ type: "text-delta", text: "正在准备。" })
  llm(messageCall("files", "报告已发出。"))
  llm({ type: "text-delta", text: "报告" })
  llm({ ...delivered("files"), result: { type: "json", value: { messageId: "one" } } })
  await flush()
  assert.deepEqual(events.map(e => e.text), ["正在准备。", "报告", "已发出。"])
  assert.equal(logs.at(-1).fields.reason, "confirmed")
  await done()
  assert.equal(events.at(-1).type, "done")
  assert.equal(events.length, 4)
})

for (const filesFirst of [false, true]) {
  test("附件在 text " + (filesFirst ? "前" : "后") + "，闭合参数和匹配成功前不交付，结果只生效一次", async () => {
    const { ws, logs, events, llm, done } = deliveryStream()
    const id = "private-call"
    const input = filesFirst
      ? { files: [{ path: "private-path" }], state: "final", text: "private-answer" }
      : { state: "final", text: "private-answer", files: [{ path: "private-path" }] }
    llm({ type: "tool-input-start", id, name: "message_user" })
    const raw = JSON.stringify(input)
    const piece = text => llm({ type: "tool-input-delta", id, text })
    for (const ch of raw.slice(0, -1)) piece(ch)
    await flush()
    assert.deepEqual(events, [])
    assert.deepEqual(logs, [])
    piece("} ")
    llm({ ...messageCall(id), input: raw })
    llm(delivered("different"))
    llm({ ...delivered(id), name: "another_tool" })
    llm({ ...delivered(id), result: {} })
    ws.message(delta("another-jam", { type: "llm-event", event: delivered(id) }))
    await flush()
    assert.deepEqual(events, [])
    llm(delivered(id))
    await flush()
    assert.deepEqual(events, [{ type: "delta", text: input.text }])
    llm(delivered(id))
    llm({ ...delivered(id), type: "tool-error" })
    llm({ type: "text-delta", text: input.text })
    await done()
    assert.deepEqual(events, [{ type: "delta", text: input.text }, { type: "done" }])
    assert.deepEqual(logs.map(l => l.fields.action), ["pending", "commit"])
    assert.equal(logs[1].name, "message_user_delivery")
    assert.deepEqual(logs[1].fields, {
      action: "commit", reason: "confirmed", fileCount: 1, textLength: input.text.length, resultType: "tool-result",
    })
    assert.doesNotMatch(JSON.stringify(logs), /private-/)
  })
}

for (const files of [undefined, []]) {
  test("无附件快速路径在完整参数闭合时交付，无需等待 tool-call " + JSON.stringify(files), async () => {
    const { events, llm, done } = deliveryStream()
    const id = "plain"
    const input = { state: "final", text: "提前显示", files }
    const raw = JSON.stringify(input)
    llm({ type: "tool-input-delta", name: "message_user", id, text: raw.slice(0, -1) })
    await flush()
    assert.deepEqual(events, [])
    llm({ type: "tool-input-delta", id, text: "}" })
    await flush()
    assert.deepEqual(events, [{ type: "delta", text: input.text }])
    llm({ ...messageCall(id), input })
    llm({ type: "text-delta", text: input.text })
    await done()
    assert.equal(events.length, 2)
  })
}

for (const failure of [{ type: "tool-error", message: "private-error" }, { result: { isError: true } }]) {
  test("附件交付" + (failure.type ?? "失败结果") + "后可在同流改答，失败和重复帧不泄露正文", async () => {
    const { events, logs, llm, done } = deliveryStream()
    const failed = messageCall("secret", "private-first")
    llm({ type: "tool-input-delta", id: failed.id, name: failed.name, text: JSON.stringify(failed.input) })
    llm({ ...delivered(failed.id), ...failure })
    llm(failed)
    llm(delivered(failed.id))
    llm({ type: "reasoning-delta", text: "private-reasoning" })
    if (failure.type) llm(messageCall("retry", "修正版", []))
    else llm({ type: "text-delta", text: "修正版" })
    await done()
    assert.deepEqual(events, [
      { type: "reasoning", text: "private-reasoning" }, { type: "delta", text: "修正版" }, { type: "done" },
    ])
    assert.equal(logs[1].fields.reason, "failed")
    assert.doesNotMatch(JSON.stringify(logs), /private-|secret/)
  })
}

test("并行候选按调用编号结算，普通分片即时交付，成功只补齐同段后缀", async () => {
  const { events, llm, done } = deliveryStream()
  llm(messageCall("a", "第一份"))
  llm(messageCall("b", "最终答复"))
  llm({ ...delivered("a"), result: { success: false } })
  llm({ type: "text-delta", text: "最终" })
  await flush()
  assert.deepEqual(events, [{ type: "delta", text: "最终" }])
  llm(delivered("b"))
  llm(delivered("a"))
  llm({ type: "text-delta", text: "答复" })
  await done()
  assert.deepEqual(events, [{ type: "delta", text: "最终" }, { type: "delta", text: "答复" }, { type: "done" }])
})

test("完整调用撤销候选时不回显工作消息，省略 files 的回声也不能提前确认", async () => {
  const { events, llm, done } = deliveryStream()
  for (const id of ["working", "echo"]) {
    const call = messageCall(id, "待核实")
    llm({ type: "tool-input-delta", id, name: call.name, text: JSON.stringify(call.input) })
    llm({ ...call, input: { state: id === "working" ? "working" : "final", text: call.input.text } })
    if (id === "working") llm(delivered(id))
    else llm({ ...delivered(id), type: "tool-error" })
  }
  llm(messageCall("plain", "最终稿", []))
  await done()
  assert.deepEqual(events, [{ type: "delta", text: "最终稿" }, { type: "done" }])
})

test("失败前有进度，失败后的流式正文与无附件修正只交付一份", async () => {
  const { events, llm, done } = deliveryStream()
  llm({ type: "text-delta", text: "正在处理。" })
  llm(messageCall("file", "早期文字"))
  llm({ type: "text-delta", text: "新" })
  llm({ ...delivered("file"), result: { status: "failed" } })
  llm(messageCall("plain", "新稿", []))
  await done()
  assert.deepEqual(events, [
    { type: "delta", text: "正在处理。" }, { type: "delta", text: "新" }, { type: "delta", text: "稿" }, { type: "done" },
  ])
})

test("同 jam 的直接结果帧按编号核对，附件失败前已流出的相同正文不重复", async () => {
  const { events, send, llm, done } = deliveryStream()
  llm({ type: "text-delta", text: "相同内容" })
  llm(messageCall("first", "相同内容"))
  send({ ...delivered("first"), type: "tool-error" })
  llm(messageCall("second", "相同内容"))
  send(delivered("second"))
  llm({ type: "text-delta", text: "相同内容" })
  await done()
  assert.deepEqual(events, [{ type: "delta", text: "相同内容" }, { type: "done" }])
})

test("settled 后窗口内确认附件，按正常计时收尾且重复结果不延长等待", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  const { events, send, llm, end, ws } = deliveryStream()
  llm(messageCall("file", "已确认"))
  send({ type: "turn-end", outcome: "settled" })
  t.mock.timers.tick(12)
  llm(delivered("file"))
  t.mock.timers.tick(9)
  assert.equal(ws.readyState, 1)
  llm(delivered("file"))
  t.mock.timers.tick(1)
  assert.equal(ws.readyState, 3)
  await end
  assert.deepEqual(events, [{ type: "delta", text: "已确认" }, { type: "done" }])
})

test("已流出的完整正文不与成功的附件消息重复，working、残缺调用及畸形 files 均不占用最终答复", async () => {
  const { events, llm, done } = deliveryStream()
  for (const input of [
    { state: "working", text: "工作中", files: ["file"] },
    '{"state":"final","text":"不可见"', { state: "final", text: "不可见", files: {} },
  ]) {
    llm({ ...messageCall("invalid"), input })
    llm(delivered("invalid"))
  }
  llm({ type: "text-delta", text: "答案" })
  llm(messageCall("ok", "答案"))
  llm(delivered("ok"))
  await done()
  assert.deepEqual(events, [{ type: "delta", text: "答案" }, { type: "done" }])
})

test("settled 不确认附件，随后失败仍允许修正，迟到结果不能改变结算时限", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  const { events, send, llm, end, ws } = deliveryStream()
  llm(messageCall("file", "不可见"))
  send({ type: "turn-end", outcome: "settled" })
  t.mock.timers.tick(12)
  assert.equal(ws.readyState, 1)
  llm({ ...delivered("file"), type: "tool-error" })
  llm(messageCall("replacement", "修正", []))
  send({ type: "turn-end", outcome: "settled" })
  t.mock.timers.tick(8)
  llm(delivered("file"))
  t.mock.timers.tick(2)
  assert.equal(ws.readyState, 3)
  await end
  assert.deepEqual(events, [{ type: "delta", text: "修正" }, { type: "done" }])
})

test("正常终态仅兜底唯一未确认文字，有替代文字、工具或多个候选时不猜测", async () => {
  for (const variant of ["only", "text", "tool", "held", "multiple"]) {
    const { events, logs, llm, done } = deliveryStream({ holdEmptyRunEnd: variant === "only", hasPendingTool: () => variant === "held" })
    llm(messageCall("candidate", "未确认文字"))
    if (variant === "text") llm({ type: "text-delta", text: "其他正文" })
    if (variant === "tool") llm({ type: "tool-call", name: "execute", id: "tool" })
    if (variant === "multiple") llm(messageCall("other", "另一份"))
    await done()
    assert.deepEqual(events.filter(e => e.type === "delta").map(e => e.text),
      variant === "only" ? ["未确认文字"] : variant === "text" ? ["其他正文"] : [])
    assert.deepEqual(events.at(-1), { type: "done" })
    assert.equal(logs.some(l => l.fields.reason === "unconfirmed_text"), variant === "only")
    assert.equal(logs.some(l => l.fields.reason === "confirmed"), false)
  }
})

test("失败、取消、提供商错误都不提交候选，旧连接结果不能修改新订阅", async () => {
  for (const variant of ["failed", "aborted", "provider-error", "cancel"]) {
    const controller = new AbortController()
    const old = deliveryStream({ signal: controller.signal })
    old.llm(messageCall("old", "旧答复"))
    if (variant === "cancel") controller.abort()
    else if (variant === "provider-error") old.llm({ type: variant, message: "结束" })
    else old.send({ type: "run-end", status: variant })
    if (variant === "cancel") await assert.rejects(old.end, { name: "AbortError" })
    else {
      await old.end
      assert.equal(old.events[0].type, variant === "provider-error" ? "error" : "failed")
    }
    assert.equal(old.events.some(e => e.type === "delta"), false)
    const current = deliveryStream()
    current.llm(messageCall("new", "新答复"))
    old.llm(delivered("new"))
    current.llm(delivered("old"))
    await flush()
    assert.deepEqual(current.events, [])
    current.llm(delivered("new"))
    await current.done()
    assert.deepEqual(current.events, [{ type: "delta", text: "新答复" }, { type: "done" }])
  }
})

test("新生成、回合及再次订阅均释放旧附件候选，迟到结果不能吞掉新正文", async () => {
  for (const boundary of ["start", "turn-start", "run-start", "subscribed"]) {
    const { events, send, ws, llm, done } = deliveryStream()
    ws.message(JSON.stringify({ type: "subscribed" }))
    llm(messageCall("old", "旧答复"))
    if (boundary === "start") llm({ type: boundary })
    else if (boundary === "subscribed") ws.message(JSON.stringify({ type: boundary }))
    else send({ type: boundary })
    llm(delivered("old"))
    llm({ type: "text-delta", text: "新答复" })
    await done()
    assert.deepEqual(events, [{ type: "delta", text: "新答复" }, { type: "done" }])
  }
})

for (const mode of ["slow-open", "no-ack", "late-open", "no-open", "cancel"]) {
  test("订阅交接：真实适配器区分握手和订阅确认 " + mode, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    FakeWebSocket.instances = []
    const realtime = new RealtimeClient({ WebSocketImpl: FakeWebSocket })
    const session = new JamSession({ realtime, jamId: "slow" })
    session.start()
    t.after(() => session.close())
    const ws = FakeWebSocket.instances[0]
    let result
    const waiting = session.waitSubscribed().then(value => { result = value })
    const advance = async ms => {
      t.mock.timers.tick(ms)
      await new Promise(resolve => setImmediate(resolve))
    }
    if (mode === "cancel") {
      session.close()
      await advance(1)
    } else if (mode === "no-open") {
      await advance(11999)
      assert.equal(result, undefined)
      await advance(1)
    } else {
      const delay = mode === "slow-open" ? 6500 : mode === "late-open" ? 11000 : 0
      await advance(delay)
      assert.equal(result, undefined)
      ws.open()
      const remaining = Math.min(5000, 12000 - delay)
      await advance(remaining - 1)
      assert.equal(result, undefined)
      if (mode === "slow-open") ws.message(JSON.stringify({ type: "subscribed", scopes: ["jam:slow"] }))
      await advance(1)
    }
    assert.equal(result, mode === "slow-open")
    await waiting
    session.close()
    assert.equal(ws.readyState, 3)
    assert.equal(FakeWebSocket.instances.length, 1)
  })
}

test("RealtimeClient：连接 realtime、auth + subscribe、text-delta 与 run-end done", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({
    token: "jwt-token",
    refreshToken: async () => "jwt-token",
    jamId: "jam_1",
  })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  assert.ok(ws)
  assert.equal(ws.url, CAPY_REALTIME)
  assert.equal(ws.options.headers.origin, CAPY_APP_ORIGIN)
  assert.equal(ws.options.headers["user-agent"], UA)
  ws.open()
  const frames = ws.sent.map((item) => JSON.parse(item))
  assert.deepEqual(frames[0], { type: "auth", token: "jwt-token" })
  assert.deepEqual(frames[1], {
    type: "subscribe",
    scopes: ["jam:jam_1"],
    jamOnlyTables: ["ledger", "machine", "machine_backing", "mobile_session"],
  })
  ws.message(JSON.stringify({ type: "subscribed", scopes: ["jam:jam_1"] }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "你" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "好" } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  assert.deepEqual(await first, { value: { type: "delta", text: "你" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "delta", text: "好" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)
})

test("RealtimeClient：reasoning-delta 产出思考事件，message_user tool-input-delta 可提前补齐最终文本", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-start", id: "r1" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-delta", id: "r1", text: "先看" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-delta", id: "r1", text: "日志" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-end", id: "r1" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-start", id: "c1", name: "message_user" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-delta", id: "c1", name: "message_user", text: '{"state":"final","text":"结' } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-delta", id: "c1", name: "message_user", text: '论"}' } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-call", id: "c1", name: "message_user", input: { state: "final", text: "结论" } } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  assert.deepEqual(await first, { value: { type: "reasoning", text: "先看" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "reasoning", text: "日志" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "delta", text: "结论" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)
})

test("RealtimeClient：message_user working 文本里出现 state:final 字样不会被误判为最终回答", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-start", id: "c1", name: "message_user" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-delta", id: "c1", name: "message_user", text: '{"state":"working","text":"里面写着 \\"state\\":\\"final\\""}' } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-call", id: "c1", name: "message_user", input: { state: "working", text: "里面写着 \"state\":\"final\"" } } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "真正答案" } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  assert.deepEqual(await first, { value: { type: "delta", text: "真正答案" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)
})

test("RealtimeClient：message_user final 补齐文本且不与 text-delta 重复", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", {
    type: "llm-event",
    event: { type: "tool-call", id: "c1", name: "message_user", input: { state: "final", text: "OK" } },
  }))
  ws.message(delta("jam_1", { type: "run-end", status: "idle" }))
  assert.deepEqual(await first, { value: { type: "delta", text: "OK" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)

  FakeWebSocket.instances = []
  const dedup = client.stream({ token: "jwt", jamId: "jam_2" })
  const dedupFirst = dedup.next()
  const ws2 = FakeWebSocket.instances[0]
  ws2.open()
  ws2.message(delta("jam_2", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "OK" } }))
  ws2.message(delta("jam_2", {
    type: "llm-event",
    event: { type: "tool-call", id: "c1", name: "message_user", input: { state: "final", text: "OK" } },
  }))
  ws2.message(delta("jam_2", { type: "run-end", status: "idle" }))
  assert.deepEqual(await dedupFirst, { value: { type: "delta", text: "OK" }, done: false })
  assert.deepEqual(await dedup.next(), { value: { type: "done" }, done: false })
  assert.equal((await dedup.next()).done, true)
})

for (const [status, nativeTool] of [[undefined, false], ["", false], [null, false], ["running", false], [undefined, true]]) {
  const label = status === undefined ? "缺少状态" : "status=" + JSON.stringify(status)
  test("RealtimeClient：settled 后 run-end " + label + " 保留原定" + (nativeTool ? "工具" : "") + "结算时间", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
    const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 20, nativeToolSettleMs: 50 })
    const stream = client.stream({ jamId: "settle" })
    const first = stream.next()
    const ws = FakeWebSocket.instances.at(-1)
    ws.open()
    if (nativeTool)
      ws.message(delta("settle", { type: "llm-event", event: { type: "tool-input-start", name: "execute" } }))
    ws.message(delta("settle", { type: "turn-end", outcome: "settled" }))
    t.mock.timers.tick(7)
    ws.message(delta("settle", { type: "run-end", status }))
    t.mock.timers.tick((nativeTool ? 50 : 20) - 8)
    assert.equal(ws.readyState, 1)
    t.mock.timers.tick(1)
    assert.equal(ws.readyState, 3)
    assert.deepEqual(await first, { value: { type: "done" }, done: false })
    assert.equal((await stream.next()).done, true)
  })
}

test("RealtimeClient：run-end completed 和 error 立即结束已排定结算的流", async () => {
  for (const [status, type] of [["completed", "done"], ["error", "failed"]]) {
    const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket })
    const stream = client.stream({ jamId: "terminal" })
    const first = stream.next()
    const ws = FakeWebSocket.instances.at(-1)
    ws.open()
    ws.message(delta("terminal", { type: "turn-end", outcome: "settled" }))
    ws.message(delta("terminal", { type: "run-end", status }))
    assert.equal(ws.readyState, 3)
    assert.deepEqual(await first, { value: { type }, done: false })
    assert.equal((await stream.next()).done, true)
  }
})

test("RealtimeClient：settled 后新一轮已开始，断开不能沿用前一轮的完成状态", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket })
  const iterator = client.stream({ jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", { type: "turn-end", outcome: "settled" }))
  ws.message(delta("jam_1", { type: "turn-start" }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", text: "半句" } }))
  ws.close(1006, "")
  assert.equal((await first).value.text, "半句")
  await assert.rejects(iterator.next(), RealtimeUnavailableError)
})

test("RealtimeClient：provider-error 映射为 CapyError，run-end failed 产出 failed", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", {
    type: "llm-event",
    event: { type: "provider-error", message: "slow down", code: "rate_limited", status: 429, retryable: true },
  }))
  const errorStep = await first
  assert.equal(errorStep.value.type, "error")
  assert.equal(errorStep.value.error.kind, "rate_limited")
  assert.equal(errorStep.value.error.retryable, true)
  assert.equal((await iterator.next()).done, true)

  FakeWebSocket.instances = []
  const failed = client.stream({ token: "jwt", jamId: "jam_2" })
  const failedFirst = failed.next()
  const ws2 = FakeWebSocket.instances[0]
  ws2.open()
  ws2.message(delta("jam_2", { type: "run-end", status: "failed" }))
  assert.deepEqual(await failedFirst, { value: { type: "failed" }, done: false })
  assert.equal((await failed.next()).done, true)
})

test("RealtimeClient：turn-end settled 在 settleMs 后结束；连接提前关闭会退避", async () => {
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    FakeWebSocket.instances = []
    const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
    const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
    const first = iterator.next()
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "ok" } }))
    ws.message(delta("jam_1", { type: "turn-end", outcome: "settled" }))
    assert.deepEqual(await first, { value: { type: "delta", text: "ok" }, done: false })
    assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
    assert.equal((await iterator.next()).done, true)

    FakeWebSocket.instances = []
    const closing = client.stream({ token: "jwt", jamId: "jam_3" })
    const pending = closing.next()
    const ws2 = FakeWebSocket.instances[0]
    ws2.open()
    ws2.close(1006, "")
    await assert.rejects(() => pending, (error) => error instanceof RealtimeUnavailableError)
    const count = FakeWebSocket.instances.length
    await assert.rejects(
      () => client.stream({ token: "jwt", jamId: "jam_4" }).next(),
      (error) => error instanceof RealtimeUnavailableError,
    )
    assert.equal(FakeWebSocket.instances.length, count)
  } finally {
    clearTimeout(keepAlive)
  }
})

test("RealtimeClient：原生工具调用产出 native_tool，turn-end settled 不提前结束，下一轮继续", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "reasoning-delta", id: "r1", text: "先想" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-input-start", id: "c1", name: "execute" } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "tool-call", id: "c1", name: "execute", input: { code: "return 1" } } }))
  ws.message(delta("jam_1", { type: "turn-end", outcome: "settled" }))
  assert.deepEqual(await first, { value: { type: "reasoning", text: "先想" }, done: false })
  assert.deepEqual(await iterator.next(), {
    value: { type: "native_tool", name: "execute", input: { code: "return 1" } },
    done: false,
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  ws.message(delta("jam_1", { type: "turn-start" }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "改用信封" } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  assert.deepEqual(await iterator.next(), { value: { type: "delta", text: "改用信封" }, done: false })
  assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
  assert.equal((await iterator.next()).done, true)
})

test("RealtimeClient：abort 信号以 AbortError 结束", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const controller = new AbortController()
  const iterator = client.stream({ token: "jwt", jamId: "jam_1", signal: controller.signal })
  const pending = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  controller.abort()
  await assert.rejects(() => pending, (error) => error instanceof DOMException && error.name === "AbortError")
})

test("RealtimeClient：缺少 WebSocket 时标记不可用，isAvailable 变 false", async () => {
  const client = new RealtimeClient({ WebSocketImpl: false })
  assert.equal(client.isAvailable(), true)
  await assert.rejects(
    () => client.stream({ token: "jwt", jamId: "jam_1" }).next(),
    (error) => error instanceof RealtimeUnavailableError,
  )
  assert.equal(client.isAvailable(), false)
})

test("用量对账：空步骤不能覆盖 finish，已上报步骤不再累加总数", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  const emit = (type, usage) => ws.message(delta("jam_1", { type: "llm-event", event: { type, usage } }))
  emit("step-finish", { inputTokens: null, outputTokens: " " })
  emit("finish", { inputTokens: false, prompt_tokens: "35", outputTokens: 0 })
  emit("step-start")
  emit("step-finish", { inputTokens: "40", outputTokens: 12, cacheReadTokens: null })
  emit("step-start")
  emit("step-finish", { outputTokens: 2 })
  emit("step-start")
  emit("step-finish", {})
  emit("finish", { inputTokens: 40, outputTokens: 14 })
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", text: "ok" } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  const events = [(await first).value]
  for await (const event of iterator) events.push(event)
  assert.deepEqual(events.filter(e => e.type === "usage").map(e => e.usage), [
    { inputTokens: 35, outputTokens: 0 }, { inputTokens: 40, outputTokens: 12 }, { outputTokens: 2 },
  ])
})

async function replayUsage(events) {
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket })
  const iterator = client.stream({ jamId: "usage" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances.at(-1)
  ws.open()
  for (const [type, usage] of events) {
    ws.message(delta("usage", type === "turn-start" || type === "run-start"
      ? { type } : { type: "llm-event", event: { type, usage } }))
  }
  ws.message(delta("usage", { type: "run-end", status: "done" }))
  const output = [(await first).value]
  for await (const event of iterator) output.push(event)
  return output.filter(e => e.type === "usage").map(e => e.usage)
}

for (const [scenario, step, missing] of [
  ["仅输入", { inputTokens: 270 }, { outputTokens: 23, reasoningTokens: 7 }],
  ["缺推理", { inputTokens: 270, outputTokens: 23 }, { reasoningTokens: 7 }],
  ["缺输入", { outputTokens: 23 }, { inputTokens: 270, reasoningTokens: 7 }],
  ["只给推理", { reasoningTokens: 7 }, { inputTokens: 270, outputTokens: 23 }],
  ["明确零", { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 }, null],
]) {
  test("实时用量补缺：" + scenario + "，合计只补漏项", async () => {
    const usage = await replayUsage([
      ["step-finish", step],
      ["finish", { prompt_tokens: "270", completion_tokens: 23, reasoning_tokens: 7 }],
    ])
    assert.deepEqual(usage, missing ? [step, missing] : [step])
  })
}

test("实时用量补缺：多步仅补缺失步骤的差额，不重复累加，不用合计覆盖输入和缓存读快照", async () => {
  const a = { inputTokens: 120, outputTokens: 12, reasoningTokens: 3, cacheReadTokens: 55 }
  const b = { inputTokens: 270, cacheReadTokens: 0, cacheWriteTokens: 4 }
  assert.deepEqual(await replayUsage([
    ["step-finish", a], ["step-start"], ["step-finish", b],
    ["finish", { inputTokens: 390, outputTokens: 23, reasoningTokens: 7, cacheReadTokens: 55, cacheWriteTokens: 10 }],
  ]), [a, b, { outputTokens: 11, reasoningTokens: 4, cacheWriteTokens: 6 }])
})

test("实时用量补缺：空步骤、仅明细的合计和合法零，已知累计值不倒扣", async () => {
  const step = { inputTokens: 25, outputTokens: 8, reasoningTokens: 6 }
  assert.deepEqual(await replayUsage([
    ["step-finish", step], ["step-finish", {}],
    ["finish", { inputTokens: 50, outputTokens: 9, reasoningTokens: 4, cacheReadInputTokens: 0 }],
    ["step-finish", { inputTokens: 10, outputTokens: 2 }],
    ["finish", { cache_creation_input_tokens: "0", reasoning_tokens: 0 }],
  ]), [step, { outputTokens: 1, cacheReadTokens: 0 }, { inputTokens: 10, outputTokens: 2 },
    { cacheWriteTokens: 0, reasoningTokens: 0 }])
})

test("实时用量补缺：无缺失的各步骤优先，合计冲突和非法字段不改写已报读数", async () => {
  const a = { inputTokens: 100, outputTokens: 10, cacheWriteTokens: 1, reasoningTokens: 2 }
  const b = { inputTokens: 150, outputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
  assert.deepEqual(await replayUsage([
    ["step-finish", a], ["step-finish", b],
    ["finish", { inputTokens: 250, outputTokens: 30, cacheWriteTokens: 10, reasoningTokens: 6, cachedTokens: false }],
  ]), [a, b])
})

for (const reset of ["start", "turn-start", "run-start", "finish"]) {
  test("实时用量补缺：" + reset + " 后不能把上一生成的字段带入新合计", async () => {
    const before = { inputTokens: 90, outputTokens: 9, cacheReadTokens: 4, reasoningTokens: 2 }
    const after = { inputTokens: 140, outputTokens: 12, cacheReadTokens: 10, reasoningTokens: 0 }
    assert.deepEqual(await replayUsage([
      ["step-finish", before], [reset], ["step-finish", { outputTokens: 12 }], ["finish", after],
    ]), [before, { outputTokens: 12 }, { inputTokens: 140, cacheReadTokens: 10, reasoningTokens: 0 }])
  })
}

test("RealtimeClient：step-finish usage 保留 cacheWriteTokens 与 reasoningTokens", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
  const first = iterator.next()
  const ws = FakeWebSocket.instances[0]
  ws.open()
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "step-finish", usage: {
    inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 15, reasoningTokens: 12,
  } } }))
  ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "OK" } }))
  ws.message(delta("jam_1", { type: "run-end", status: "done" }))
  const events = []
  events.push((await first).value)
  for (;;) {
    const step = await iterator.next()
    if (step.done) break
    events.push(step.value)
  }
  const usage = events.find((event) => event.type === "usage")?.usage
  assert.ok(usage)
  assert.equal(usage.inputTokens, 120)
  assert.equal(usage.outputTokens, 30)
  assert.equal(usage.cacheReadTokens, 40)
  assert.equal(usage.cacheWriteTokens, 15)
  assert.equal(usage.reasoningTokens, 12)
})

test("RealtimeClient：连续失败按指数退避封顶，成功收到 pong/subscribed 后清零", async () => {
  FakeWebSocket.instances = []
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 })
  const originalNow = Date.now
  let now = 1_700_000_000_000
  Date.now = () => now
  try {
    client.noteUnavailable()
    assert.equal(client.unavailableUntil, now + 8000)
    client.noteUnavailable()
    assert.equal(client.unavailableUntil, now + 16000)
    client.noteUnavailable()
    assert.equal(client.unavailableUntil, now + 32000)
    for (let i = 0; i < 20; i += 1) client.noteUnavailable()
    assert.equal(client.unavailableUntil, now + 300000, "退避上限 5 分钟")
    assert.equal(client.isAvailable(), false)

    // 成功订阅后清零：下一次失败重新从 8s 起算。
    now = client.unavailableUntil + 1
    const iterator = client.stream({ token: "jwt", jamId: "jam_1" })
    const first = iterator.next()
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message(JSON.stringify({ type: "subscribed", scopes: ["jam:jam_1"] }))
    assert.equal(client.consecutiveFailures, 0)
    assert.equal(client.isAvailable(), true)
    ws.message(delta("jam_1", { type: "llm-event", event: { type: "text-delta", id: "t1", text: "ok" } }))
    ws.message(delta("jam_1", { type: "run-end", status: "done" }))
    assert.deepEqual(await first, { value: { type: "delta", text: "ok" }, done: false })
    assert.deepEqual(await iterator.next(), { value: { type: "done" }, done: false })
    client.noteUnavailable()
    assert.equal(client.unavailableUntil, now + 8000, "成功后重新从 8s 起算")
  } finally {
    Date.now = originalNow
  }
})
