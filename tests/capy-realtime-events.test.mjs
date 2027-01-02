// 离线直测实时协议，流状态回归使用假 WebSocket 和模拟时钟。
import test from "node:test"
import assert from "node:assert/strict"

import { RealtimeClient } from "../src/capy/adapters/capy/realtime-client.mjs"
import {
  createMessageDelivery,
  decodeMessage,
  finalMessageText,
  generationUsage,
  jwtExpMs,
  mapProviderError,
  messageCallId,
  messageUserInput,
  messageUserResult,
  parseRealtimeFrame,
  partialStringField,
  partialStringFields,
  usageFromRecord,
} from "../src/capy/adapters/capy/realtime-events.mjs"

test("message_user 附件候选只能结算一次，失败回声不阻止新的纯文字答复", () => {
  const output = []
  const delivery = createMessageDelivery(value => output.push(value))
  const call = { type: "tool-call", name: "message_user", id: "one",
    input: { state: "final", text: "旧稿", files: ["file"] } }
  const success = { type: "tool-result", name: call.name, id: call.id, result: { ok: true } }
  delivery.input(call)
  assert.equal(delivery.status(call.id), "pending")
  assert.equal(delivery.hasText, false)
  delivery.result({ ...success, type: "tool-error" })
  delivery.result(success)
  assert.equal(delivery.status(call.id), "discarded")
  delivery.input({ ...call, input: { state: "final", text: "旧稿" } })
  assert.deepEqual(output, [])
  delivery.input({ ...call, id: "two", input: { state: "final", text: "新稿" } })
  assert.equal(delivery.final, true)
  assert.deepEqual(output, ["新稿"])
})

test("message_user 取消、重复确认与迟到失败不会重复提交或复活候选", () => {
  for (const cancel of [true, false]) {
    const output = []
    const delivery = createMessageDelivery(value => output.push(value))
    const call = { type: "tool-call", id: "attachment", name: "message_user",
      input: { state: "final", text: "答复", files: ["file"] } }
    const result = { ...call, type: "tool-result", result: { success: true } }
    delivery.input(call)
    if (cancel) delivery.close()
    delivery.result(result)
    delivery.result(result)
    delivery.result({ ...result, type: "tool-error" })
    delivery.input(call)
    delivery.finish(false)
    delivery.close()
    assert.equal(delivery.awaiting, false)
    assert.equal(delivery.status(call.id), cancel ? "discarded" : "confirmed")
    assert.deepEqual(output, cancel ? [] : ["答复"])
  }
})

function unsignedJwt(payload) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url")
  return [encode({ alg: "none", typ: "JWT" }), encode(payload), ""].join(".")
}

test("jwtExpMs：按秒换算，兼容数字字符串、小数和只有前两段的输入", () => {
  assert.equal(jwtExpMs(unsignedJwt({ exp: 1_800_000_000 })), 1_800_000_000_000)
  assert.equal(jwtExpMs(unsignedJwt({ exp: "12.5" }).slice(0, -1)), 12500)
})

test("jwtExpMs：缺段、非法载荷、缺 exp、非正或非有限值返回 0", () => {
  for (const value of [undefined, null, "", "single", "x..", "x.%%%.", "x.ew."])
    assert.equal(jwtExpMs(value), 0)
  for (const payload of [null, {}, { exp: 0 }, { exp: -1 }, { exp: "later" }, { exp: "Infinity" }])
    assert.equal(jwtExpMs(unsignedJwt(payload)), 0)
})

test("mapProviderError：空值和非对象返回默认 502 错误", () => {
  for (const input of [null, undefined, false, 1, "bad", Symbol("invalid")]) {
    const error = mapProviderError(input)
    assert.equal(error.name, "CapyError")
    assert.deepEqual([error.kind, error.status, error.message, error.retryable, error.detail],
      ["upstream_error", 502, "Capy 实时流返回错误", false, ""])
  }
})

test("mapProviderError：状态无法转为数值时沿用代码匹配和默认错误", () => {
  const fallback = mapProviderError({ status: { toString: null } })
  assert.deepEqual([fallback.kind, fallback.status], ["upstream_error", 502])
  const rate = mapProviderError({ status: Symbol("invalid"), code: "rate_limit" })
  assert.deepEqual([rate.kind, rate.status, rate.retryable], ["rate_limited", 429, true])
})

