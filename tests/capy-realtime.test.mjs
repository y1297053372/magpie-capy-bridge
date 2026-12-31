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