test("mapProviderError：有效状态优先于代码，保留上游映射的文案和默认重试行为", () => {
  for (const [status, kind, mappedStatus, retryable] of [
    [400, "invalid_request", 400, false],
    ["401", "session_expired", 401, false],
    [402, "insufficient_quota", 402, false],
    [403, "upstream_error", 403, false],
    [404, "upstream_error", 502, false],
    [409, "concurrency_conflict", undefined, false],
    [429, "rate_limited", 429, true],
    [500, "upstream_unavailable", 503, true],
    [599, "upstream_unavailable", 503, true],
  ]) {
    const error = mapProviderError({ status, code: "rate_limit", message: "  problem  ", retryable: false })
    assert.equal(error.name, "CapyError")
    assert.deepEqual([error.kind, error.status, error.retryable], [kind, mappedStatus, retryable], String(status))
    assert.equal(error.message, status === "401" ? "Capy 登录已失效，请重新登录" : "problem")
    assert.equal(error.detail, status === "401" ? "problem" : "rate_limit")
  }
})

test("mapProviderError：状态缺失或越界时按代码忽略大小写、按顺序匹配", () => {
  for (const [code, kind, expectedStatus] of [
    ["RATE_auth", "rate_limited", 429],
    ["Auth_forbidden", "session_expired", 401],
    ["UNAUTHORIZED", "session_expired", 401],
    ["forbidden_quota", "upstream_error", 403],
    ["quota_model", "insufficient_quota", 402],
    ["No_CREDIT", "insufficient_quota", 402],
    ["Bad_Model", "model_not_found", 404],
    ["other", "upstream_error", 502],
  ]) {
    for (const status of [undefined, 399, 600, "invalid", Infinity]) {
      const error = mapProviderError({ code, status })
      assert.deepEqual([error.kind, error.status], [kind, expectedStatus], code + " / " + status)
    }
  }
})

test("mapProviderError：兜底文案、非字符串字段和严格布尔 retryable", () => {
  for (const message of ["  ", null, 7]) {
    const error = mapProviderError({ message, code: 401, retryable: "true" })
    assert.deepEqual([error.kind, error.status, error.detail, error.message, error.retryable],
      ["upstream_error", 502, "", "Capy 实时流返回错误", false])
  }
  const error = mapProviderError({ status: 401, message: " expired ", retryable: true })
  assert.deepEqual([error.kind, error.status, error.detail, error.message, error.retryable],
    ["session_expired", 401, "expired", "Capy 登录已失效，请重新登录", true])
  assert.equal(mapProviderError({ code: "other", retryable: true }).retryable, true)
})

test("mapProviderError：ad-required 分类不依赖广告文案，优先于状态、代码和 retryable", () => {
  for (const event of [
    { classification: "ad-required" },
    { classification: "  Ad-ReQuIrEd\t", message: "Action needed", status: 429, code: "rate_limit", retryable: true },
  ]) {
    const error = mapProviderError(event)
    assert.deepEqual([error.kind, error.status, error.detail, error.retryable],
      ["ads_not_loaded", 403, "ads_not_loaded", false])
  }
  for (const classification of [undefined, "ad-required-later", "context-overflow", ["ad-required"]])
    assert.equal(mapProviderError({ classification, code: "ad-required" }).kind, "upstream_error")
})

test("mapProviderError：仅在顶层分类为空时读取嵌套分类，错误码和非对象不触发广告", () => {
  const nested = { classification: " Ad-Required " }
  assert.equal(mapProviderError({ classification: "  ", error: nested }).kind, "ads_not_loaded")
  assert.equal(mapProviderError({ classification: "context-overflow", error: nested }).kind, "upstream_error")
  for (const error of [null, "ad-required", [nested], { code: "ad-required" }, { classification: ["ad-required"] }])
    assert.equal(mapProviderError({ error }).kind, "upstream_error")
})

test("mapProviderError：广告提示优先于状态、代码和 retryable，单独的代码不触发拦截", () => {
  for (const message of ["Ads pay for this free model.", "The client has not loaded them for your recent messages."]) {
    const error = mapProviderError({ message, code: "rate_limit", status: 429, retryable: true })
    assert.deepEqual([error.kind, error.status, error.detail, error.retryable],
      ["ads_not_loaded", 403, "ads_not_loaded", false])
    assert.equal(error.message, "Capy 广告模型被上游拦截（广告未加载）：请用官方 Capy 网页或桌面端打开这条线程并看到广告卡片后再试，或改用非广告模型（如 particle/particle-1）。")
  }
  assert.equal(mapProviderError({ code: "ads_not_loaded" }).kind, "upstream_error")
})

test("decodeMessage：字符串、ArrayBuffer、字节数组和非零偏移的视图保留 UTF-8 文本", () => {
  const text = "  你好🚀\n"
  const bytes = new TextEncoder().encode(text)
  const padded = new Uint8Array(bytes.length + 4).fill(88)
  padded.set(bytes, 2)
  for (const data of [text, bytes.buffer, bytes, padded.subarray(2, -2),
    new DataView(padded.buffer, 2, bytes.length), Buffer.from(padded.buffer, 2, bytes.length)])
    assert.equal(decodeMessage(data), text)
})

test("decodeMessage：空值、空缓冲区及不支持的数据返回空串", () => {
  for (const data of [null, undefined, "", new ArrayBuffer(0), new Uint8Array(), 1, {}, []])
    assert.equal(decodeMessage(data), "")
})

test("parseRealtimeFrame：解析文本和二进制对象帧，畸形或非对象 JSON 不分发", () => {
  const frame = { type: "delta", jamId: "one", delta: { type: "llm-event", event: { text: "帧" } } }
  const raw = JSON.stringify(frame)
  assert.deepEqual(parseRealtimeFrame(raw), frame)
  assert.deepEqual(parseRealtimeFrame(new TextEncoder().encode(raw)), frame)
  for (const value of [null, frame, "", "{", "null", "true", "3", '"text"', "[]"])
    assert.equal(parseRealtimeFrame(value), null)
})

test("messageUserInput：对象原样返回，只接受能解出对象的字符串", () => {
  const input = { state: "final", text: "内容" }
  assert.equal(messageUserInput(input), input)
  assert.deepEqual(messageUserInput("  " + JSON.stringify(input) + "\n"), input)
  for (const value of [undefined, null, false, 123, [], "", " \t", "{", "[]", "null", '"ok"', "1", "false"])
    assert.equal(messageUserInput(value), null)
})

const delivery = { type: "tool-result", id: "call-one", name: "message_user" }

test("官方 ToolResult 按联合类型确认成功，空 output 不改变结果", () => {
  for (const result of [
    { type: "text", value: "Message delivered." },
    { type: "json", value: { messageId: "one" } },
    { type: "content", value: [{ type: "text", text: "Message delivered." }] },
    { type: "content", value: [] },
  ]) {
    for (const output of [undefined, { structured: null, content: [] }, { structured: {}, content: [] }]) {
      assert.deepEqual(messageUserResult({ ...delivery, result, output }),
        { id: delivery.id, success: true })
    }
  }
})

test("官方 error 结果与 ToolResult、output 内的显式失败均覆盖成功", () => {
  const success = { type: "text", value: "Message delivered." }
  for (const fields of [
    { result: { type: "error", value: "blocked" }, output: { structured: { ok: true }, content: [] } },
    { result: { type: "json", value: { ok: false } } },
    { result: { type: "text", value: '{"success":false}' } },
    { result: { type: "content", value: [success, { type: "error", value: "blocked" }] } },
    { isError: true },
    { output: { structured: { error: { message: "blocked" } }, content: [] } },
    { output: { structured: { result: { delivered: false } }, content: [success] } },
    { output: { structured: { success: true }, content: [{ isError: true }] } },
    { output: { structured: null, content: [{ type: "json", value: { error: "blocked" } }] } },
  ]) {
    assert.deepEqual(messageUserResult({ ...delivery, result: success, ...fields }),
      { id: delivery.id, success: false })
  }
})

test("缺值、类型不匹配、未知类型、裸文本和空 output 不能确认附件", () => {
  for (const result of [
    undefined, "", "Message delivered.", { type: "text" }, { type: "text", value: true },
    { type: "json" }, { type: "content", value: "ok" }, { type: "future", value: "ok" },
  ]) {
    const output = { structured: {}, content: [] }
    assert.deepEqual(messageUserResult({ ...delivery, result, output }), { id: delivery.id, success: undefined })
  }
})

test("message_user 结果只关联同一调用，兼容工具名称和编号别名", () => {
  for (const envelope of [
    { ...delivery, result: { success: true }, providerExecuted: true },
    { ...delivery, result: "ok" },
    { ...delivery, result: true },
    { ...delivery, output: { type: "json", value: { status: "delivered" } } },
    { ...delivery, result: '{"isError":false}' },
    { type: "tool-result", toolCallId: delivery.id, toolName: delivery.name, result: { ok: true } },
    { ...delivery, callId: delivery.id, result: { state: "sent" } },
  ]) {
    assert.equal(messageCallId(envelope), delivery.id)
    assert.deepEqual(messageUserResult(envelope), { id: delivery.id, success: true })
  }
})

test("message_user 的 tool-error 和各层显式失败都优先于成功信号", () => {
  for (const fields of [
    { type: "tool-error", message: "blocked" }, { type: "tool-error", error: {} },
    { result: false }, { result: "failed" }, { isError: true }, { result: { isError: true } },
    { result: { ok: false } }, { result: { success: false } }, { result: { status: "failed" } },
    { result: { error: { message: "no" } } }, { result: '{"state":"refused"}' },
    { output: { type: "error-text", value: "no" } },
    { output: { type: "json", value: { delivered: false } } },
  ]) assert.deepEqual(messageUserResult({ ...delivery, result: "ok", ...fields }), { id: delivery.id, success: false })
})

test("message_user 畸形、异名、编号缺失或冲突的结果不能确认，未知结果保持待定", () => {
  for (const event of [
    null, [], "invalid", {}, { ...delivery, type: "tool-call" }, { ...delivery, name: "other" },
    { ...delivery, toolName: "other" }, { ...delivery, callId: "other" }, { ...delivery, id: undefined },
    { ...delivery, id: " " }, { ...delivery, id: {} }, { ...delivery, id: 2 },
  ]) assert.equal(messageUserResult(event), null)
  for (const result of [null, undefined, [], {}, "arbitrary", "{}", { status: "pending" }, { ok: "false" }]) {
    assert.deepEqual(messageUserResult({ ...delivery, result, providerExecuted: true }),
      { id: delivery.id, success: undefined })
  }
})

test("finalMessageText：仅接收 final 字符串，完整输入和流式输入都保留空白", () => {
  const raw = '{"text":"  答案  ","state":"final"}'
  assert.equal(finalMessageText(messageUserInput(raw)), "  答案  ")
  assert.equal(finalMessageText(partialStringFields(raw.slice(0, -1))), "  答案  ")
  for (const input of [null, {}, { state: "working", text: "内容" }, { state: "final", text: 1 }, { state: "final", text: "" }])
    assert.equal(finalMessageText(input), "")
})

test("partialStringFields：解码转义符、Unicode 键名、斜杠和代理对", () => {
  const text = '"引号"\\路径/\b\f\n\r\t'
  assert.deepEqual(partialStringFields(JSON.stringify({ text })), { text })
  const raw = ' \n { "\\u0073tate" : "f\\u0069nal", "text":"\\u4F60\\u597d\\/\\uD83D\\uDE80"'
  assert.deepEqual(partialStringFields(raw), { state: "final", text: "你好/🚀" })
  assert.equal(partialStringField(raw, "text"), "你好/🚀")
  assert.equal(partialStringField(raw, "missing"), undefined)
})

test("partialStringFields：只取顶层字符串，跳过含引号、括号和逗号的嵌套对象及数组", () => {
  const input = {
    meta: { state: "final", items: ['"},]{', { text: "隐藏" }] },
    list: [{ state: "final" }, [1, 2]],
    n: 0, flag: true, other: null, state: "working", text: '内含 "state":"final"',
  }
  assert.deepEqual(partialStringFields(JSON.stringify(input)), { state: input.state, text: input.text })
  assert.deepEqual(partialStringFields('{"state":"working","state":"final","text":""}'), { state: "final", text: "" })
})

test("partialStringFields：逐字符截断，只有闭合的字符串才能交付", () => {
  const prefix = '{"state":"final","text":'
  const quoted = '"带\\"引号和\\u6587字"'
  for (let i = 0; i < quoted.length; i++) {
    const raw = prefix + quoted.slice(0, i)
    assert.deepEqual(partialStringFields(raw), { state: "final" })
    assert.equal(partialStringField(raw, "text"), undefined)
  }
  assert.equal(partialStringField(prefix + quoted, "text"), '带"引号和文字')
})

test("partialStringFields：错误转义、残缺键值和嵌套截断保留之前的完整字段", () => {
  for (const raw of [null, undefined, "", "[]", "not-json", "{", '{"bad" 1}'])
    assert.deepEqual(partialStringFields(raw), {})
  for (const tail of ['"tex', '"text"', '"text":"\\q"', '"text":"\\u00xx"', '"obj":[{"text":"残', '"obj":{"n":1'])
    assert.deepEqual(partialStringFields('{"state":"final",' + tail), { state: "final" })
})

const aliases = {
  inputTokens: ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"],
  outputTokens: ["outputTokens", "output_tokens", "completionTokens", "completion_tokens"],
  cacheReadTokens: ["cacheReadTokens", "cacheReadInputTokens", "cache_read_tokens", "cachedTokens"],
  cacheWriteTokens: ["cacheWriteTokens", "cacheWriteInputTokens", "cache_creation_input_tokens",
    "cacheCreationInputTokens", "cache_write_tokens", "cacheWrite"],
  reasoningTokens: ["reasoningTokens", "reasoning_tokens"],
}

for (const [key, names] of Object.entries(aliases)) {
  test("usageFromRecord：" + key + " 全部别名按顺序取第一个合法值，显式零优先", () => {
    for (const [i, name] of names.entries()) {
      assert.deepEqual(usageFromRecord({ [name]: " 17 " }), { [key]: 17 }, name)
      const record = Object.fromEntries(names.map((alias, j) => [alias, j < i ? null : j === i ? "0" : 42]))
      assert.deepEqual(usageFromRecord(record), { [key]: 0 }, name)
    }
  })
}

test("usageFromRecord：过滤非法记录和计数，不为缺失项填零", () => {
  for (const raw of [undefined, null, 0, "{}", {}, { other: 1 }, Object.assign([], { inputTokens: 4 })])
    assert.equal(usageFromRecord(raw), null)
  for (const value of [undefined, null, "", " ", false, true, NaN, Infinity, -1, 1.2, "1.2", "1e2", "0xff", [], {}])
    assert.equal(usageFromRecord({ inputTokens: value }), null)
  assert.deepEqual(usageFromRecord({ inputTokens: false, prompt_tokens: "23", outputTokens: 0, cachedTokens: null }),
    { inputTokens: 23, outputTokens: 0 })
})

test("generationUsage：没有步骤或全部空报时照给合计，保留零和未报的快照", () => {
  const generation = generationUsage()
  assert.equal(generation.supplement(null), null)
  assert.equal(generation.supplement({}), null)
  const total = { inputTokens: 0, outputTokens: 7, cacheReadTokens: 0, reasoningTokens: 0 }
  assert.deepEqual(generation.supplement(total), total)
  assert.equal(generation.step(null), null)
  assert.deepEqual(generation.supplement(total), total)
})

test("generationUsage：步骤立即原样返回，多步按各字段累计，只补缺报的正差额", () => {
  const generation = generationUsage()
  const steps = [
    { inputTokens: 20, outputTokens: 5, reasoningTokens: 1, cacheReadTokens: 4 },
    { inputTokens: 35, outputTokens: 7, cacheWriteTokens: 3 },
    { cacheReadTokens: 0, reasoningTokens: 2, cacheWriteTokens: 6 },
  ]
  for (const step of steps)
    assert.equal(generation.step(step), step)
  const total = { inputTokens: 55, cacheReadTokens: 4, outputTokens: 20, reasoningTokens: 5, cacheWriteTokens: 10 }
  assert.deepEqual(generation.supplement(total), { outputTokens: 8, reasoningTokens: 2, cacheWriteTokens: 1 })
})

test("generationUsage：空步骤算缺报，相等或偏小的合计不倒扣，零快照不覆盖", () => {
  const generation = generationUsage()
  generation.step({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 8, reasoningTokens: 3, cacheWriteTokens: 2 })
  generation.step(null)
  assert.deepEqual(generation.supplement({
    inputTokens: 80, cacheReadTokens: 50, outputTokens: 9, reasoningTokens: 1, cacheWriteTokens: 2,
  }), { outputTokens: 1 })
})

test("generationUsage：各步均有读数时忽略冲突合计，不同生成之间独立", () => {
  const first = generationUsage()
  const second = generationUsage()
  first.step({ outputTokens: 7, cacheWriteTokens: 1, reasoningTokens: 2 })
  first.step({ outputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })
  const total = { outputTokens: 12, cacheWriteTokens: 3, reasoningTokens: 9 }
  assert.equal(first.supplement(total), null)
  assert.deepEqual(second.supplement(total), total)
})

function openRealtime(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  let ws
  class FakeWebSocket {
    readyState = 1
    listeners = {}
    constructor() { ws = this }
    addEventListener(type, fn) { this.listeners[type] = fn }
    send() {}
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.listeners.close({ code })
    }
    delta(delta) {
      this.listeners.message({ data: JSON.stringify({ type: "delta", jamId: "test", delta }) })
    }
  }
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 20 })
  const stream = client.stream({ jamId: "test" })
  const first = stream.next()
  ws.listeners.open()
  t.after(() => ws.delta({ type: "run-end", status: "done" }))
  return { ws, first, stream }
}

for (const type of ["provider-error", "error"]) {
  test("RealtimeClient：" + type + " 从嵌套 error.classification 识别广告拦截", async t => {
    const { ws, first, stream } = openRealtime(t)
    const event = { type, error: { classification: " AD-REQUIRED " }, message: "Action needed", status: 429 }
    if (type === "provider-error") ws.delta({ type: "llm-event", event })
    else ws.listeners.message({ data: JSON.stringify(event) })
    const { value } = await first
    assert.equal(value.type, "error")
    assert.equal(value.error.kind, "ads_not_loaded")
    assert.equal((await stream.next()).done, true)
  })
}

for (const [label, event] of [["null", null], ["数组", []], ["缺失", undefined], ["字符串", "bad"]]) {
  for (const earlyClose of [false, true]) {
    const mode = earlyClose ? "提前断连" : "原定时间到期"
    test("RealtimeClient：settled 后收到异常 event（" + label + "），" + mode + "仍正常完成", async t => {
      const { ws, first, stream } = openRealtime(t)
      ws.delta({ type: "turn-end", outcome: "settled" })
      t.mock.timers.tick(7)
      ws.delta({ type: "llm-event", event })
      t.mock.timers.tick(12)
      assert.equal(ws.readyState, 1)
      if (earlyClose) ws.close(1006)
      else t.mock.timers.tick(1)
      assert.equal(ws.readyState, 3)
      assert.deepEqual(await first, { value: { type: "done" }, done: false })
      assert.equal((await stream.next()).done, true)
    })
  }
}

test("RealtimeClient：有效 llm-event 仍取消上一轮的结算计时", async t => {
  const { ws, first, stream } = openRealtime(t)
  ws.delta({ type: "turn-end", outcome: "settled" })
  ws.delta({ type: "llm-event", event: { type: "text-delta", text: "继续" } })
  t.mock.timers.tick(20)
  assert.equal(ws.readyState, 1)
  assert.deepEqual((await first).value, { type: "delta", text: "继续" })
  ws.delta({ type: "run-end", status: "done" })
  assert.deepEqual((await stream.next()).value, { type: "done" })
  assert.equal((await stream.next()).done, true)
})

for (const reset of ["turn-start", "run-start", "start"]) {
  test("RealtimeClient：" + reset + " 清理未完成的 message_user 片段", async t => {
    const { ws, first, stream } = openRealtime(t)
    const id = reset === "turn-start" ? undefined : "reused"
    const fragment = (text, name) => ws.delta({ type: "llm-event", event: { type: "tool-input-delta", id, name, text } })
    fragment('{"state":"final","text":"旧', "message_user")
    ws.delta(reset === "start" ? { type: "llm-event", event: { type: reset } } : { type: reset })
    fragment('{"state":"final","text":"新', "message_user")
    fragment('答案"}')
    ws.delta({ type: "run-end", status: "done" })
    assert.deepEqual((await first).value, { type: "delta", text: "新答案" })
    assert.deepEqual((await stream.next()).value, { type: "done" })
    assert.equal((await stream.next()).done, true)
  })
}
