// tests/capy-device.test.mjs —— 无头设备隧道 hello、机器工具与路径约束
//
// 全部离线：WebSocket 用假实现，文件操作只在临时目录。

import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { parseClientTools, ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs"
import { ChatUseCase } from "../src/capy/application/chat.mjs"
import { ConversationRegistry } from "../src/capy/application/conversation.mjs"

import {
  HeadlessDevice,
  HeadlessDeviceRuntime,
  FileSecretStore,
  defaultDeviceName,
  hardwareInfo,
  newInstallId,
  probeHardware,
  resolveWorktreeBase,
} from "../src/capy/adapters/capy/device-tunnel.mjs"
import { isAccountSuspended } from "../src/capy/domain/errors.mjs"
import {
  allowedHandlers,
  machineCapabilityOf,
  refusalFor,
  shouldWarnFull,
} from "../src/capy/adapters/capy/machine-capability.mjs"
import {
  JamRootRegistry,
  confine,
  isInside,
  jamIdOf,
  resolveMachineRoot,
} from "../src/capy/adapters/capy/machine-path.mjs"
import { machineResult } from "../src/capy/adapters/capy/device-tunnel.mjs"
import { NativeToolGuard } from "../src/capy/application/native-tool-guard.mjs"
import { UA } from "../src/capy/adapters/capy/client-version.mjs"
import { dataFrameChunks, encodeDataFrame, TUNNEL_CONNECTION_WINDOW } from "../src/capy/adapters/capy/device-tunnel-frame.mjs"
import { InvocationRegistry } from "../src/capy/application/invocations.mjs"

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

// 走真实的 open / 二进制请求体 / close 和工具桥。握手帧不参与响应断言。
function tunnelReplay(t, options = {}) {
  FakeWebSocket.instances = []
  const hub = new ToolBridgeHub({ waitMs: 600_000, ...options })
  const clientTools = parseClientTools([{
    type: "function",
    function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } },
  }])
  for (const jam of ["slow", "fast"]) hub.register(jam, { clientTools })
  const events = []
  const record = (name, fields) => events.push({ name, ...fields })
  const device = new HeadlessDevice({
    credential: options.owner ?? {}, hardware: {}, WebSocketImpl: FakeWebSocket, toolBridge: hub,
    logger: { event: record, warn: record }, reconnectBaseMs: 100, accountKey: options.accountKey,
  })
  t.after(() => {
    device.close()
    for (const jam of ["slow", "fast"]) hub.unregister(jam)
  })
  async function connect() {
    const ready = device.ensure()
    const ws = FakeWebSocket.instances.at(-1)
    ws.open()
    ws.message(JSON.stringify({ type: "session-config" }))
    ws.sent.length = 0
    await ready
    return ws
  }
  function submit(ws, streamId, jam = "slow", changes = {}) {
    const body = Buffer.from(JSON.stringify({ invocationId: jam, handler: "bash", params: { command: "echo replay" }, ...changes }))
    ws.message(JSON.stringify({
      type: "open", streamId, method: "POST", path: "/v1/invocations",
      headers: { "x-capy-thread": jam, "content-length": String(body.length) },
    }))
    for (const chunk of dataFrameChunks(body)) ws.message(encodeDataFrame(streamId, chunk))
    ws.message(JSON.stringify({ type: "close", streamId }))
  }
  function post(ws, streamId, jam = "slow") {
    submit(ws, streamId, jam)
    const calls = hub.flushHeld(jam)
    assert.equal(calls.length, 1)
    assert.equal(hub.pendingFor(jam).length, 1)
    return (content) => {
      assert.equal(hub.settle(jam, calls[0].id, { content, isError: false }), true)
      assert.equal(hub.hasPending(jam), false)
    }
  }
  return { device, hub, connect, post, submit, events }
}

test("工具历史失配：恢复首轮拦截设备直执行、命令与代理调用，不影响其他线程", async t => {
  const { hub, device, connect, submit, post } = tunnelReplay(t)
  const ws = await connect()
  hub.register("slow", { clientTools: [], toolChoice: "none", recoveryTextOnly: true })
  for (const [i, [handler, params]] of [
    ["file_read", { path: "example" }],
    ["write", { path: "example", content: "ignored" }],
    ["bash", { command: "echo ignored" }],
    ["mcp_call", { name: "capy_bridge_call", arguments: { name: "bash" } }],
  ].entries()) {
    submit(ws, i + 1, "slow", { invocationId: "blocked-" + i, handler, params })
    const envelope = takeEnvelope(ws, i + 1)
    assert.equal(envelope.status, "failed")
    assert.match(JSON.stringify(envelope), /恢复首轮/u)
  }
  submit(ws, 8, "slow", { invocationId: "init-wt", handler: "worktree_ensure", params: {} })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(takeEnvelope(ws, 8).status, "succeeded")
  assert.equal(hub.hasPending("slow"), false)
  hub.unregister("slow")
  device.nativeToolGuard = { isRecoveryJam: id => id === "slow" }
  submit(ws, 9, "slow", { invocationId: "late", handler: "file_read", params: { path: "example" } })
  assert.match(JSON.stringify(takeEnvelope(ws, 9)), /恢复首轮/u)
  post(ws, 10, "fast")("ok")
})

for (const active of [true, false]) {
  test("恢复首轮：允许三种初始化握手，拒绝模型、文件、命令、MCP 执行与参数查询 " + (active ? "活动上下文" : "迟到请求"), async t => {
    const { hub, device, connect, submit } = tunnelReplay(t)
    const base = tempDir()
    t.after(() => rmSync(base, { recursive: true, force: true }))
    device.worktreeBase = device.defaultRoot = base
    if (active) hub.register("slow", { recoveryTextOnly: true, clientTools: [], toolChoice: "none" })
    else {
      hub.unregister("slow")
      device.nativeToolGuard = { isRecoveryJam: jam => jam === "slow" }
    }
    hub.register("fast", { clientTools: [{ name: "unrelated" }] })
    const ws = await connect()
    let id = 0
    async function invoke(handler, params = {}) {
      submit(ws, ++id, "slow", { invocationId: "recovery-" + id, handler, params })
      await new Promise(resolve => setImmediate(resolve))
      return takeEnvelope(ws, id)
    }
    for (const handler of ["worktree_ensure", "worktree_list"]) {
      assert.equal((await invoke(handler, { root: "empty" })).status, "succeeded")
    }
    // mcp_sync 由隧道提前处理。直接走工具桥时，恢复上下文仍拒绝分派它。
    if (active) assert.ok(hub.dispatch("slow", { handler: "mcp_sync" }).refusal)
    const discovery = await invoke("mcp_sync", { servers: [{ serverKey: "local" }] })
    assert.equal(discovery.status, "succeeded")
    const [server] = discovery.result.servers
    assert.equal(server.serverKey, "local")
    assert.deepEqual(server.tools.map(tool => tool.name), ["capy_bridge_call"])
    const proxy = { name: "capy_bridge_call", arguments: { name: "unrelated" } }
    for (const [handler, params] of [
      ["execute"], ["model_call"], ["bash"], ["shell"], ["read"], ["file_read"], ["write"], ["apply_patch"],
      ["mcp_list_tools"], ["mcp_get_schema"], ["mcp_call", { name: "unrelated" }], ["mcp_call", proxy],
      ["mcp_call", { ...proxy, arguments: { ...proxy.arguments, describe: true } }],
    ]) {
      const result = await invoke(handler, params)
      assert.equal(result.status, "failed", handler)
      assert.match(result.error.message, /恢复首轮只允许文字答复/u)
    }
    assert.equal(hub.hasPending("slow"), false)
    assert.equal(hub.hasPending("fast"), false)
  })
}

function query(ws, streamId, jam = "slow") {
  ws.message(JSON.stringify({ type: "open", streamId, method: "GET", path: `/v1/invocations/${jam}` }))
  ws.message(JSON.stringify({ type: "close", streamId }))
}

function responseFrames(ws) {
  return ws.sent.map((data) => Buffer.isBuffer(data)
    ? { type: "data", streamId: data.readUInt32BE(0), body: data.subarray(4) }
    : JSON.parse(data))
}

function takeResult(ws, streamId) {
  return takeEnvelope(ws, streamId).result
}

function takeEnvelope(ws, streamId) {
  const frames = responseFrames(ws)
  ws.sent.length = 0
  assert.deepEqual(frames.map((frame) => frame.streamId), frames.map(() => streamId))
  assert.equal(frames[0].type, "response")
  assert.equal(frames[0].status, 200)
  assert.equal(frames.at(-1).type, "close")
  const chunks = frames.slice(1, -1)
  assert.ok(chunks.length && chunks.every((frame) => frame.type === "data" && frame.body.length > 0 && frame.body.length <= 65536))
  const body = Buffer.concat(chunks.map((frame) => frame.body))
  assert.equal(Number(frames[0].headers["content-length"]), body.length)
  return JSON.parse(body.toString("utf8"))
}

for (const size of [65535, 65536, 65537, 196608, 262144]) {
  test("隧道按 UTF-8 字节分帧并无损重组，正文长度 " + size, async t => {
    const { device, connect } = tunnelReplay(t)
    const ws = await connect()
    const room = size - Buffer.byteLength(JSON.stringify({ value: "" }))
    const payload = { value: "x".repeat(room % 4) + "𠮷".repeat(Math.floor(room / 4)) }
    const raw = Buffer.from(JSON.stringify(payload))
    assert.equal(raw.length, size)
    assert.equal(device.respond(42, 200, payload), true)
    const chunks = responseFrames(ws).slice(1, -1).map(frame => frame.body)
    const lengths = Array.from({ length: Math.ceil(size / 65536) }, (_, i) => Math.min(65536, size - 65536 * i))
    assert.deepEqual(chunks.map(chunk => chunk.length), lengths)
    assert.ok(Buffer.concat(chunks).equals(raw))
    assert.deepEqual(takeEnvelope(ws, 42), payload)
  })
}

function credit(ws, streamId, bytes) {
  ws.message(JSON.stringify({ type: "credit", streamId, bytes }))
}

function resetStream(ws, streamId) {
  ws.message(JSON.stringify({ type: "reset", streamId, reason: "cancel" }))
}

// JSON 字符串的两端各占一个字节。
function sizedPayload(bytes) {
  return "x".repeat(bytes - 2)
}

test("262145 B 响应只等最后 1 B 的单流 credit，连接补窗和非法授权不能代替", async t => {
  const { device, connect } = tunnelReplay(t)
  const ws = await connect()
  const payload = sizedPayload(262145)
  const pending = device.respond(1, 200, payload)
  assert.ok(pending instanceof Promise)
  assert.deepEqual(responseFrames(ws).map(f => f.body?.length ?? f.type), ["response", 65536, 65536, 65536, 65536])
  for (const n of [0, -1, 0.5, 262145, "1"]) credit(ws, 1, n)
  credit(ws, 2, 1)
  credit(ws, 0, 262145)
  assert.equal(device.window.credit, 2097152 - 262144)
  credit(ws, 0, 262144)
  assert.equal(device.window.credit, 2097152)
  assert.equal(ws.sent.length, 5)
  credit(ws, 1, 1)
  assert.equal(await pending, true)
  assert.deepEqual(responseFrames(ws).slice(-2).map(f => f.body?.length ?? f.type), [1, "close"])
  assert.equal(takeEnvelope(ws, 1), payload)
  credit(ws, 1, 1)
  assert.equal(device.responses.size, 0)
  assert.equal(ws.sent.length, 0)
})

test("8 流恰好耗尽 2 MiB，连接 credit 按字节恢复后续流，不能累加超过任一窗口", async t => {
  const { device, connect } = tunnelReplay(t)
  const ws = await connect()
  const payload = sizedPayload(262144)
  for (let id = 1; id <= 8; id++) {
    assert.equal(device.respond(id, 200, payload), true)
    assert.equal(takeEnvelope(ws, id), payload)
  }
  assert.equal(device.window.credit, 0)
  const first = device.respond(9, 200, "123")
  const second = device.respond(10, 200, "ab")
  assert.deepEqual(responseFrames(ws).map(f => f.type), ["response", "response"])
  credit(ws, 9, 1)
  credit(ws, 0, 2097153)
  assert.equal(ws.sent.length, 2)
  credit(ws, 0, 3)
  const flow = device.responses.get(9).flow
  assert.equal(flow.credit, 262141)
  credit(ws, 9, 4)
  assert.equal(flow.credit, 262141)
  credit(ws, 9, 3)
  assert.equal(flow.credit, 262144)
  assert.equal(ws.sent.length, 3)
  credit(ws, 0, 4)
  assert.equal(await first, true)
  assert.equal(device.window.credit, 0)
  assert.equal(device.responses.has(10), true)
  credit(ws, 0, 2)
  assert.equal(await second, true)
  assert.deepEqual(responseFrames(ws).map(f => [f.streamId, f.body?.toString() ?? f.type]), [
    [9, "response"], [10, "response"], [9, '"12'], [9, '3"'], [9, "close"],
    [10, '"a'], [10, 'b"'], [10, "close"],
  ])
  assert.equal(device.window.credit, 0)
  credit(ws, 0, 2097152)
  credit(ws, 0, 1)
  assert.equal(device.window.credit, 2097152)
})

for (const stop of ["reset", "断线", "主动关闭", "超时"]) {
  test("等待 credit 时" + stop + "只结算一次，迟到补窗不再写入", async t => {
    const tick = replayClock(t)
    const { device, connect, events } = tunnelReplay(t)
    const ws = await connect()
    const pending = device.respond(5, 200, sizedPayload(262145))
    const target = device.responses.get(5)
    assert.ok(pending instanceof Promise)
    ws.sent.length = 0
    if (stop === "reset") {
      resetStream(ws, 5)
      resetStream(ws, 5)
      assert.equal(device.window.credit, 2097152 - 262144)
      credit(ws, 0, 262144)
    } else if (stop === "断线") {
      ws.close(1006)
      const next = await connect()
      assert.equal(device.respond(5, 200, "fresh"), true)
      assert.equal(takeEnvelope(next, 5), "fresh")
    } else if (stop === "主动关闭") {
      device.close()
    } else {
      tick(29999)
      assert.equal(ws.sent.length, 0)
      tick(1)
    }
    assert.equal(await pending, false)
    assert.equal(target.flow.body, null)
    assert.equal(device.responses.size, 0)
    assert.equal(device.finishResponse(target, 200, "late"), false)
    credit(ws, 5, 1)
    tick(60000)
    await new Promise(setImmediate)
    assert.deepEqual(responseFrames(ws), stop === "超时" ? [{ type: "reset", streamId: 5, reason: "credit timeout" }] : [])
    assert.equal(events.filter(e => e.streamId === 5).length, 1)
  })
}

test("发送回调内同步 reset 立即截断本流，已写字节不退还两次", async t => {
  const { device, connect } = tunnelReplay(t)
  const ws = await connect()
  const send = ws.send.bind(ws)
  ws.send = frame => {
    send(frame)
    if (Buffer.isBuffer(frame)) resetStream(ws, 1)
  }
  assert.equal(device.respond(1, 200, sizedPayload(262145)), false)
  assert.deepEqual(responseFrames(ws).map(f => f.type), ["response", "data"])
  assert.equal(device.window.credit, 2097152 - 65536)
  assert.equal(device.responses.size, 0)
})

test("reset 解绑 POST 和 GET，迟到工具结果只能由新的查询取回，调用不重放", async t => {
  const { device, hub, connect, post, submit } = tunnelReplay(t)
  const ws = await connect()
  const settle = post(ws, 12)
  query(ws, 14)
  const entry = hub.pendingFor("slow")[0]
  const late = entry.respond
  resetStream(ws, 12)
  resetStream(ws, 14)
  assert.equal(entry.respond, undefined)
  assert.equal(entry.waiters.length, 0)
  assert.equal(device.responses.size, 0)
  late({ status: "failed" })
  settle("once")
  assert.equal(device.respond(12, 200, "late"), false)
  submit(ws, 12)
  assert.equal(ws.sent.length, 0)
  query(ws, 16)
  assert.equal(takeResult(ws, 16).stdout, "once")
  submit(ws, 18)
  assert.equal(takeResult(ws, 18).stdout, "once")
  assert.equal(hub.flushHeld("slow").length, 0)
})

test("队列中断流 44 秒的调用在交付前单独取消，同 jam 活跃调用仍结算且重发不重做", async t => {
  let now = 1_000
  const { hub, connect, submit, events } = tunnelReplay(t, { now: () => now })
  const ws = await connect()
  submit(ws, 1)
  submit(ws, 2, "slow", { invocationId: "still-live" })
  const [gone, live] = hub.pendingFor("slow")
  const calls = hub.flushHeld("slow")
  resetStream(ws, 1)
  assert.ok(events.some(e => e.name === "device_response_dropped" && e.streamId === 1))
  assert.equal(gone.lastDroppedAt, now)
  now += 44_000
  assert.deepEqual(hub.callsForDelivery("slow", calls), [live.call])
  const terminal = hub.invocations.terminalOf("slow", gone.callId)
  assert.equal(terminal.settlementReason, "upstream_abandoned")
  assert.equal(terminal.invocationState, "cancelled")
  assert.equal(terminal.offered, false)
  assert.equal(terminal.accepted, false)
  assert.equal(hub.invocations.isAbandoned(gone), false)
  assert.equal(hub.findByCallId(gone.callId), null)
  assert.equal(hub.settle("slow", gone.callId, { content: "late" }), false)
  assert.equal(hub.settle("slow", live.callId, { content: "ok" }), true)
  assert.equal(takeResult(ws, 2).stdout, "ok")
  submit(ws, 3)
  assert.match(takeResult(ws, 3).message, /未交付给客户端/u)
  assert.deepEqual(hub.callsForDelivery("slow", calls), [])
  assert.equal(hub.invocations.pending.size, 0)
})

test("reset 宽限期内、重新挂载 GET 和已交付后的调用都保留，最后一个监听者解绑才重新计时", async t => {
  let now = 100
  const { hub, connect, submit } = tunnelReplay(t, { now: () => now })
  const ws = await connect()
  submit(ws, 1)
  const [entry] = hub.pendingFor("slow")
  const calls = hub.flushHeld("slow")
  resetStream(ws, 1)
  now += 9_999
  assert.deepEqual(hub.callsForDelivery("slow", calls), calls)
  assert.equal(hub.invocations.isAbandoned(entry, { resetGraceMs: 9_999 }), true)
  query(ws, 2)
  assert.equal(entry.lastDroppedAt, 0)
  assert.equal(entry.lastActivityAt, now)
  submit(ws, 3)
  resetStream(ws, 2)
  assert.equal(entry.lastDroppedAt, 0)
  now += 45_000
  assert.deepEqual(hub.callsForDelivery("slow", calls), calls)
  entry.offered = true
  resetStream(ws, 3)
  assert.equal(entry.lastDroppedAt, now)
  now += 90_000
  assert.equal(hub.invocations.isAbandoned(entry), false)
  assert.deepEqual(hub.callsForDelivery("slow", calls), calls)
  hub.settle("slow", entry.callId, { content: "once" })
  query(ws, 4)
  assert.equal(takeResult(ws, 4).stdout, "once")
})

test("对端大请求跨两个单流窗口，半窗前不回 credit，达到阈值后两级各归还一次", async t => {
  const { device, connect } = tunnelReplay(t)
  const ws = await connect()
  const body = Buffer.from(JSON.stringify(sizedPayload(524289)))
  ws.message(JSON.stringify({ type: "open", streamId: 8, path: "/v1/git/capture", headers: { "content-length": body.length } }))
  let offset = 0
  function send(bytes) {
    ws.message(encodeDataFrame(8, body.subarray(offset, offset + bytes)))
    offset += bytes
  }
  for (let i = 0; i < 4; i++) {
    send(65536)
    send(65535)
    assert.equal(ws.sent.length, 0)
    send(1)
    assert.deepEqual(responseFrames(ws), [
      { type: "credit", streamId: 0, bytes: 131072 },
      { type: "credit", streamId: 8, bytes: 131072 },
    ])
    ws.sent.length = 0
  }
  send(1)
  assert.equal(device.streams.size, 0)
  assert.deepEqual(takeResult(ws, 8), { repos: [] })
  ws.message(JSON.stringify({ type: "close", streamId: 8 }))
  assert.equal(ws.sent.length, 0)
})

test("超长分片不入账，提前 close 时不能执行前半段完整的 JSON 调用", async t => {
  const { device, hub, connect } = tunnelReplay(t)
  const ws = await connect()
  const body = Buffer.from(JSON.stringify({ invocationId: "partial", handler: "bash", params: { command: "echo partial" } }))
  ws.message(JSON.stringify({
    type: "open", streamId: 2, method: "POST", path: "/v1/invocations",
    headers: { "x-capy-thread": "slow", "content-length": String(body.length + 65537) },
  }))
  ws.message(encodeDataFrame(2, body))
  ws.message(encodeDataFrame(2, Buffer.alloc(65537)))
  ws.message('{"type":"close","streamId":2}')
  assert.deepEqual(responseFrames(ws), [
    { type: "reset", streamId: 2, reason: "incomplete request" },
    { type: "credit", streamId: 0, bytes: body.length },
  ])
  assert.equal(device.window.received, 0)
  assert.equal(device.responses.size, 0)
  assert.equal(hub.flushHeld("slow").length, 0)
})

test("接收补窗写入失败时退役失同步的连接，未发完的响应安全结束", async t => {
  const { device, connect } = tunnelReplay(t)
  const ws = await connect()
  const pending = device.respond(3, 200, sizedPayload(262145))
  ws.message('{"type":"open","streamId":4}')
  ws.send = () => { throw new Error("offline") }
  for (let i = 0; i < 2; ++i) ws.message(encodeDataFrame(4, Buffer.alloc(65536)))
  assert.equal(await pending, false)
  assert.equal(ws.readyState, 3)
  assert.equal(device.streams.size, 0)
  assert.equal(device.responses.size, 0)
  assert.deepEqual(device.window, { credit: 2097152, received: 0 })
})

test("大工具结果等待补窗时 reset，忽略迟到 credit，新 GET 无损读取原结果", async t => {
  const { device, connect, hub, post } = tunnelReplay(t)
  const ws = await connect()
  const text = "桥".repeat(100000)
  post(ws, 4)(text)
  assert.equal(device.responses.get(4).flow.offset, 262144)
  resetStream(ws, 4)
  ws.sent.length = 0
  credit(ws, 4, 131072)
  await new Promise(setImmediate)
  assert.equal(ws.sent.length, 0)
  query(ws, 6)
  credit(ws, 6, 131072)
  assert.equal(takeResult(ws, 6).stdout, text)
  assert.equal(device.responses.size, 0)
  assert.equal(hub.flushHeld("slow").length, 0)
})

test("16 条并发半包合并补连接窗，各流独立累计，重复 reset 只归还未确认字节", async t => {
  const { device, connect } = tunnelReplay(t)
  const ws = await connect()
  const send = (id, length) => ws.message(encodeDataFrame(id, Buffer.alloc(length)))
  for (let id = 1; id <= 16; id++) {
    ws.message(JSON.stringify({ type: "open", streamId: id }))
    send(id, id === 16 ? 65535 : 65536)
  }
  assert.equal(ws.sent.length, 0)
  send(16, 1)
  resetStream(ws, 16)
  send(1, 65536)
  send(2, 19)
  send(3, 7)
  resetStream(ws, 2)
  resetStream(ws, 2)
  send(2, 50)
  // 流 2 的迟到分片和流 3 的未确认字节一起等连接半窗，不单独发 credit。
  assert.equal(device.window.received, 7 + 50)
  assert.equal(device.streams.has(2), false)
  assert.deepEqual(responseFrames(ws), [
    { type: "credit", streamId: 0, bytes: 1048576 },
    { type: "credit", streamId: 0, bytes: 65536 },
    { type: "credit", streamId: 1, bytes: 131072 },
    { type: "credit", streamId: 0, bytes: 19 },
  ])
})

test("reset 后迟到的分片累计至半窗只补连接 credit，活跃流不会重复归还", async t => {
  const { device, connect } = tunnelReplay(t)
  const ws = await connect()
  const half = TUNNEL_CONNECTION_WINDOW / 2
  ws.message('{"type":"open","streamId":1}')
  ws.message(encodeDataFrame(1, Buffer.alloc(7)))
  for (const [i, chunk] of dataFrameChunks(Buffer.alloc(half - 7 - 1)).entries()) {
    const id = i + 2
    ws.message(JSON.stringify({ type: "open", streamId: id }))
    resetStream(ws, id)
    ws.message(encodeDataFrame(id, chunk))
  }
  ws.message(encodeDataFrame(999, Buffer.alloc(1))) // 未知流不计入窗口。
  ws.message(encodeDataFrame(2, Buffer.alloc(0)))
  assert.equal(device.window.received, half - 1)
  assert.equal(ws.sent.length, 0)
  ws.message(encodeDataFrame(2, Buffer.alloc(1)))
  assert.equal(device.window.received, 0)
  assert.equal(device.streams.size, 1)
  assert.equal(device.streams.get(1).received, 7)
  resetStream(ws, 1)
  assert.equal(device.window.received, 0)
  assert.deepEqual(responseFrames(ws), [{ type: "credit", streamId: 0, bytes: half }])
})

test("reset 后空帧不补窗，小分片跨过连接半窗后活跃流只归还新增的连接额度", async t => {
  const { device, connect } = tunnelReplay(t)
  const ws = await connect()
  const send = (id, bytes) => ws.message(encodeDataFrame(id, Buffer.alloc(bytes)))
  const half = TUNNEL_CONNECTION_WINDOW / 2
  for (let id = 1; id <= 16; id++) {
    ws.message(JSON.stringify({ type: "open", streamId: id }))
    if (id < 16) send(id, 65536)
  }
  resetStream(ws, 16)
  send(16, 0)
  send(16, 3)
  for (let i = 0; i < 15; i++) send(16, 4096)
  assert.equal(device.window.received, half - 4096 + 3)
  assert.equal(ws.sent.length, 0)
  send(16, 4096)
  send(16, 0)
  assert.equal(ws.readyState, 1)
  assert.equal(device.window.received, 0)
  assert.deepEqual(responseFrames(ws), [{ type: "credit", streamId: 0, bytes: half + 3 }])

  // 流 1 的前 65536 字节已随连接批次归还，流 16 的新尾包应留给下一批。
  send(16, 7)
  send(1, 65536)
  assert.equal(device.window.received, 7)
  assert.deepEqual(responseFrames(ws).slice(1), [
    { type: "credit", streamId: 0, bytes: 65536 },
    { type: "credit", streamId: 1, bytes: 131072 },
  ])
})

test("冷启动 mcp_sync 只投影额外工具和一个固定代理，代理可调用随后解锁的工具", async (t) => {
  const { hub, connect, submit } = tunnelReplay(t)
  const ws = await connect()
  const tools = parseClientTools([{ name: "read" }, { name: "todo_write" }, { name: "mcp__demo__list" }, { name: "capy_bridge_call" }])
  hub.register("slow", { clientTools: tools })
  const params = { servers: [{ serverKey: "dsh", launchDigest: "demo" }] }
  submit(ws, 20, "slow", { invocationId: "sync", handler: "mcp_sync", params })
  const synced = takeResult(ws, 20)
  assert.equal(synced.kind, "synced")
  const listed = synced.servers[0].tools
  assert.deepEqual(listed.map((tool) => tool.name), ["todo_write", "mcp__demo__list", "capy_bridge_call"])
  assert.deepEqual(listed.at(-1).inputSchema.required, ["name"])
  assert.deepEqual([...hub.contextOf("slow").reportedToolNames], listed.map((tool) => tool.name))
  assert.equal(hub.contextOf("fast").reportedToolNames, null)
  hub.register("slow", { clientTools: [...tools, { name: "new_plan" }] })
  submit(ws, 21, "slow", {
    invocationId: "call", handler: "mcp_call", params: { name: "capy_bridge_call", arguments: { name: "new_plan" } },
  })
  const calls = hub.flushHeld("slow")
  assert.deepEqual(calls.map((call) => call.name), ["new_plan"])
  assert.equal(hub.settle("slow", calls[0].id, { content: "ok" }), true)
  assert.match(takeResult(ws, 21).content[0].text, /^ok\n\n\[客户端工具已更新\].*new_plan/)
})

test("内置网页工具：mcp_sync 列出同名工具与代理，切换声明后旧清单不能授权", async t => {
  const { hub, connect, submit } = tunnelReplay(t)
  const ws = await connect()
  const tools = parseClientTools([{ name: "web_fetch" }, { name: "web_search" }])
  hub.register("slow", { clientTools: tools })
  submit(ws, 1, "slow", { invocationId: "discovery", handler: "mcp_sync", params: { servers: [{ serverKey: "demo" }] } })
  const listed = takeResult(ws, 1).servers[0].tools
  assert.deepEqual(listed.map(tool => tool.name), ["web_fetch", "web_search", "capy_bridge_call"])
  assert.equal(hub.callSerial, 0)
  const direct = { name: "web_fetch", arguments: { url: "synthetic" } }
  const proxy = { name: "capy_bridge_call", arguments: direct }
  for (const [id, params] of [[2, direct], [3, proxy]]) {
    submit(ws, id, "slow", { invocationId: "web-" + id, handler: "mcp_call", params })
    const offered = hub.flushHeld("slow")
    assert.deepEqual(offered.map(call => call.name), ["web_fetch"])
    assert.equal(hub.settle("slow", offered[0].id, { content: "ok" }), true)
    assert.equal(takeResult(ws, id).content[0].text, "ok")
  }
  hub.register("slow", { clientTools: tools.slice(1) })
  for (const [id, params] of [[4, direct], [5, proxy]]) {
    submit(ws, id, "slow", { invocationId: "web-" + id, handler: "mcp_call", params })
    assert.equal(hub.flushHeld("slow").length, 0)
    const refusal = takeResult(ws, id)
    assert.equal(refusal.isError, true)
    assert.equal(refusal.kind, "failure")
  }
  assert.equal(hub.callSerial, 2)
})

test("mcp_sync 未请求任何 server 时不把工具标为已报告", async (t) => {
  const { hub, connect, submit } = tunnelReplay(t)
  const ws = await connect()
  hub.register("fast", { clientTools: [{ name: "todo_write" }] })
  submit(ws, 22, "fast", { invocationId: "empty", handler: "mcp_sync", params: { servers: [] } })
  assert.deepEqual(takeResult(ws, 22).servers, [])
  assert.equal(hub.contextOf("fast").reportedToolNames, null)
})

test("mcp_sync 按 jam 隔离工具发现，只有不带 jam 的设置页可读取最近工具表", async (t) => {
  const { hub, connect, submit } = tunnelReplay(t)
  const ws = await connect()
  hub.register("slow", { clientTools: [{ name: "a_only" }] })
  hub.register("fast", { clientTools: [{ name: "b_only" }] })
  const sync = (jam, id) => {
    submit(ws, id, jam, { invocationId: "sync_" + id, handler: "mcp_sync", params: { servers: [{ serverKey: "demo" }] } })
    return takeResult(ws, id).servers[0].tools.map((tool) => tool.name)
  }
  assert.deepEqual(sync("slow", 1), ["a_only", "capy_bridge_call"])
  assert.deepEqual(sync("fast", 2), ["b_only", "capy_bridge_call"])
  assert.deepEqual(sync("", 3), ["b_only", "capy_bridge_call"])
  assert.deepEqual(sync("unknown", 4), ["capy_bridge_call"])
  hub.unregister("slow")
  assert.deepEqual(sync("slow", 5), ["a_only", "capy_bridge_call"])
  hub.register("slow", { clientTools: [] })
  assert.deepEqual(sync("slow", 6), ["capy_bridge_call"])
  hub.unregister("slow")
  assert.deepEqual(sync("slow", 7), ["capy_bridge_call"])
})

test("双 jam 交错 mcp_sync 与批量结算只报告各自的 serverKey 和新工具", async t => {
  const { hub, connect, submit } = tunnelReplay(t)
  const ws = await connect()
  const batches = ["slow", "fast"].map((jam, index) => {
    const serverKey = "srv_" + jam
    const name = "lookup_" + jam
    const clientTools = parseClientTools([{ name }, { name: "read" }, { name: "read_image" }])
    hub.register(jam, { clientTools })
    submit(ws, index + 1, jam, {
      invocationId: "sync-" + jam, handler: "mcp_sync", params: { servers: [{ serverKey }] },
    })
    const [server] = takeResult(ws, index + 1).servers
    assert.equal(server.serverKey, serverKey)
    assert.deepEqual(server.tools.map(tool => tool.name), [name, "capy_bridge_call"])
    const results = []
    function hold(handler, params) {
      const held = hub.hold(jam, { handler, params, respond: envelope => results.push(envelope.result) })
      assert.ok(held.callId)
      return held.callId
    }
    const image = hold("read", { path: "a.png" })
    const ids = Array.from({ length: 24 }, (_, i) => hold("mcp_call",
      i % 2 ? { name, arguments: {} } : { name: "capy_bridge_call", arguments: { name } }))
    assert.equal(hub.flushHeld(jam).length, 25)
    const fresh = "new_" + jam
    const context = hub.register(jam, { clientTools: [...clientTools, { name: fresh }, { name: fresh }] })
    return { jam, serverKey, context, fresh, image, ids, results }
  })
  await Promise.all(batches.map(async ({ jam, serverKey, context, fresh, image, ids, results }, index) => {
    const other = batches[1 - index]
    assert.equal(hub.settle(jam, image, { images: [{ data: Buffer.from([42]).toString("base64") }] }), true)
    assert.equal(results[0].kind, "media")
    assert.equal(context.reportedToolNames.has(fresh), false)
    for (const id of ids) {
      await Promise.resolve()
      assert.equal(hub.settle(other.jam, id, { content: "cross" }), false)
      assert.equal(hub.settle(jam, id, { content: "ok" }), true)
      assert.equal(hub.settle(jam, id, { content: "duplicate" }), false)
    }
    assert.equal(results.length, 25)
    const notes = results.slice(1).map(result => result.content[0].text).filter(text => text.includes("客户端工具已更新"))
    assert.equal(notes.length, 1)
    assert.ok(notes[0].includes("tools." + serverKey + ".capyBridgeCall"))
    assert.equal(notes[0].split(fresh).length, 2)
    assert.ok(!notes[0].includes(other.serverKey) && !notes[0].includes(other.fresh))
    assert.ok(context.reportedToolNames.has(fresh))
    assert.equal(hub.hasPending(jam), false)
  }))
})

test("mcp_sync 按最后报告顺序同步淘汰工具名与 serverKey，仅保留 64 个 jam", async t => {
  const { hub, connect, submit } = tunnelReplay(t)
  const ws = await connect()
  function sync(jam, id, serverKey) {
    submit(ws, id, jam, { invocationId: "sync-" + id, handler: "mcp_sync", params: { servers: [{ serverKey }] } })
    assert.equal(takeResult(ws, id).servers[0].serverKey, serverKey)
  }
  for (let i = 0; i < 96; i++) {
    sync("j" + i, i + 1, "k" + i)
    if (i === 59) sync("j0", 1000, "renewed")
  }
  assert.equal(hub.jamServerKeys.size, 64)
  assert.equal(hub.jamServerKeys.get("j0"), "renewed")
  for (let i = 1; i < 96; i++) assert.equal(hub.jamServerKeys.get("j" + i), i <= 32 ? undefined : "k" + i)
  assert.deepEqual([...hub.jamServerKeys.keys()], [...hub.jamReportedNames.keys()])
})

test("仅设备重连，原桥仍接收会话回填并且只响应新 GET", async t => {
  const events = []
  const { hub, connect, submit } = tunnelReplay(t, { batchMs: 1, logger: { event: (name, data) => events.push({name, ...data}) } })
  const first = await connect()
  const calls = { create: 0, send: 0, interrupt: 0, read: 0, upload: 0, stream: 0 }
  const conversations = new ConversationRegistry()
  const app = {
    async createJam(_session, _org, { jamId }) {
      calls.create++
      t.after(() => hub.unregister(jamId))
      submit(first, 770, jamId)
      return { id: jamId, primaryMachine: { kind: "device" }, ask: null }
    },
    async sendMessage() { calls.send++ },
    async interruptJam() { calls.interrupt++ },
    async getJam() { calls.read++; return { status: "running" } },
  }
  const chat = new ChatUseCase({
    app, conversations, toolBridge: hub, toolsEnabled: true,
    device: { async ensure() { return { id: "same" } } },
    ids: { ulid: () => "ws", uuid: () => "demo" }, clock: { now: Date.now },
    realtime: { async *stream({ onSubscribed, signal }) {
      onSubscribed()
      if (++calls.stream === 1) {
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
        return
      }
      yield { type: "delta", text: "ok" }
      yield { type: "done" }
    } },
  })
  t.mock.method(chat, "sessionJwt", async () => {})
  const ask = { role: "user", content: "demo" }
  const tools = [{ name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } }]
  const turn = (messages, run) => Array.fromAsync(chat.stream({ uid: "test", orgId: "org" },
    { model: "m", messages, tools }, { conversationKey: "reconnect", ...run }))
  const [tool] = await turn([ask])
  assert.equal(tool.calls.length, 1)
  const entry = conversations.get("reconnect")
  first.close(1006)
  const second = await connect()
  query(second, 2, entry.jamId)
  const output = await turn([ask, { role: "assistant", toolCalls: tool.calls },
    { role: "tool", toolCallId: tool.calls[0].id, content: "once" }], {
    uploadFiles: async () => { calls.upload++; return [] },
  })
  assert.deepEqual(output.map(e => e.type), ["delta", "done"])
  assert.equal(first.sent.length, 0)
  assert.equal(takeResult(second, 2).stdout, "once")
  assert.equal(hub.hasPending(entry.jamId), false)
  assert.equal(conversations.get("reconnect"), entry)
  assert.equal(entry.busy, false)
  assert.deepEqual(calls, { create: 1, send: 0, interrupt: 0, read: 0, upload: 0, stream: 2 })
  const trace = events.filter(e => e.name === "bridge_delivery")
  assert.deepEqual(trace.map(e => e.phase), ["queued", "offered", "dropped", "returned", "matched", "settled", "written"])
  assert.equal(new Set(trace.map(e => e.host)).size, 1)
  assert.match(trace[0].host, /^[0-9a-f]{8}$/)
  assert.equal(new Set(trace.filter(e => e.phase !== "returned").map(e => e.call)).size, 1)
  assert.ok(trace[0].call)
  assert.notEqual(trace[1].request, trace[3].request)
  assert.equal(trace[3].request, trace[4].request)
  assert.notEqual(trace[2].connection, trace[6].connection)
  assert.equal(trace[6].confirmed, null)
  assert.doesNotMatch(JSON.stringify(trace), /echo replay|once|jam_ws|call_|demo|bash|invocationId/)
})

test("桥接观测：两实例临时编号独立，写入失败不记录成功", async t => {
  const events = []
  const logger = { event: (name, data) => { if (name === "bridge_delivery") events.push(data) } }
  for (let i = 0; i < 2; i++) {
    const { connect, post } = tunnelReplay(t, { logger })
    const ws = await connect()
    const finish = post(ws, 9)
    ws.send = () => { throw new Error("offline") }
    finish("confidential")
  }
  assert.equal(new Set(events.map(e => e.host)).size, 2)
  assert.equal(events.filter(e => e.phase === "write_failed").length, 2)
  assert.equal(events.some(e => e.phase === "written" || e.confirmed === true), false)
  assert.doesNotMatch(JSON.stringify(events), /confidential|echo replay|slow|bash/)
})

test("断线后结算旧 POST 不向新连接写入任何帧，结果仍能查询", async (t) => {
  const { hub, connect, post, events } = tunnelReplay(t)
  const first = await connect()
  const settle = post(first, 770)
  first.close(1006)
  const second = await connect()
  settle("late")
  assert.deepEqual(responseFrames(second).filter((frame) => frame.type === "response").map((frame) => frame.streamId), [])
  assert.equal(second.sent.length, 0)
  assert.equal(first.sent.length, 0)
  assert.equal(events.filter((event) => event.name === "device_response_dropped" && event.streamId === 770).length, 1)
  query(second, 2)
  assert.equal(takeResult(second, 2).stdout, "late")
  assert.equal(hub.flushHeld("slow").length, 0)
})

test("重连只响应新 GET，同号旧 GET 和 POST 均解绑，重复查询命中缓存", async (t) => {
  const { hub, connect, post } = tunnelReplay(t)
  const first = await connect()
  const settle = post(first, 770)
  query(first, 2)
  const pending = hub.pendingFor("slow")[0]
  assert.equal(pending.waiters.length, 1)
  first.close(1006)
  const second = await connect()
  query(second, 2)
  assert.equal(pending.waiters.length, 1)
  assert.equal(pending.respond, undefined)
  assert.equal(second.sent.length, 0)
  settle("once")
  const result = takeResult(second, 2)
  assert.equal(result.stdout, "once")
  query(second, 3)
  assert.deepEqual(takeResult(second, 3), result)
  assert.equal(first.sent.length, 0)
  assert.equal(hub.flushHeld("slow").length, 0)
})

test("新连接复用同号 POST，旧回调不能写入或结束新流", async (t) => {
  const { hub, connect, post } = tunnelReplay(t)
  const first = await connect()
  const old = post(first, 770)
  const late = hub.pendingFor("slow")[0].respond
  first.close(1006)
  const second = await connect()
  const current = post(second, 770, "fast")
  old("old")
  late({ status: "failed" })
  assert.equal(second.sent.length, 0)
  const repeat = hub.pendingFor("fast")[0].respond
  current("new")
  repeat({ status: "failed" })
  assert.equal(takeResult(second, 770).stdout, "new")
})

test("共用设备的两个 jam 重连后反序回传，慢工具保持挂起且没有重复交付", async (t) => {
  const { hub, connect, post } = tunnelReplay(t)
  const first = await connect()
  const slow = post(first, 770)
  const fast = post(first, 771, "fast")
  first.close(1006)
  const second = await connect()
  query(second, 2)
  query(second, 3, "fast")
  fast("first")
  assert.equal(takeResult(second, 3).stdout, "first")
  assert.equal(hub.pendingFor("slow").length, 1)
  slow("second")
  assert.equal(takeResult(second, 2).stdout, "second")
  for (const jam of ["slow", "fast"]) assert.equal(hub.flushHeld(jam).length, 0)
})

test("连接替换释放全部半包和计时器，旧 close 与迟到数据不影响同号新流", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { device, connect } = tunnelReplay(t)
  const first = await connect()
  const open = (ws, streamId) => ws.message(JSON.stringify({ type: "open", streamId, path: "/v1/invocations" }))
  for (let i = 1; i <= 16; i++) open(first, i)
  first.message(Buffer.from([0, 0, 0, 1, 123]))
  const old = device.streams.get(1)
  assert.equal(old.bytes, 1)
  t.mock.timers.tick(30_000)
  first.readyState = 2 // 旧连接已在关闭中，close 事件可能晚于新连接。
  const second = await connect()
  assert.equal(device.streams.size, 0)
  assert.equal(old.timer, null)
  open(second, 1)
  first.close(1006)
  first.message(Buffer.from([0, 0, 0, 1, 125]))
  t.mock.timers.tick(30_000)
  assert.equal(device.streams.get(1).bytes, 0)
  assert.equal(second.sent.length, 0)
  t.mock.timers.tick(30_000)
  assert.equal(device.streams.size, 0)
  assert.deepEqual(responseFrames(second).map((frame) => frame.type), ["response", "data", "close"])
  assert.equal(JSON.parse(responseFrames(second)[1].body).error.code, "MachineServer.Timeout")
})

test("旧异步处理失败时不回写，新连接同号流仍可响应", async (t) => {
  const { device, connect } = tunnelReplay(t)
  const first = await connect()
  const failure = Promise.withResolvers()
  t.mock.method(device, "handleStream", () => failure.promise, { times: 1 })
  query(first, 7)
  first.close(1006)
  const second = await connect()
  second.message(JSON.stringify({ type: "open", streamId: 7, method: "GET", path: "/v1/invocations/missing" }))
  failure.reject(new Error("delayed failure"))
  await Promise.resolve()
  assert.equal(second.sent.length, 0)
  second.message(JSON.stringify({ type: "close", streamId: 7 }))
  assert.deepEqual(responseFrames(second).map((frame) => frame.type), ["response", "data", "close"])
  assert.equal(responseFrames(second)[0].status, 404)
})

test("发送中断立即停止分帧，后续帧不能转发，完整多字节结果可查询", async (t) => {
  const { connect, post } = tunnelReplay(t)
  const first = await connect()
  const settle = post(first, 8)
  const send = first.send.bind(first)
  let next
  first.send = (frame) => {
    send(frame)
    if (Buffer.isBuffer(frame)) {
      first.close(1006)
      next = connect()
    }
  }
  const large = "回传".repeat(36_000)
  settle(large)
  const second = await next
  assert.deepEqual(responseFrames(first).map((frame) => frame.type), ["response", "data"])
  assert.equal(second.sent.length, 0)
  query(second, 9)
  assert.equal(takeResult(second, 9).stdout, large)
})

test("本地写入失败即停，不补发关闭帧，结果仍可再次查询", async (t) => {
  const { events, connect, post } = tunnelReplay(t)
  const ws = await connect()
  const settle = post(ws, 10)
  const send = ws.send.bind(ws)
  let attempts = 0
  ws.send = (frame) => {
    if (++attempts === 2) throw new Error("send failed")
    send(frame)
  }
  const large = "x".repeat(150_000)
  settle(large)
  assert.equal(attempts, 2)
  assert.deepEqual(responseFrames(ws).map((frame) => frame.type), ["response"])
  assert.equal(events.filter((event) => event.name === "device_response_send_failed" && event.streamId === 10).length, 1)
  ws.sent.length = 0
  query(ws, 11)
  assert.equal(takeResult(ws, 11).stdout, large)
})

function replayClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 })
  t.mock.method(Math, "random", () => 0)
  return (ms) => t.mock.timers.tick(ms)
}

for (const [code, reason, errorCode, retryable] of [
  [4000, "refused", "device_refused", false],
  [4001, "update-required", "device_update_required", false],
  [4002, "displaced", "device_connect_failed", true],
  [4003, "unclassified_4003", "device_connect_failed", false],
  [4401, "rejected", "device_token_rejected", false],
  [4403, "rejected", "device_token_rejected", false],
]) {
  test("握手前后无 reason 关闭 " + code + "，核对错误、日志和重连行为", async t => {
    const tick = replayClock(t)
    const { device, connect, events } = tunnelReplay(t)
    const pending = device.ensure()
    FakeWebSocket.instances.at(-1).close(code)
    await assert.rejects(pending, { code: errorCode, stopReconnect: !retryable })
    if (code === 4000 || code === 4001) {
      await assert.rejects(device.ensure(), { code: errorCode, retryAfterMs: 60000 })
      tick(60000)
    }
    const ws = await connect()
    ws.close(code)
    assert.equal(device.ready, false)
    assert.equal(events.at(-1).reason, reason)
    assert.equal(events.at(-1).willReconnect, retryable)
    tick(100)
    assert.equal(FakeWebSocket.instances.length, retryable ? 3 : 2)
    if (retryable) await connect()
  })
}

for (const code of [4000, 4001]) {
  for (const phase of ["握手中", "配置后同一拍", "等待在线", "已在线"]) {
    test(phase + "收到 " + code + " 按账号退避，保留配对并只在升级时强制探测", async t => {
      const tick = replayClock(t)
      FakeWebSocket.instances = []
      const session = { uid: "user", orgId: "org" }
      const stored = Object.freeze({ orgId: "org", deviceId: "device", name: "host", installId: "install" })
      const calls = []
      const logs = []
      const probes = []
      let first = true
      class ClosingSocket extends FakeWebSocket {
        constructor(...args) {
          super(...args)
          queueMicrotask(() => {
            this.open()
            if (first && phase === "握手中") {
              this.emit("error")
              this.close(code)
              return
            }
            this.message('{"type":"session-config"}')
            if (first && phase === "配置后同一拍") this.close(code, "forbidden token")
          })
        }
      }
      const runtime = new HeadlessDeviceRuntime({
        deviceName: "host", WebSocketImpl: ClosingSocket, hardware: {}, env: {},
        logger: { warn: (message, fields) => logs.push({ message, ...fields }) },
        clock: { sleep: async () => { throw new Error("unexpected retry") } },
        store: {
          async load() { return stored },
          async save() { calls.push("save") },
          async clear() { calls.push("clear") },
          async delete() { calls.push("delete") },
        },
        app: {
          async sessionJwt() { return "stub" },
          async listDevices() {
            if (first && phase === "等待在线") {
              FakeWebSocket.instances.at(-1).close(code)
              return []
            }
            return [{ id: stored.deviceId, connected: true }]
          },
          async accountStatus() { calls.push("probe") },
          async startDeviceCode() { calls.push("pair") },
          versionProbe: { async currentVersion(options) { probes.push(options); throw new Error("offline") } },
        },
      })
      t.after(() => runtime.close())
      const expected = { kind: "upstream_unavailable", code: code === 4001 ? "device_update_required" : "device_refused" }
      if (phase === "已在线") {
        assert.equal((await runtime.ensure(session)).connected, true)
        FakeWebSocket.instances.at(-1).close(code)
      } else {
        await assert.rejects(runtime.ensure(session), { ...expected, retryAfterMs: 60000 })
      }
      first = false
      tick(59999)
      await assert.rejects(runtime.ensure(session), { ...expected, retryAfterMs: 1 })
      assert.equal(FakeWebSocket.instances.length, 1)
      assert.equal(await runtime.storedId(session), stored.deviceId)
      assert.equal(runtime.peek(session).connected, false)
      assert.deepEqual(probes, code === 4001 ? [{ force: true }] : [])
      assert.ok(logs.some(l => l.code === code && l.reason === (code === 4001 ? "update-required" : "refused")
        && l.retryAfterMs === 60000 && !l.willReconnect))
      assert.doesNotMatch(JSON.stringify(logs), /device_token_rejected|forbidden token/)
      tick(1)
      assert.equal((await runtime.ensure(session)).id, stored.deviceId)
      assert.equal(FakeWebSocket.instances.length, 2)
      assert.deepEqual(calls, [])
    })
  }
}

test("本机发出的 4000 握手超时不会触发服务端拒绝退避", async t => {
  const tick = replayClock(t)
  const { device, connect } = tunnelReplay(t)
  const pending = device.ensure(3000)
  tick(3000)
  await assert.rejects(pending, { code: "device_connect_timeout" })
  assert.equal(device.backoff, null)
  await connect()
  assert.equal(device.ready, true)
})

test("握手后未知流 4003 最多退避重连三次，稳定在线后恢复预算", async (t) => {
  const tick = replayClock(t)
  const { device, connect, events } = tunnelReplay(t)
  let ws = await connect()
  const disconnect = () => ws.close(4003, "Response on unknown stream: 770")
  for (const delay of [100, 200, 400]) {
    const count = FakeWebSocket.instances.length
    disconnect()
    assert.equal(events.at(-1).reason, "unknown_stream")
    assert.equal(events.at(-1).willReconnect, true)
    tick(delay - 1)
    assert.equal(FakeWebSocket.instances.length, count)
    tick(1)
    assert.equal(FakeWebSocket.instances.length, count + 1)
    ws = await connect()
  }
  disconnect()
  assert.equal(events.at(-1).willReconnect, false)
  tick(60_000)
  assert.equal(FakeWebSocket.instances.length, 4)
  ws = await connect()
  tick(60_000)
  disconnect()
  tick(100)
  assert.equal(FakeWebSocket.instances.length, 6)
  await connect()
  assert.equal(device.ready, true)
})

test("未知流触发的自动重连若一直握手失败也受同一预算限制", async (t) => {
  const tick = replayClock(t)
  const { connect } = tunnelReplay(t)
  const ws = await connect()
  ws.close(4003, "Response on unknown stream: 770")
  for (const delay of [100, 200, 400]) {
    const count = FakeWebSocket.instances.length
    tick(delay)
    assert.equal(FakeWebSocket.instances.length, count + 1)
    FakeWebSocket.instances.at(-1).close(1006)
    await new Promise(setImmediate)
  }
  tick(60_000)
  assert.equal(FakeWebSocket.instances.length, 4)
})

test("明确拒绝、含糊的 4003 和握手前未知流均不启动自动重连", async (t) => {
  const tick = replayClock(t)
  const { device, connect, events } = tunnelReplay(t)
  for (const [code, reason] of [[4003, "forbidden"], [4003, ""], [4003, "Response on unknown stream: 770 extra"], [4403, "Response on unknown stream: 770"]]) {
    const ws = await connect()
    const count = FakeWebSocket.instances.length
    ws.close(code, reason)
    assert.equal(events.at(-1).willReconnect, false)
    tick(60_000)
    assert.equal(FakeWebSocket.instances.length, count)
  }
  const pending = device.ensure()
  FakeWebSocket.instances.at(-1).close(4003, "Response on unknown stream: 770")
  await assert.rejects(pending, { code: "device_connect_failed" })
  tick(60_000)
  assert.equal(FakeWebSocket.instances.length, 5)
})

test("握手阶段无法分类的 4003 保留一次账号探测，运行时不再重试或误判为配对失效", async (t) => {
  FakeWebSocket.instances = []
  let probes = 0
  let retries = 0
  class ClosingSocket extends FakeWebSocket {
    constructor(...args) {
      super(...args)
      queueMicrotask(() => this.close(4003))
    }
  }
  const runtime = new HeadlessDeviceRuntime({
    WebSocketImpl: ClosingSocket, hardware: {}, env: {},
    clock: { sleep: async () => { retries++ } },
  })
  t.after(() => runtime.close())
  await assert.rejects(runtime.connect({}, undefined, async () => { probes++ }), { code: "device_connect_failed" })
  assert.equal(probes, 1)
  assert.equal(retries, 0)
  assert.equal(FakeWebSocket.instances.length, 1)
})

test("收到配置后同一轮事件中立刻被拒绝，不误报在线或继续自动重连", async (t) => {
  const tick = replayClock(t)
  const { device, connect } = tunnelReplay(t)
  const first = await connect()
  first.close(1006)
  tick(100)
  const second = FakeWebSocket.instances.at(-1)
  second.open()
  second.message(JSON.stringify({ type: "session-config" }))
  second.close(4003, "forbidden")
  await new Promise(setImmediate)
  assert.equal(device.ready, false)
  tick(60_000)
  assert.equal(FakeWebSocket.instances.length, 2)
})

for (const long of [false, true]) {
  test("1006 自动重连：" + (long ? "跨静默宽限" : "短断线") + " 旧响应不写入新流，合法查询取回一次结算", async t => {
    const tick = replayClock(t)
    const { hub, device, connect, post, submit, events } = tunnelReplay(t)
    device.reconnectBaseMs = 2000
    const first = await connect()
    const settle = post(first, 770)
    first.close(1006)
    assert.equal(events.at(-1).reason, "disconnected")
    const delays = long ? [2000, 4000, 8000, 16000, 30000] : [2000]
    for (const [index, delay] of delays.entries()) {
      tick(delay - 1)
      assert.equal(FakeWebSocket.instances.length, index + 1)
      tick(1)
      assert.equal(FakeWebSocket.instances.length, index + 2)
      if (index < delays.length - 1) {
        FakeWebSocket.instances.at(-1).close(1006)
        await new Promise(setImmediate)
      }
    }
    const live = await connect()
    // 仅重连没有挂载旧请求。交付或持锁清理前，新的 GET 仍能接回原调用。
    assert.equal(hub.hasPending("slow"), !long)
    query(live, 2)
    assert.equal(hub.pendingFor("slow").length, 1)
    settle("once")
    const answer = takeResult(live, 2)
    assert.equal(answer.stdout, "once")
    submit(live, 3)
    assert.deepEqual(takeResult(live, 3), answer)
    assert.equal(hub.flushHeld("slow").length, 0)
    assert.equal(first.sent.length, 0)
    assert.equal(hub.callSerial, 1)
  })
}

test("1006 自动重连握手被拒绝后停止，主动关闭也会取消排队重连", async (t) => {
  const tick = replayClock(t)
  const { device, connect } = tunnelReplay(t)
  const first = await connect()
  first.close(1006)
  tick(99)
  assert.equal(FakeWebSocket.instances.length, 1)
  tick(1)
  assert.equal(FakeWebSocket.instances.length, 2)
  FakeWebSocket.instances.at(-1).close(4003, "forbidden")
  await new Promise(setImmediate)
  tick(60_000)
  assert.equal(FakeWebSocket.instances.length, 2)
  const third = await connect()
  third.close(1006)
  device.close()
  tick(60_000)
  assert.equal(FakeWebSocket.instances.length, 3)
})

test("主动关闭只解绑本连接，保留待结算工具，不响应迟到帧或再建连", async (t) => {
  const tick = replayClock(t)
  const { device, hub, connect, post } = tunnelReplay(t)
  const ws = await connect()
  const settle = post(ws, 1)
  query(ws, 2)
  ws.message(JSON.stringify({ type: "open", streamId: 3 }))
  device.close()
  assert.equal(device.streams.size, 0)
  assert.equal(device.responses.size, 0)
  assert.equal(hub.pendingFor("slow")[0].waiters.length, 0)
  settle("finished")
  ws.close(1006)
  tick(60_000)
  await assert.rejects(device.ensure())
  assert.equal(ws.sent.length, 0)
  assert.equal(FakeWebSocket.instances.length, 1)
})

function lookup(ws, streamId, id, jam, cancel = false) {
  ws.message(JSON.stringify({
    type: "open", streamId, method: cancel ? "POST" : "GET",
    path: `/v1/invocations/${id}${cancel ? "/cancel" : ""}`,
    headers: jam ? { "x-capy-thread": jam } : {},
  }))
  ws.message(JSON.stringify({ type: "close", streamId }))
}

function takeStatus(ws, streamId, status) {
  const frames = responseFrames(ws)
  assert.deepEqual(frames.map((frame) => frame.streamId), [streamId, streamId, streamId])
  assert.equal(frames[0].status, status)
  assert.equal(frames.at(-1).type, "close")
  ws.sent.length = 0
  return JSON.parse(frames[1].body)
}

test("重连重发相同 POST 只交付一次，结算前后重发都取回原结果", async (t) => {
  const { hub, connect, post, submit } = tunnelReplay(t)
  const first = await connect()
  const settle = post(first, 770)
  first.close(1006)
  const second = await connect()
  submit(second, 2)
  assert.equal(hub.flushHeld("slow").length, 0)
  assert.equal(hub.pendingFor("slow").length, 1)
  assert.equal(second.sent.length, 0)
  settle("once")
  const original = takeResult(second, 2)
  assert.equal(original.stdout, "once")
  submit(second, 3)
  assert.deepEqual(takeResult(second, 3), original)
  query(second, 4)
  assert.deepEqual(takeResult(second, 4), original)
  assert.equal(hub.flushHeld("slow").length, 0)
  assert.equal(first.sent.length, 0)
})

test("并发重复 POST 和 GET 各回包一次，断线只移除原等待者", async (t) => {
  const { hub, connect, post, submit } = tunnelReplay(t)
  const first = await connect()
  const settle = post(first, 1)
  submit(first, 2)
  query(first, 3)
  const pending = hub.pendingFor("slow")[0]
  assert.equal(pending.waiters.length, 2)
  first.close(1006)
  assert.equal(pending.waiters.length, 0)
  const next = await connect()
  submit(next, 4)
  submit(next, 5)
  query(next, 6)
  settle("done")
  assert.deepEqual(responseFrames(next).map((frame) => frame.streamId), [4, 4, 4, 5, 5, 5, 6, 6, 6])
  assert.equal(hub.flushHeld("slow").length, 0)
})

test("跨宿主交接：原实例仍在线时新 GET 和 POST 不能接管，只有原桥能结算和回包", async t => {
  const base = tempDir()
  const invocationLedgerFile = join(base, "invocation-ledger.json")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const a = tunnelReplay(t, { invocationLedgerFile })
  const old = await a.connect()
  const settle = a.post(old, 1)
  const b = tunnelReplay(t, { invocationLedgerFile })
  const fresh = await b.connect()
  for (const phase of [0, 1]) {
    lookup(fresh, 2, "slow", "slow")
    assert.equal(takeEnvelope(fresh, 2).error.code, "MachineServer.ResultUnavailable")
    b.submit(fresh, 3)
    assert.equal(takeEnvelope(fresh, 3).error.code, "MachineServer.ResultUnavailable")
    assert.equal(b.hub.flushHeld("slow").length, 0)
    if (phase === 0) {
      settle("completed-on-original")
      assert.equal(takeResult(old, 1).stdout, "completed-on-original")
      assert.equal(fresh.sent.length, 0)
    }
  }
  query(old, 4)
  assert.equal(takeResult(old, 4).stdout, "completed-on-original")
  assert.deepEqual([a.hub.callSerial, b.hub.callSerial], [1, 0])
})

test("重启后只凭调用摘要阻止同号重放，迟到结果不写入新连接且新编号仍可执行", async (t) => {
  const base = tempDir()
  const ledgerFile = join(base, "invocation-ledger.json")
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const first = tunnelReplay(t, { invocationLedgerFile: ledgerFile })
  const oldWs = await first.connect()
  const late = first.post(oldWs, 1)
  first.device.close()
  const ledgerText = readFileSync(ledgerFile, "utf8")
  assert.equal(ledgerText.includes("echo replay"), false)
  assert.equal(ledgerText.includes("slow"), false)

  const second = tunnelReplay(t, { invocationLedgerFile: ledgerFile })
  const newWs = await second.connect()
  second.submit(newWs, 2)
  const replay = takeEnvelope(newWs, 2)
  assert.equal(replay.error.code, "MachineServer.ResultUnavailable")
  assert.equal(second.hub.flushHeld("slow").length, 0)

  late("late-result")
  assert.equal(newWs.sent.length, 0)
  query(newWs, 3)
  assert.equal(takeEnvelope(newWs, 3).error.code, "MachineServer.ResultUnavailable")

  second.submit(newWs, 5, "slow", { params: { command: "echo changed" } })
  assert.equal(takeStatus(newWs, 5, 409).error, "invocation identity conflict")

  second.submit(newWs, 4, "slow", { invocationId: "new-call" })
  const calls = second.hub.flushHeld("slow")
  assert.equal(calls.length, 1)
  assert.equal(second.hub.settle("slow", calls[0].id, { content: "new-result" }), true)
  const fresh = takeEnvelope(newWs, 4)
  assert.equal(fresh.result?.stdout ?? fresh.stdout, "new-result")
})

test("旧进程的迟到结算不能改写过期后重新占用的同号防重记录", (t) => {
  const base = tempDir()
  const ledgerFile = join(base, "invocation-ledger.json")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  let now = 0
  const options = { now: () => now, resultTtlMs: 1000, invocationLedgerFile: ledgerFile }
  const oldRegistry = new InvocationRegistry(options)
  const oldClaim = oldRegistry.begin("jam", {
    scope: "scope", invocationId: "same-id", handler: "write", params: { value: "old" }, respond: () => {}
  })
  assert.ok(oldClaim.entry)

  now = 1001
  const newRegistry = new InvocationRegistry(options)
  const newClaim = newRegistry.begin("jam", {
    scope: "scope", invocationId: "same-id", handler: "write", params: { value: "new" }, respond: () => {}
  })
  assert.ok(newClaim.entry)
  oldRegistry.complete(oldClaim.entry, { status: "succeeded", result: { value: "late" } })
  const afterLate = JSON.parse(readFileSync(ledgerFile, "utf8"))
  assert.equal(afterLate.records.length, 1)
  assert.equal(afterLate.records[0].state, "pending")
  assert.equal(newRegistry.complete(newClaim.entry, { status: "succeeded", result: { value: "new" } }), true)
})

test("防重文件不可写时保留当前进程内存记录并只告警一次", (t) => {
  const base = tempDir()
  const blockedFile = join(base, "ledger-directory")
  mkdirSync(blockedFile)
  t.after(() => rmSync(base, { recursive: true, force: true }))
  let warnings = 0
  const registry = new InvocationRegistry({ invocationLedgerFile: blockedFile, onWarn: () => warnings += 1 })
  const first = registry.begin("jam", {
    scope: "scope", invocationId: "same-id", handler: "write", params: { value: "one" }, respond: () => {}
  })
  assert.ok(first.entry)
  const duplicate = registry.begin("jam", {
    scope: "scope", invocationId: "same-id", handler: "write", params: { value: "one" }, respond: () => {}
  })
  assert.equal(duplicate.entry, undefined)
  assert.equal(duplicate.held, true)
  assert.equal(warnings, 1)
})

test("另一个进程持有防重锁时安全返回结果未知，不开始新的工具调用", (t) => {
  const base = tempDir()
  const ledgerFile = join(base, "invocation-ledger.json")
  const lockFile = `${ledgerFile}.lock`
  writeFileSync(lockFile, "")
  t.after(() => rmSync(base, { recursive: true, force: true }))
  let response
  const registry = new InvocationRegistry({ invocationLedgerFile: ledgerFile })
  const claim = registry.begin("jam", {
    scope: "scope", invocationId: "same-id", handler: "write", params: { value: "one" },
    respond: (envelope) => { response = envelope }
  })
  assert.equal(claim.held, true)
  assert.equal(claim.cached, true)
  assert.equal(response.error.code, "MachineServer.ResultUnavailable")
  assert.equal(registry.pending.size, 0)
})

test("超过 30 秒的遗留防重锁可以回收并建立调用记录", (t) => {
  const base = tempDir()
  const ledgerFile = join(base, "invocation-ledger.json")
  const lockFile = `${ledgerFile}.lock`
  writeFileSync(lockFile, "")
  utimesSync(lockFile, new Date(0), new Date(0))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const registry = new InvocationRegistry({ invocationLedgerFile: ledgerFile })
  const claim = registry.begin("jam", {
    scope: "scope", invocationId: "same-id", handler: "write", params: { value: "one" }, respond: () => {}
  })
  assert.ok(claim.entry)
  assert.equal(registry.pending.size, 1)
})

test("在途和缓存的同号异参或异 handler 均冲突，不覆盖原结果", async (t) => {
  const { hub, connect, post, submit } = tunnelReplay(t)
  const ws = await connect()
  const settle = post(ws, 1)
  submit(ws, 2, "slow", { params: { command: "echo different" } })
  takeStatus(ws, 2, 409)
  settle("original")
  assert.equal(takeResult(ws, 1).stdout, "original")
  submit(ws, 3, "slow", { handler: "read", params: { path: "unused" } })
  takeStatus(ws, 3, 409)
  query(ws, 4)
  assert.equal(takeResult(ws, 4).stdout, "original")
  assert.equal(hub.flushHeld("slow").length, 0)
})

test("不同 jam 可有同号调用，未指定 jam 的歧义查询和取消均拒绝", async (t) => {
  const { hub, connect, submit } = tunnelReplay(t)
  const ws = await connect()
  submit(ws, 1)
  submit(ws, 2, "fast", { invocationId: "slow" })
  const [slow] = hub.flushHeld("slow")
  const [fast] = hub.flushHeld("fast")
  assert.notEqual(slow.id, fast.id)
  lookup(ws, 3, "slow")
  takeStatus(ws, 3, 409)
  lookup(ws, 4, "slow", "", true)
  takeStatus(ws, 4, 409)
  lookup(ws, 5, "slow", "other")
  takeStatus(ws, 5, 404)
  assert.equal(hub.settle("slow", slow.id, { content: "left" }), true)
  assert.equal(takeResult(ws, 1).stdout, "left")
  lookup(ws, 6, "slow")
  takeStatus(ws, 6, 409)
  assert.equal(hub.settle("fast", fast.id, { content: "right" }), true)
  assert.equal(takeResult(ws, 2).stdout, "right")
  for (const [jam, value] of [["slow", "left"], ["fast", "right"]]) {
    lookup(ws, 7, "slow", jam)
    assert.equal(takeResult(ws, 7).stdout, value)
  }
})

test("两个设备实例共享摘要时，无 jam 的同号查询和取消不会误选本地挂起调用", async (t) => {
  const base = tempDir()
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const options = { invocationLedgerFile: join(base, "invocation-ledger.json") }
  const left = tunnelReplay(t, options)
  const first = await left.connect()
  const settle = left.post(first, 1)
  const right = tunnelReplay(t, options)
  const second = await right.connect()
  right.submit(second, 2, "fast", { invocationId: "slow" })
  const [fast] = right.hub.flushHeld("fast")
  for (const ws of [first, second]) {
    lookup(ws, 3, "slow")
    takeStatus(ws, 3, 409)
    lookup(ws, 4, "slow", "", true)
    takeStatus(ws, 4, 409)
  }
  assert.equal(left.hub.hasPending("slow"), true)
  assert.equal(right.hub.hasPending("fast"), true)
  settle("left")
  assert.equal(takeResult(first, 1).stdout, "left")
  assert.equal(right.hub.settle("fast", fast.id, { content: "right" }), true)
  assert.equal(takeResult(second, 2).stdout, "right")
  lookup(first, 5, "slow", "slow")
  assert.equal(takeResult(first, 5).stdout, "left")
  lookup(first, 6, "slow", "fast")
  assert.equal(takeEnvelope(first, 6).error.code, "MachineServer.ResultUnavailable")
  lookup(second, 7, "slow")
  takeStatus(second, 7, 409)
})

test("取消尚未交付的调用会清除批次，回传和重复 POST 不再执行", async (t) => {
  const { hub, connect, submit } = tunnelReplay(t)
  const ws = await connect()
  submit(ws, 1)
  const [{ callId }] = hub.pendingFor("slow")
  submit(ws, 2)
  lookup(ws, 3, "slow", "slow", true)
  assert.deepEqual(responseFrames(ws).map((frame) => frame.streamId), [1, 1, 1, 2, 2, 2, 3, 3, 3])
  assert.equal(JSON.parse(responseFrames(ws)[7].body).status, "cancelled")
  ws.sent.length = 0
  assert.equal(hub.flushHeld("slow").length, 0)
  assert.equal(hub.settle("slow", callId, { content: "late" }), false)
  submit(ws, 4)
  assert.equal(takeResult(ws, 4).isError, true)
  assert.equal(hub.hasPending("slow"), false)
})

test("本地直执行的写入和编辑在重发时不重复修改文件", async (t) => {
  const { device, hub, connect, submit } = tunnelReplay(t)
  const base = tempDir()
  const file = join(base, "replay.txt")
  t.after(() => {
    rmSync(file, { force: true })
    rmdirSync(base)
  })
  device.worktreeBase = base
  device.defaultRoot = base
  device.bindWorkspace("local", base)
  const ws = await connect()
  const write = { invocationId: "write", handler: "write", params: { path: file, content: "start" } }
  submit(ws, 1, "local", write)
  submit(ws, 2, "local", write)
  await new Promise(setImmediate)
  assert.deepEqual(responseFrames(ws).map((f) => f.streamId), [1, 1, 1, 2, 2, 2])
  assert.equal(JSON.parse(responseFrames(ws)[1].body).status, "succeeded")
  ws.sent.length = 0
  const edit = { invocationId: "edit", handler: "edit", params: { path: file, oldString: "start", newString: "changed" } }
  submit(ws, 3, "local", edit)
  await new Promise(setImmediate)
  assert.equal(takeResult(ws, 3).replacements, 1)
  assert.equal(readFileSync(file, "utf8"), "changed")
  submit(ws, 4, "local", write)
  assert.equal(takeResult(ws, 4).kind, "write")
  assert.equal(readFileSync(file, "utf8"), "changed")
  writeFileSync(file, "start")
  submit(ws, 5, "local", edit)
  assert.equal(takeResult(ws, 5).replacements, 1)
  assert.equal(readFileSync(file, "utf8"), "start")
  assert.equal(hub.invocations.pending.size, 0)
})

function tempDir() {
  return mkdtempSync(join(tmpdir(), "magpie-capy-test-"))
}

const spoolJam = "jam_demo"
const spoolPath = "~/.capy/tool-outputs/jam_demo:call_one.log"
const spoolText = "第一行\r\n" + "🌊".repeat(22000) + "\r\n最后一行\n"
const spoolSha = text => createHash("sha256").update(text).digest("hex")

async function spoolTunnel(t, options = {}) {
  const base = tempDir()
  const root = join(base, ".capy", "worktrees", spoolJam)
  const project = join(base, "project")
  mkdirSync(project)
  mkdirSync(root, { recursive: true })
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const tunnel = tunnelReplay(t, {
    accountKey: "offline-account", owner: { orgId: "offline-org", deviceId: "offline-device" }, ...options,
  })
  const { device, hub, connect, submit } = tunnel
  device.worktreeBase = base
  device.defaultRoot = root
  device.bindWorkspace(spoolJam, root)
  const clientTools = parseClientTools(["bash", "write", "read", "edit", "apply_patch"].map(name => ({ name })))
  hub.register(spoolJam, { clientTools, clientRoot: project })
  t.after(() => hub.unregister(spoolJam))
  let ws = await connect()
  let stream = 0
  function send(handler, params, invocationId = "operation-" + (stream + 1)) {
    submit(ws, ++stream, spoolJam, { handler, params, invocationId })
    return stream
  }
  async function result(...args) {
    const id = send(...args)
    await new Promise(setImmediate)
    assert.equal(hub.flushHeld(spoolJam).length, 0, "内部输出不应再次交给客户端")
    return takeEnvelope(ws, id)
  }
  function source(content = spoolText, invocationId = "jam_demo:call_one") {
    const id = send("bash", { command: "echo synthetic" }, invocationId)
    const [call] = hub.flushHeld(spoolJam)
    assert.equal(call.name, "bash")
    assert.equal(hub.settle(spoolJam, call.id, { content }), true)
    assert.equal(takeResult(ws, id).stdout, content)
    return call.id
  }
  async function reconnect() {
    ws.close(1006)
    ws = await connect()
  }
  return { ...tunnel, root, project, clientTools, send, result, source, reconnect, socket: () => ws }
}

test("tool-outputs 桥接：已结算长输出不写入项目，重连后按行及原始字节读回", async t => {
  const { source, result, reconnect, project, root, hub, events } = await spoolTunnel(t)
  source()
  const params = { path: spoolPath, content: spoolText }
  const saved = await result("write", params, "save")
  assert.deepEqual(saved, { status: "succeeded", result: {
    kind: "write", path: spoolPath, bytes: Buffer.byteLength(spoolText), sha256: spoolSha(spoolText), isError: false,
  } })
  await reconnect()
  assert.deepEqual(await result("write", params, "save"), saved)
  const expanded = join(root, spoolPath.replace(":", "_")).replaceAll("/", "\\")
  const read = await result("read", { path: expanded, offset: 3, limit: 2 })
  assert.deepEqual(read.result, { kind: "read", path: expanded, offset: 3, totalLines: 4, content: "最后一行\n", isError: false })
  const full = await result("file_read", { path: spoolPath.replaceAll("/", "\\") })
  assert.deepEqual(full.result.content, { text: spoolText })
  assert.equal(full.result.sha, spoolSha(spoolText))
  assert.equal(hub.invocations.pending.size, 0)
  assert.deepEqual(readdirSync(project), [])
  assert.deepEqual(readdirSync(root), [])
  assert.doesNotMatch(JSON.stringify(events), /第一行|call_one|jam_demo|tool-outputs|echo synthetic/)
})

const indexedSpool = "~/.capy/tool-outputs/jam_demo:call_batch:1.log"
const shellFooter = "\nCommand exited with code 0 in 0.0s."
// 合成同样的行数、字节数和重复周期，不使用实际命令或输出。
const repeatedBlock = Array.from({ length: 8 }, (_, i) => ("synthetic row " + i).padEnd(70, ".") + "\r\n").join("") + "\r\n"
const repeatedStdout = "example\r\n\r\n" + repeatedBlock.repeat(86)

test("tool-outputs 带序号的并行转存按完整编号隔离，保留成功状态行并可在重连后读回", async t => {
  const { source, result, reconnect, hub, project, root } = await spoolTunnel(t)
  source("second", "jam_demo:call_batch:2")
  source(repeatedStdout, "jam_demo:call_batch:1")
  const content = repeatedStdout + shellFooter
  assert.equal(Buffer.byteLength(content), 49755)
  const params = { path: indexedSpool, content }
  const saved = await result("write", params, "indexed-save")
  assert.equal(saved.result.bytes, Buffer.byteLength(content))
  assert.equal(saved.result.sha256, spoolSha(content))
  const sibling = indexedSpool.replace(":1.log", ":2.log")
  assert.equal((await result("write", { path: sibling, content: "second" })).result.bytes, 6)
  await reconnect()
  assert.deepEqual(await result("write", params, "indexed-save"), saved)
  assert.equal((await result("file_read", { path: indexedSpool })).result.content.text, content)
  assert.equal((await result("read", { path: indexedSpool, offset: 778 })).result.content, shellFooter.slice(1))
  assert.equal((await result("read", { path: sibling })).result.content, "second")
  assert.equal(hub.invocations.pending.size, 0)
  assert.deepEqual(readdirSync(project), [])
  assert.deepEqual(readdirSync(root), [])
})

test("tool-outputs 命令成功状态行只用于核对，普通编号也按完整写入文本读回", async t => {
  const { source, result, project } = await spoolTunnel(t)
  source()
  const content = spoolText + shellFooter
  const write = await result("write", { path: spoolPath, content })
  assert.equal(write.result.sha256, spoolSha(content))
  assert.equal((await result("file_read", { path: spoolPath })).result.content.text, content)
  assert.deepEqual(readdirSync(project), [])
})

test("tool-outputs 带序号的重复长输出无法核对编号时明确失败，不再次交付或伪造文件", async t => {
  const trace = []
  const { source, result, hub, project } = await spoolTunnel(t, {
    logger: { event(name, fields) { if (name === "tool_output") trace.push(fields) } },
  })
  source(repeatedStdout, "other-origin")
  const params = { path: indexedSpool, content: repeatedStdout + shellFooter }
  const failed = await result("write", params, "repeat-save")
  assert.equal(failed.status, "failed")
  assert.equal(failed.error.code, "MachineServer.FileError")
  assert.match(failed.error.message, /未写入/)
  assert.deepEqual(await result("write", params, "repeat-save"), failed)
  assert.equal(trace.length, 1)
  assert.equal(trace[0].matched, false)
  assert.equal(trace[0].reason, "unverified_repeat")
  assert.doesNotMatch(JSON.stringify([trace, failed]), /jam_demo|call_batch|other-origin|synthetic row|tool-outputs/)
  assert.equal(hub.invocations.outputs.files.size, 0)
  assert.equal(hub.invocations.pending.size, 0)
  assert.deepEqual(readdirSync(project), [])
})

test("tool-outputs 带序号转存不能按主编号、相似尾注、普通写入或任意重复文本认领", async t => {
  const { source, send, hub, socket, project } = await spoolTunnel(t)
  source("same", "jam_demo:call_batch")
  source(repeatedStdout, "other-origin")
  source("first", "jam_demo:call_batch:2")
  const sibling = indexedSpool.replace(":1.log", ":2.log")
  for (const [path, content] of [
    [indexedSpool, "same"], [indexedSpool, "same" + shellFooter],
    [indexedSpool, repeatedStdout], [indexedSpool, "different\n" + repeatedStdout + shellFooter],
    [spoolPath, repeatedStdout + shellFooter], [join(project, indexedSpool), repeatedStdout + shellFooter],
    [indexedSpool.replace(":1.log", ":1:2.log"), repeatedStdout + shellFooter],
    [sibling, "first" + shellFooter + "\n"], [sibling, "first" + shellFooter.replace("0.0s", "1.0s")],
    [sibling, "first" + shellFooter.replace("code 0", "code 1")],
  ]) {
    const id = send("write", { path, content })
    const [write] = hub.flushHeld(spoolJam)
    assert.equal(write?.name, "write")
    hub.fail(spoolJam, write.id, "未执行")
    takeEnvelope(socket(), id)
  }
  assert.equal(hub.invocations.outputs.files.size, 0)
})

test("tool-outputs 异号重复保护只看同设备同线程的成功命令，保留短输出和非重复输出", async t => {
  const { source, send, hub, socket, device } = await spoolTunnel(t)
  const fromOtherDevice = hub.hold(spoolJam, {
    scope: "other-device", invocationId: "foreign", handler: "bash", params: { command: "echo test" },
  })
  hub.flushHeld(spoolJam)
  hub.settle(spoolJam, fromOtherDevice.callId, { content: repeatedStdout })
  const other = new Array(512).fill("line").join("\n")
  const foreign = hub.invocations.begin("jam_other", { scope: device.invocationScope, invocationId: "foreign" }).entry
  foreign.callId = "client"
  hub.invocations.complete(foreign, { status: "succeeded", result: {
    kind: "bash", stdout: other, exitCode: 0, isError: false, durationMs: 0, timedOut: false, stderr: "",
  } })
  const short = new Array(511).fill("row").join("\n")
  const varied = Array.from({ length: 512 }, (_, i) => "line " + i).join("\n")
  source(short, "short")
  source(varied, "varied")
  for (const text of [repeatedStdout, other, short, varied]) {
    const id = send("write", { path: indexedSpool, content: text + shellFooter })
    const [write] = hub.flushHeld(spoolJam)
    assert.equal(write?.name, "write")
    hub.fail(spoolJam, write.id, "未执行")
    takeEnvelope(socket(), id)
  }
})

test("tool-outputs 命令状态行不适用于读取结果，带序号与下划线原名不能串读", async t => {
  const { source, send, result, socket, hub } = await spoolTunnel(t)
  const readId = send("read", { path: "sample.txt" }, "jam_demo:call_batch:1")
  const [read] = hub.flushHeld(spoolJam)
  hub.settle(spoolJam, read.id, { content: repeatedStdout })
  takeEnvelope(socket(), readId)
  const id = send("write", { path: indexedSpool, content: repeatedStdout + shellFooter })
  const [write] = hub.flushHeld(spoolJam)
  assert.equal(write?.name, "write")
  hub.fail(spoolJam, write.id, "未执行")
  takeEnvelope(socket(), id)
  const plain = indexedSpool.replaceAll(":", "_")
  source("separate", "jam_demo:call_batch_1")
  await result("write", { path: plain, content: "separate" })
  await result("write", { path: indexedSpool, content: repeatedStdout })
  assert.equal((await result("file_read", { path: indexedSpool })).result.content.text, repeatedStdout)
  assert.equal((await result("file_read", { path: plain })).result.content.text, "separate")
})

test("tool-outputs 设备直执行：file_write 不建目录，保留摘要、冲突和分页语义", async t => {
  const { hub, result, root, project } = await spoolTunnel(t)
  hub.unregister(spoolJam)
  writeFileSync(join(root, "source.txt"), spoolText)
  assert.equal((await result("file_read", { path: "source.txt" }, "call_one")).result.sha, spoolSha(spoolText))
  const path = spoolPath.replace(":", "_")
  const saved = await result("file_write", { path, content: spoolText })
  assert.deepEqual(saved.result, { kind: "written", sha: spoolSha(spoolText), bytes: Buffer.byteLength(spoolText), isError: false })
  assert.deepEqual(readdirSync(root), ["source.txt"])
  const conflict = await result("file_write", { path, content: "changed", baseSha: "stale" })
  assert.deepEqual(conflict.result, { kind: "conflict", currentSha: saved.result.sha, isError: false })
  const read = await result("read", { path: spoolPath, offset: 2, limit: 1, maxChars: 200 })
  assert.equal(read.result.content, "🌊".repeat(200) + "... (line truncated to 200 chars)")
  assert.equal((await result("file_write", { path, content: "changed", baseSha: saved.result.sha })).result.sha, spoolSha("changed"))
  assert.equal((await result("file_read", { path: spoolPath })).result.content.text, "changed")
  assert.deepEqual(readdirSync(project), [])
  assert.deepEqual(readdirSync(root), ["source.txt"])
})

test("tool-outputs 对照：同名伪装、未核对输出、任意绝对路径、重定向和补丁仍需客户端执行", async t => {
  const { hub, send, source, socket, project, root } = await spoolTunnel(t)
  source()
  for (const [handler, params] of [
    ...["notes.log", spoolPath.replace("jam_demo", "jam_other"), spoolPath.replace("call_one", "call_unknown"),
      "sub/" + spoolPath, "../" + spoolPath, "./" + spoolPath, join(project, spoolPath), join(root + "_copy", spoolPath),
      spoolPath.replace("call_one", "call_one/../call_one"), spoolPath + ".txt",
    ].map(path => ["write", { path, content: spoolText }]),
    ["write", { path: spoolPath, content: "user log" }],
    ["bash", { command: "echo demo > " + spoolPath }],
    ["apply_patch", { patch: "*** Begin Patch\n*** Add File: " + spoolPath + "\n+x\n*** End Patch" }],
  ]) {
    const id = send(handler, params)
    const [call] = hub.flushHeld(spoolJam)
    assert.equal(call?.name, handler)
    const args = JSON.parse(call.arguments)
    if (handler === "bash") assert.equal(args.command, params.command)
    if (handler === "apply_patch") assert.match(args.patch, /Add File: .*tool-outputs/)
    if (params.content === "user log")
      assert.equal(args.path, join(project, process.platform === "win32" ? spoolPath.replace(":", "_") : spoolPath))
    hub.fail(spoolJam, call.id, "未执行")
    assert.equal(takeResult(socket(), id).kind, "failure")
  }
  assert.deepEqual(readdirSync(project), [])
})

test("tool-outputs 已确认文件仅在内存中编辑，条件写入冲突不会覆盖，重复 POST 和 GET 不重做", async t => {
  const { result, source, socket, send, project } = await spoolTunnel(t)
  source()
  const path = spoolPath
  const first = await result("file_write", { path, content: spoolText, baseSha: "stale" })
  assert.deepEqual(first.result, { kind: "conflict", currentSha: null, isError: false })
  const saved = await result("file_write", { path, content: spoolText })
  const edit = { path, oldString: "第一行", newString: "第壹行" }
  const changed = await result("edit", edit, "edit")
  assert.equal(changed.result.replacements, 1)
  assert.deepEqual(await result("edit", edit, "edit"), changed)
  const conflict = await result("file_write", { path, content: "changed", baseSha: saved.result.sha })
  assert.deepEqual(conflict.result, { kind: "conflict", currentSha: spoolSha(spoolText.replace("一", "壹")), isError: false })
  const id = send("edit", { ...edit, newString: "另一行" }, "edit")
  assert.equal(takeStatus(socket(), id, 409).error, "invocation identity conflict")
  lookup(socket(), 50, "edit", spoolJam)
  assert.deepEqual(takeEnvelope(socket(), 50), changed)
  lookup(socket(), 51, "edit", spoolJam, true)
  takeStatus(socket(), 51, 409)
  assert.equal((await result("read", { path, limit: 1 })).result.content, "第壹行")
  assert.deepEqual(readdirSync(project), [])
})

test("tool-outputs 权限：拒绝无声明、工具限制、必填参数缺失及设备禁用，不消耗合法调用", async t => {
  const { result, source, hub, device, clientTools } = await spoolTunnel(t)
  source()
  const params = { path: spoolPath, content: spoolText }
  for (const changes of [
    { clientTools: [] }, { toolChoice: "none" }, { toolChoice: { name: "bash" } },
    { clientTools: [{ name: "write", parameters: { required: ["description"] } }] },
  ]) {
    hub.register(spoolJam, { clientTools, toolChoice: "auto", ...changes })
    assert.equal((await result("write", params)).result.isError, true)
  }
  hub.register(spoolJam, { clientTools })
  assert.equal((await result("write", params)).result.bytes, Buffer.byteLength(spoolText))
  hub.register(spoolJam, { toolChoice: "none" })
  assert.equal((await result("read", { path: spoolPath })).result.isError, true)
  hub.unregister(spoolJam)
  device.capability = "off"
  assert.equal((await result("read", { path: spoolPath })).error.code, "MachineServer.Unavailable")
  device.capability = "files"
  device.nativeToolGuard = { reasonOf: () => "blocked" }
  assert.equal((await result("file_read", { path: spoolPath })).error.code, "MachineServer.Unavailable")
})

test("tool-outputs 取消的调用、在途调用和其他设备或 jam 的结果不授权转存", async t => {
  const { hub, source, send, socket, clientTools, device } = await spoolTunnel(t)
  const params = { path: spoolPath, content: spoolText }
  function ordinary(jam = spoolJam, path = spoolPath, scope = device.invocationScope) {
    const held = hub.hold(jam, { scope, invocationId: "save-" + (++serial), handler: "write", params: { ...params, path } })
    assert.ok(held.callId)
    hub.flushHeld(jam)
    hub.fail(jam, held.callId, "未执行")
  }
  let serial = 0
  const stream = send("bash", { command: "echo synthetic" }, "call_one")
  const [pending] = hub.flushHeld(spoolJam)
  ordinary()
  lookup(socket(), 99, "call_one", spoolJam, true)
  assert.ok(responseFrames(socket()).some(frame => frame.streamId === stream))
  socket().sent.length = 0
  assert.equal(hub.settle(spoolJam, pending.id, { content: spoolText }), false)
  ordinary()
  source(spoolText, "call_two")
  ordinary(spoolJam, spoolPath.replace("one", "two"), "another-device")
  hub.register("jam_other", { clientTools })
  ordinary("jam_other", spoolPath.replace("demo", "other").replace("one", "two"))
  hub.unregister("jam_other")
})

test("tool-outputs 重启只识别已转存摘要，不把工作区旧文件或原工具当作缓存", async t => {
  const base = tempDir()
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const options = { invocationLedgerFile: join(base, "invocation-ledger.json") }
  const first = await spoolTunnel(t, options)
  first.source()
  const params = { path: spoolPath, content: spoolText }
  const saved = await first.result("write", params, "save")
  assert.equal(saved.result.kind, "write")
  first.device.close()
  const second = await spoolTunnel(t, options)
  const dir = join(second.project, "~", ".capy", "tool-outputs")
  mkdirSync(dir, { recursive: true })
  const old = join(dir, "jam_demo_call_one.log")
  writeFileSync(old, "prior")
  assert.equal((await second.result("write", params, "save")).error.code, "MachineServer.ResultUnavailable")
  assert.equal((await second.result("read", { path: spoolPath })).error.code, "MachineServer.FileError")
  assert.deepEqual((await second.result("file_read", { path: spoolPath })).result, { kind: "missing", isError: false })
  assert.equal(readFileSync(old, "utf8"), "prior")
  assert.deepEqual(readdirSync(base), ["invocation-ledger.json"])
  assert.doesNotMatch(readFileSync(options.invocationLedgerFile, "utf8"), /jam_demo|call_one|tool-outputs|第一行|synthetic|prior/)
})

test("tool-outputs 空闲到期、读回续期与失败写入都不改变原调用的防重期限", async t => {
  let now = 0
  const { source, result, hub } = await spoolTunnel(t, { now: () => now, outputIdleMs: 1000, outputMaxBytes: 8 })
  source("文件", "call_one")
  const path = spoolPath
  const saved = await result("write", { path, content: "文件" })
  assert.equal(saved.result.bytes, 6)
  now = 999
  assert.equal((await result("read", { path })).result.content, "文件")
  now = 1500
  const oversized = await result("file_write", { path, baseSha: saved.result.sha256, content: "文件名" })
  assert.equal(oversized.error.code, "MachineServer.FileError")
  assert.equal((await result("file_read", { path })).result.content.text, "文件")
  now = 2500
  const missing = await result("read", { path })
  assert.match(missing.error.message, /not-found.*不要盲目原样重试/)
  assert.equal((await result("file_read", { path })).result.kind, "missing")
  assert.equal(hub.invocations.outputs.bytes, 0)
  assert.equal((await result("bash", { command: "echo synthetic" }, "call_one")).result.stdout, "文件")
})

for (const [limit, options] of [["字节", { outputMaxBytes: 12 }], ["条数", { outputMaxFiles: 2 }]]) {
  test("tool-outputs 达到" + limit + "上限淘汰最久未访问的文件，读取已淘汰项明确缺失", async t => {
    const { source, result, hub, project } = await spoolTunnel(t, options)
    const path = i => spoolPath.replace("one", String(i))
    for (let i = 1; i <= 3; ++i) {
      const content = "🌊0" + i
      source(content, "call_" + i)
      if (i === 3) assert.equal((await result("read", { path: path(1) })).result.content, "🌊01")
      assert.equal((await result("write", { path: path(i), content })).result.bytes, 6)
    }
    assert.equal((await result("file_read", { path: path(2) })).result.kind, "missing")
    assert.equal((await result("read", { path: path(1) })).result.content, "🌊01")
    assert.equal((await result("read", { path: path(3) })).result.content, "🌊03")
    assert.equal(hub.invocations.outputs.bytes, 12)
    assert.deepEqual(readdirSync(project), [])
  })
}

test("tool-outputs 同 jam、同编号的并行设备在同一工具桥反序回填，互不串读", async t => {
  const { hub, device } = await spoolTunnel(t)
  const scopes = [device.invocationScope, "different-device"]
  const pending = scopes.map(scope => hub.hold(spoolJam,
    { scope, invocationId: "call_one", handler: "bash", params: { command: "echo synthetic" } }))
  assert.equal(hub.flushHeld(spoolJam).length, 2)
  function immediate(index, handler, params) {
    let result
    const call = hub.hold(spoolJam, { scope: scopes[index], handler, params, invocationId: handler, respond: env => { result = env.result } })
    assert.equal(call.immediate, true)
    return result
  }
  for (const i of [1, 0]) {
    const content = "result" + i
    assert.equal(hub.settle(spoolJam, pending[i].callId, { content }), true)
    assert.equal(immediate(i, "write", { path: spoolPath, content }).kind, "write")
  }
  for (const i of [0, 1])
    assert.equal(immediate(i, "read", { path: spoolPath }).content, "result" + i)
  assert.equal(hub.flushHeld(spoolJam).length, 0)
})

test("tool-outputs 复用已过期的原调用编号时，新调用不能读到仍活跃的上一代输出", async t => {
  let now = 0
  const { source, result } = await spoolTunnel(t, { now: () => now, resultTtlMs: 1000 })
  source("old", "call_one")
  const path = spoolPath
  await result("write", { path, content: "old" })
  now = 900
  assert.equal((await result("read", { path })).result.content, "old")
  now = 1001
  source("new", "call_one")
  assert.equal((await result("file_read", { path })).result.kind, "missing")
  assert.equal((await result("write", { path, content: "new" })).result.kind, "write")
  assert.equal((await result("file_read", { path })).result.content.text, "new")
})

test("tool-outputs 以桥接 call ID 关联 MCP 文本，诊断不含原始标识、命令、输出或路径", async t => {
  const trace = []
  const { hub, send, socket, result, clientTools } = await spoolTunnel(t, {
    logger: { event(name, fields) { if (name === "tool_output") trace.push(fields) } },
  })
  hub.register(spoolJam, { clientTools: [...clientTools, { name: "lookup" }] })
  const id = send("mcp_call", { name: "lookup", arguments: {} }, "private-invocation")
  const [call] = hub.flushHeld(spoolJam)
  hub.settle(spoolJam, call.id, { content: spoolText })
  takeEnvelope(socket(), id)
  const path = spoolPath.replace("call_one", call.id)
  await result("write", { path, content: spoolText })
  assert.equal((await result("read", { file_path: path, limit: 1 })).result.content, "第一行")
  assert.equal(trace.length, 2)
  assert.equal(trace[0].bytes, Buffer.byteLength(spoolText))
  assert.doesNotMatch(JSON.stringify(trace), /jam_demo|call_|lookup|private-invocation|tool-outputs|第一行|[\\/]/)
})

test("tool-outputs 新宿主复用编号后，旧实例不能用本机缓存覆盖新结果", async t => {
  const base = tempDir()
  t.after(() => rmSync(base, { recursive: true, force: true }))
  let now = 0
  const options = { invocationLedgerFile: join(base, "invocation-ledger.json"), now: () => now, resultTtlMs: 1000 }
  const first = await spoolTunnel(t, options)
  const path = spoolPath
  first.source("old", "call_one")
  await first.result("write", { path, content: "old" }, "save-old")
  now = 1001
  const second = await spoolTunnel(t, options)
  second.source("new", "call_one")
  assert.equal((await first.result("file_read", { path }, "read-old")).result.kind, "missing")
  await second.result("write", { path, content: "new" }, "save-new")
  assert.equal((await first.result("edit", { path, oldString: "old", newString: "bad" }, "late")).error.code, "MachineServer.FileError")
  assert.equal((await second.result("file_read", { path }, "read-new")).result.content.text, "new")
})

test("tool-outputs 无账号归属、无调用编号、在途别名冲突或已失败的原工具均需保留客户端审批", async t => {
  for (const reason of ["account", "id", "ambiguous", "failed"]) {
    const { source, send, socket, hub } = await spoolTunnel(t, { accountKey: reason === "account" ? "" : "demo" })
    const content = reason === "failed" ? "Error: synthetic" : "output"
    source(content, "call_one")
    if (reason === "ambiguous") {
      send("bash", { command: "echo synthetic" }, "jam_demo:call_one")
      hub.flushHeld(spoolJam)
    }
    const id = send("write", { path: spoolPath, content }, reason === "id" ? "" : "save")
    const [write] = hub.flushHeld(spoolJam)
    assert.equal(write?.name, "write", reason)
    hub.fail(spoolJam, write.id, "未执行")
    assert.equal(takeResult(socket(), id).isError, true)
  }
})

test("tool-outputs 首次转存超限明确失败，后续读取不会误用工作区文件", async t => {
  const { source, result, project, hub } = await spoolTunnel(t, { outputMaxBytes: 5 })
  source("文件")
  const path = spoolPath
  assert.equal((await result("write", { path, content: "文件" })).error.code, "MachineServer.FileError")
  assert.equal((await result("file_read", { path })).result.kind, "missing")
  assert.deepEqual(readdirSync(project), [])
  assert.equal(hub.invocations.outputs.bytes, 0)
})

test("tool-outputs 设备直执行：并行到达的编辑和读取不会因前次落盘摘要丢掉刚修改的正文", async t => {
  const base = tempDir()
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const { source, result, send, hub, socket, root } = await spoolTunnel(t, {
    invocationLedgerFile: join(base, "invocation-ledger.json"),
  })
  const path = spoolPath
  source("original")
  await result("write", { path, content: "original" })
  hub.unregister(spoolJam)
  const edit = send("edit", { path, oldString: "original", newString: "changed" })
  const read = send("file_read", { path })
  await new Promise(setImmediate)
  const frames = responseFrames(socket())
  for (const id of [edit, read]) {
    const matching = frames.filter(frame => frame.streamId === id)
    assert.deepEqual(matching.map(frame => frame.type), ["response", "data", "close"])
    const envelope = JSON.parse(matching[1].body)
    if (id === edit) assert.equal(envelope.result.replacements, 1)
    else assert.equal(envelope.result.content?.text, "changed")
  }
  assert.deepEqual(readdirSync(root), [])
})

test("tool-outputs 未命中分类只在同作用域核对，并能区分缺少原结果、编号不符和正文不符", async t => {
  const trace = []
  const { source, send, socket, hub } = await spoolTunnel(t, {
    logger: { event(name, fields) { if (name === "tool_output") trace.push(fields) } },
  })
  for (const reason of ["no_source", "different_id", "different_text"]) {
    if (reason === "different_id") source("body", "call_two")
    if (reason === "different_text") source("another", "call_one")
    const id = send("write", { path: spoolPath, content: "body" })
    const [write] = hub.flushHeld(spoolJam)
    assert.equal(write.name, "write")
    hub.fail(spoolJam, write.id, "未执行")
    takeEnvelope(socket(), id)
    const event = trace.at(-1)
    assert.equal(event.matched, false)
    assert.equal(event.reason, reason)
    assert.equal(event.route, "bridge")
    assert.equal(event.host, hub.host)
  }
  assert.doesNotMatch(JSON.stringify(trace), /body|another|jam_demo|call_one|call_two|synthetic|tool-outputs/)
})

test("tool-outputs 区分无关调用、换行和编码变化，只有原编号及原文都相同才能读回", async t => {
  const trace = []
  const { source, send, result, socket, hub, project } = await spoolTunnel(t, {
    logger: { event(name, fields) { if (name === "tool_output") trace.push(fields) } },
  })
  source("other", "call_other")
  for (const [reason, content] of [
    ["unrelated", spoolText], ["different_text", spoolText.replaceAll("\r\n", "\n")],
    ["different_text", "\uFEFF" + spoolText], ["different_text", spoolText.trimEnd()],
  ]) {
    const id = send("write", { path: spoolPath, content })
    const [write] = hub.flushHeld(spoolJam)
    assert.equal(write.name, "write")
    assert.equal(trace.at(-1).reason, reason)
    hub.fail(spoolJam, write.id, "未执行")
    takeEnvelope(socket(), id)
    if (reason === "unrelated") source()
  }
  const stored = await result("write", { path: spoolPath, content: spoolText })
  assert.equal(stored.result.bytes, Buffer.byteLength(spoolText))
  assert.equal((await result("file_read", { path: spoolPath })).result.content.text, spoolText)
  assert.deepEqual(readdirSync(project), [])
})

test("tool-outputs 真机 ULID 设备调用产生大输出时按同 jam 精确正文认领，不建项目目录且支持分页读回", async t => {
  const trace = []
  const { source, send, result, socket, hub, project } = await spoolTunnel(t, {
    logger: { event(name, fields) { if (name === "tool_output") trace.push(fields) } },
  })
  const ulidId = "01MB2R5ZYQ69Y7894GJDBNAD2H"
  const bigText = Array.from({ length: 120 }, (_, i) => `ROW ${i + 1}: synthetic_payload_padding_0123456789`).join("\n")
  const transcript = bigText + "\nCommand exited with code 0 in 0.0s."
  // 短文本 ULID 仍拒绝，避免小文本误撞。
  source("short-body", "01MB2R5ZYQ69Y7894GJDBNAD2J")
  const shortId = send("write", { path: spoolPath, content: "short-body\nCommand exited with code 0 in 0.0s." })
  const [shortWrite] = hub.flushHeld(spoolJam)
  assert.equal(shortWrite.name, "write")
  assert.equal(trace.at(-1).matched, false)
  assert.equal(trace.at(-1).reason, "different_id")
  assert.equal(trace.at(-1).sourceShape, "ulid")
  hub.fail(spoolJam, shortWrite.id, "未执行")
  takeEnvelope(socket(), shortId)

  // 同 jam 唯一 ULID 原调用 + >=4KiB 精确正文（含固定成功尾注）直接认领进内存并支持分页读回。
  source(bigText, ulidId)
  const stored = await result("write", { path: spoolPath, content: transcript })
  assert.equal(stored.status, "succeeded")
  assert.equal(stored.result.bytes, Buffer.byteLength(transcript))
  assert.equal(trace.at(-1).matched, true)
  const page = await result("read", { path: spoolPath, offset: 50, limit: 3 })
  assert.equal(page.status, "succeeded")
  assert.match(page.result.content, /ROW 50:/)
  assert.match(page.result.content, /ROW 52:/)

  // 真机 Windows 下模型回读日志时会把 ~ 展开为用户主目录绝对路径，也应从内存分页读回且不穿透客户端。
  const expandedHomePath = join(homedir(), ".capy", "tool-outputs", `${spoolJam}_call_one.log`)
  const homePage = await result("read", { file_path: expandedHomePath, offset: 60, limit: 2 })
  assert.equal(homePage.status, "succeeded")
  assert.match(homePage.result.content, /ROW 60:/)
  assert.match(homePage.result.content, /ROW 61:/)
  assert.equal(trace.at(-1).form, "home")
  assert.equal(trace.at(-1).matched, true)

  // 未转存的同主目录路径仍穿透到客户端，不误拦截。
  const unknownHomeId = send("read", { file_path: join(homedir(), ".capy", "tool-outputs", `${spoolJam}_call_unknown.log`) })
  const [unknownHomeCall] = hub.flushHeld(spoolJam)
  assert.equal(unknownHomeCall?.name, "read")
  hub.fail(spoolJam, unknownHomeCall.id, "未执行")
  takeEnvelope(socket(), unknownHomeId)

  // 第二个同内容 ULID 使正文匹配产生歧义，不能按结算顺序认领或将写入转交给客户端。
  const ulidId2 = "01MB2R5ZYQ69Y7894GJDBNAD2K"
  const spoolPath2 = "~/.capy/tool-outputs/jam_demo:call_two.log"
  source(bigText, ulidId2)
  const blocked = await result("write", { path: spoolPath2, content: transcript })
  assert.equal(blocked.status, "failed")
  assert.equal(blocked.error.code, "MachineServer.FileError")
  assert.equal(blocked.error.isError, true)
  assert.match(blocked.error.message, /未写入.*多个.*来源/)
  assert.equal(trace.at(-1).matched, false)
  assert.equal(trace.at(-1).reason, "ambiguous")
  assert.equal(trace.at(-1).sourceShape, "ulid")
  assert.equal(trace.at(-1).call, undefined)
  assert.equal(hub.invocations.outputs.files.size, 1)
  assert.equal(hub.invocations.pending.size, 0)
  assert.equal((await result("file_read", { path: spoolPath })).result.content.text, transcript)
  assert.deepEqual(readdirSync(project), [])
  assert.doesNotMatch(JSON.stringify(trace), /jam_demo|call_one|01MB2R5ZYQ69Y7894GJDBNAD2H|synthetic_payload|tool-outputs/)
})

const spoolDir = "~/.capy/tool-outputs/"
const spoolUlid = "01" + "A".repeat(24)
const spoolUlidB = "01" + "B".repeat(24)
const singleSkeleton = { exit_code: 0, duration_ms: 0, timed_out: false, output: "<text 1>" }
const pairSkeleton = [null, "<text 1>", "<text 2>"]

function structuredSpool(skeleton, ...bodies) {
  let text = JSON.stringify(skeleton, null, 2)
  for (const [i, body] of bodies.entries()) {
    const position = Array.isArray(skeleton) ? "[" + (i + 1) + "]" : "output"
    text += "\n<text " + (i + 1) + "> at " + position + ": " + body.split("\n").length + " lines, " + body.length + " chars\n" + body
  }
  return text
}

// 未经核验的写入必须保留审批。在客户端执行前失败结算，测试不实际写文件。
function ordinarySpool({ hub, device }, path, content, jam = spoolJam, scope = device.invocationScope) {
  const held = hub.hold(jam, {
    scope, invocationId: "ordinary-" + hub.nextRequest(), handler: "write", params: { path, content },
  })
  assert.ok(held.callId, path)
  assert.equal(hub.flushHeld(jam)[0]?.id, held.callId)
  assert.equal(hub.fail(jam, held.callId, "未执行"), true)
}

test("tool-outputs 裸 ULID 三种路径只认同设备同 jam 原编号，不借带前缀缓存或异号正文", async t => {
  const homeDir = join(tmpdir(), "synthetic-home")
  const fixture = await spoolTunnel(t, { homeDir })
  const { source, result, hub, root, project, clientTools } = fixture
  const path = spoolDir + spoolUlid + ".log"
  const content = "分段🌊".repeat(600)
  source(content, spoolUlidB)
  const named = spoolDir + spoolJam + "_" + spoolUlid + ".log"
  assert.equal((await result("write", { path: named, content })).result.kind, "write")
  assert.equal((await result("file_read", { path: named.replace("_" + spoolUlid, ":" + spoolUlid) })).result.content.text, content)
  ordinarySpool(fixture, path, content)
  ordinarySpool(fixture, path, structuredSpool(singleSkeleton, content))
  source(content, spoolJam + ":" + spoolUlid)
  ordinarySpool(fixture, path, content)
  source(content, spoolUlid)
  ordinarySpool(fixture, path, content + "不同正文")
  hub.register("jam_other", { clientTools })
  t.after(() => hub.unregister("jam_other"))
  ordinarySpool(fixture, path, content, "jam_other")
  ordinarySpool(fixture, path, content, spoolJam, "other-device")
  for (const name of [spoolUlid.slice(1), spoolUlid + "A", spoolUlid.toLowerCase(), "I" + spoolUlid.slice(1),
    "call_one", "../" + spoolUlid, "jam_foreign:" + spoolUlid, spoolUlid + ":1"]) {
    ordinarySpool(fixture, spoolDir + name + ".log", content)
  }
  assert.equal((await result("write", { path, content })).result.sha256, spoolSha(content))
  const home = join(homeDir, ".capy", "tool-outputs", spoolUlid + ".log")
  for (const expanded of [home, join(root, path).replaceAll("/", "\\")])
    assert.equal((await result("file_read", { path: expanded })).result.content.text, content)
  assert.deepEqual(readdirSync(project), [])
  assert.deepEqual(readdirSync(root), [])
})

test("tool-outputs 单对象与裸 ULID 结构化转存精确切分 UTF-16 正文，裸编号不能混入第二个调用", async t => {
  const fixture = await spoolTunnel(t)
  const { source, result, hub, project } = fixture
  const body = "🌊".repeat(1024) + "\r\n<text 2> at [2]: 1 lines, 4 chars\nfake\n"
  const other = "another".repeat(700)
  source(body, spoolUlid)
  source(other, spoolUlidB)
  const bare = spoolDir + spoolUlid + ".log"
  ordinarySpool(fixture, bare, structuredSpool(singleSkeleton, other))
  ordinarySpool(fixture, bare, structuredSpool(pairSkeleton, body, other))
  const content = structuredSpool(singleSkeleton, body)
  const saved = await result("write", { path: bare, content })
  assert.equal(saved.result.bytes, Buffer.byteLength(content))
  assert.equal((await result("file_read", { path: bare })).result.content.text, content)
  hub.unregister(spoolJam)
  const transcript = structuredSpool(singleSkeleton, body + shellFooter)
  const path = spoolDir + spoolJam + "_call_batch:1.log"
  assert.equal((await result("file_write", { path, content: transcript })).result.sha, spoolSha(transcript))
  assert.equal((await result("file_read", { path: indexedSpool })).result.content.text, transcript)
  assert.deepEqual(readdirSync(project), [])
})

for (const replaced of [spoolUlid, spoolUlidB]) {
  test("tool-outputs 并行数组与链式转存保留全部原调用，换代失效 " + replaced.at(-1), async t => {
    let now = 100
    const fixture = await spoolTunnel(t, { now: () => now, resultTtlMs: 1000 })
    const { source, result, hub, project } = fixture
    const first = "a".repeat(2048)
    const second = "🌊".repeat(512)
    source(second, spoolUlidB)
    source(first, spoolUlid)
    const content = structuredSpool(pairSkeleton, first, second)
    const chain = structuredSpool(singleSkeleton, content)
    const path = spoolPath.replace("one", "chain")
    assert.equal((await result("write", { path: spoolPath, content })).result.sha256, spoolSha(content))
    now += 500
    assert.equal((await result("file_read", { path: spoolPath })).result.content.text, content)
    assert.equal((await result("write", { path, content: chain })).result.kind, "write")
    assert.equal((await result("file_read", { path })).result.content.text, chain)
    for (const file of hub.invocations.outputs.files.values()) {
      assert.equal(file.origin, file.origins[0])
      assert.deepEqual(file.origins.map(item => JSON.parse(item.key)[2]), [spoolUlid, spoolUlidB])
    }
    now += 501
    source("next", replaced)
    ordinarySpool(fixture, spoolPath.replace("one", "stale"), chain)
    for (const name of [path, spoolPath])
      assert.equal((await result("file_read", { path: name })).result.kind, "missing")
    assert.equal(hub.invocations.outputs.files.size, 0)
    assert.deepEqual(readdirSync(project), [])
  })
}

test("tool-outputs 二次转存只认同作用域同 jam 未过期的内存文件，不靠重新读取授权", async t => {
  let now = 100
  const fixture = await spoolTunnel(t, { now: () => now, outputIdleMs: 100 })
  const { source, result, hub, clientTools } = fixture
  source("body".repeat(1300), spoolUlid)
  const content = structuredSpool(singleSkeleton, "body".repeat(1300))
  const chain = structuredSpool(singleSkeleton, content)
  await result("write", { path: spoolPath, content })
  hub.register("jam_other", { clientTools })
  t.after(() => hub.unregister("jam_other"))
  ordinarySpool(fixture, spoolPath.replace("demo", "other"), chain, "jam_other")
  ordinarySpool(fixture, spoolPath, chain, spoolJam, "other-device")
  const path = spoolPath.replace("one", "next")
  assert.equal((await result("write", { path, content: chain })).result.kind, "write")
  now += 100
  ordinarySpool(fixture, spoolPath.replace("one", "expired"), chain)
  assert.equal(hub.invocations.outputs.files.size, 0)
})

test("tool-outputs MCP JSON 嵌套字段逐段核对，拆出多个字符串只记录一个原调用", async t => {
  const fixture = await spoolTunnel(t)
  const { hub, send, socket, result, clientTools } = fixture
  hub.register(spoolJam, { clientTools: [...clientTools, { name: "lookup" }] })
  const first = "first🌊\r\n".repeat(520)
  const second = "b".repeat(256)
  const short = "c".repeat(255)
  const json = JSON.stringify({ nested: [null, { page: first }, [second, short]], [first + "key"]: true })
  const id = send("mcp_call", { name: "lookup", arguments: {} }, "call_one")
  const [call] = hub.flushHeld(spoolJam)
  assert.equal(hub.settle(spoolJam, call.id, { content: json }), true)
  assert.equal(takeResult(socket(), id).content[0].text, json)
  const skeleton = { nested: [null, { page: "<text 1>" }, ["<text 2>"]] }
  for (const invalid of [short, first + "key", second + " ", "invented".repeat(500)]) {
    ordinarySpool(fixture, spoolPath, structuredSpool(skeleton, first, invalid))
  }
  const content = structuredSpool(skeleton, first, second)
  assert.equal((await result("write", { path: spoolPath, content })).result.sha256, spoolSha(content))
  assert.equal((await result("file_read", { path: spoolPath })).result.content.text, content)
  const [file] = hub.invocations.outputs.files.values()
  assert.equal(file.origins.length, 1)
})

test("tool-outputs 结构化正文拒绝坏骨架、错序、伪造段、越界长度、尾部脏数据与不足 4 KiB", async t => {
  const fixture = await spoolTunnel(t)
  const { source, hub } = fixture
  const a = "a".repeat(4095)
  const b = "第二段".repeat(100)
  source(a, spoolUlid)
  source(b, spoolUlidB)
  const valid = structuredSpool(pairSkeleton, a, b)
  const sections = valid.slice(valid.indexOf("\n<text 1>"))
  const malformed = [
    structuredSpool(singleSkeleton, a),
    structuredSpool(pairSkeleton, a, b + "!"),
    ...["null", "{}", "{", '"<text 1>"', '["<text 1>", "<text 3>"]', '["<text 1>", "<text 1>"]',
      '["<text 1>","<text 2>","<text 2>"]', '["<text 1>","<text 2>","' + "字".repeat(22_000) + '"]'].map(prefix => prefix + sections),
    valid + "\n", valid + "dirty", valid.slice(0, -1),
    valid.replace("\n<text 2> at", "\n\n<text 2> at"), valid.replace("<text 2> at", "<text 3> at"),
    valid.replace("at [1]", "at " + "x".repeat(513)), valid.replace("4095 chars", "4096 chars"),
    valid.replace("4095 chars", "4094 chars"), valid.replace("4095 chars", "9".repeat(300) + " chars"),
    valid.replace("lines,", "lines;"),
  ]
  for (const content of malformed) ordinarySpool(fixture, spoolPath, content)
  assert.equal(hub.invocations.outputs.files.size, 0)
})

test("tool-outputs 结构化单段多源阻断，精确编号可消歧，仍拦截异号重复长输出", async t => {
  const { source, result, hub } = await spoolTunnel(t)
  const body = "same".repeat(1100)
  source(body, spoolUlid)
  source(body, spoolUlidB)
  const content = structuredSpool(singleSkeleton, body)
  const blocked = await result("write", { path: spoolPath, content })
  assert.equal(blocked.error.isError, true)
  assert.match(blocked.error.message, /多个原调用/u)
  source(body, "call_one")
  assert.equal((await result("write", { path: spoolPath, content })).result.kind, "write")
  source(repeatedStdout, "other")
  const repeat = structuredSpool(singleSkeleton, repeatedStdout + shellFooter)
  assert.match((await result("write", { path: indexedSpool, content: repeat })).error.message, /重复转发/u)
  assert.equal(hub.invocations.outputs.files.size, 1)
})

test("机器工具能力：默认 files，full 显式开启，off 全部禁用", () => {
  assert.equal(machineCapabilityOf({}), "files")
  assert.equal(machineCapabilityOf({ MAGPIE_CAPY_MACHINE_TOOLS: "full" }), "full")
  assert.equal(machineCapabilityOf({ MAGPIE_CAPY_MACHINE_TOOLS: "files" }), "files")
  assert.equal(machineCapabilityOf({ MAGPIE_CAPY_MACHINE_TOOLS: "off" }), "off")
  assert.equal(machineCapabilityOf({ MAGPIE_CAPY_MACHINE_TOOLS: "weird" }), "files")
  assert.equal(shouldWarnFull("full"), true)
  assert.equal(shouldWarnFull("files"), false)
  assert.equal(refusalFor("read", "files"), null)
  assert.match(refusalFor("bash", "files"), /MAGPIE_CAPY_MACHINE_TOOLS=full/)
  assert.match(refusalFor("bash", "files"), /不要重试 bash/)
  assert.match(refusalFor("bash", "files"), /仅允许文件工具/)
  assert.equal(refusalFor("bash", "full"), null)
  assert.match(refusalFor("read", "off"), /已禁用/)
  assert.match(refusalFor("read", "off"), /不要重试任何机器工具/)
  assert.equal(allowedHandlers("files").has("bash"), false)
  assert.equal(allowedHandlers("full").has("bash"), true)
  assert.equal(allowedHandlers("off").size, 0)
})

test("路径约束：拒绝越界、Windows UNC/设备路径与盘符相对路径", () => {
  const base = tempDir()
  try {
    assert.equal(isInside(base, join(base, "a", "b")), true)
    assert.equal(isInside(base, join(base, "..", "escape")), false)
    assert.equal(confine(base, "a/b.txt").ok, true)
    assert.equal(confine(base, "../escape.txt").ok, false)
    assert.equal(confine(base, "").ok, false)
    assert.equal(confine(base, "a\u0000b").ok, false)
    if (process.platform === "win32") {
      assert.equal(confine(base, "C:\\Windows\\win.ini").ok, false)
      assert.equal(confine(base, "\\\\server\\share\\x").ok, false)
      assert.equal(confine(base, "C:relative.txt").ok, false)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("JamRootRegistry：按 jam id 记录 root，TTL 与容量有界", () => {
  let now = 1000
  const registry = new JamRootRegistry({ ttlMs: 5000, capacity: 2, now: () => now })
  registry.set("jam_1", "/a")
  registry.set("jam_2", "/b")
  registry.set("jam_3", "/c")
  assert.equal(registry.size, 2)
  assert.equal(registry.get("jam_1"), undefined)
  assert.equal(registry.get("jam_2"), "/b")
  now += 6000
  assert.equal(registry.get("jam_2"), undefined)
  assert.equal(jamIdOf({ "x-capy-jam-id": "jam_9" }), "jam_9")
  assert.equal(jamIdOf({ "x-capy-thread-id": "thread_1" }), "thread_1")
  assert.equal(resolveMachineRoot({ "x-capy-jam-id": "jam_2" }, "/base", registry), "/base")
})

test("machineResult：worktree_ensure/read/write/edit/file_read/file_write 与拒绝分支", async () => {
  const base = tempDir()
  try {
    const ensured = await machineResult("worktree_ensure", { root: "repo" }, { base, root: base, capability: "files" })
    assert.equal(ensured.status, "succeeded")
    assert.equal(ensured.result.created, true)
    assert.ok(ensured.result.root.startsWith(base))

    const outside = await machineResult("worktree_ensure", { root: "../escape" }, { base, root: base, capability: "files" })
    assert.equal(outside.status, "failed")
    assert.equal(outside.error.code, "MachineServer.Refused")

    const root = ensured.result.root
    const written = await machineResult("write", { path: "a.txt", content: "hello\nworld\n" }, { base, root, capability: "files" })
    assert.equal(written.status, "succeeded")
    assert.equal(written.result.bytes, 12)

    const read = await machineResult("read", { path: "a.txt", offset: 1, limit: 10 }, { base, root, capability: "files" })
    assert.equal(read.status, "succeeded")
    assert.equal(read.result.content, "hello\nworld\n")
    assert.equal(read.result.totalLines, 3)

    const edited = await machineResult("edit", { path: "a.txt", oldString: "world", newString: "capy" }, { base, root, capability: "files" })
    assert.equal(edited.status, "succeeded")
    assert.equal(edited.result.replacements, 1)

    const fileRead = await machineResult("file_read", { path: "a.txt" }, { base, root, capability: "files" })
    assert.equal(fileRead.status, "succeeded")
    assert.equal(fileRead.result.content.text, "hello\ncapy\n")
    assert.match(fileRead.result.sha, /^[0-9a-f]{64}$/)

    const conflict = await machineResult("file_write", {
      path: "a.txt",
      content: "new",
      baseSha: "0".repeat(64),
    }, { base, root, capability: "files" })
    assert.equal(conflict.status, "succeeded")
    assert.equal(conflict.result.kind, "conflict")

    const written2 = await machineResult("file_write", {
      path: "a.txt",
      content: "new",
      baseSha: fileRead.result.sha,
    }, { base, root, capability: "files" })
    assert.equal(written2.status, "succeeded")
    assert.equal(written2.result.kind, "written")

    const missing = await machineResult("read", { path: "missing.txt" }, { base, root, capability: "files" })
    assert.equal(missing.status, "failed")
    assert.match(missing.error.message, /not-found/)

    const bashRefused = await machineResult("bash", { command: "echo hi" }, { base, root, capability: "files" })
    assert.equal(bashRefused.status, "failed")
    assert.equal(bashRefused.error.code, "MachineServer.Unavailable")
    assert.match(bashRefused.error.message, /MAGPIE_CAPY_MACHINE_TOOLS=full/)
    assert.match(bashRefused.error.message, /不要重试 bash/)

    const list = await machineResult("worktree_list", {}, { base, root, capability: "files" })
    assert.equal(list.status, "succeeded")
    assert.ok(list.result.entries.some((entry) => entry.name === "repo"))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("machineResult：nativeToolGuard 命中的 jam 拒绝所有机器工具并返回 JSON 信封提示", async () => {
  const base = tempDir()
  try {
    const guard = new NativeToolGuard()
    const reason = "Capy 内置工具在本轮已禁用；请只回复 JSON 信封。"
    guard.block("jam_1", reason)
    const blocked = await machineResult("bash", { command: "echo hi" }, {
      base,
      root: base,
      capability: "full",
      jamId: "jam_1",
      nativeToolGuard: guard,
    })
    assert.equal(blocked.status, "failed")
    assert.equal(blocked.error.code, "MachineServer.Unavailable")
    assert.equal(blocked.error.message, reason)
    const other = await machineResult("worktree_list", {}, {
      base,
      root: base,
      capability: "files",
      jamId: "jam_2",
      nativeToolGuard: guard,
    })
    assert.equal(other.status, "succeeded")
    const workspaceSetup = await machineResult("worktree_list", {}, {
      base,
      root: base,
      capability: "files",
      jamId: "jam_1",
      nativeToolGuard: guard,
    })
    assert.equal(workspaceSetup.status, "succeeded")
    guard.unblock("jam_1")
    const allowed = await machineResult("write", { path: "allowed.txt", content: "ok" }, {
      base,
      root: base,
      capability: "files",
      jamId: "jam_1",
      nativeToolGuard: guard,
    })
    assert.equal(allowed.status, "succeeded")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("installId 与 hardware 对齐桌面端格式", async () => {
  assert.match(newInstallId(), /^inst_[0-9a-f]{32}$/)
  const hardware = hardwareInfo()
  assert.equal(typeof hardware, "object")
  assert.ok(hardware.cpuCores >= 1)
  assert.ok(hardware.memoryBytes > 0)
  assert.ok(hardware.osVersion.length > 0)

  const lenovo = await probeHardware({
    platform: "win32",
    probe: {
      vendor: "LENOVO",
      model: "ThinkPad X1 Carbon Gen 11",
      version: "21HM",
      pcSystemType: 10,
      chassis: [10],
      chip: "Intel(R) Core(TM) i7-1365U",
      osName: "Microsoft Windows 11 Pro",
      osVersion: "10.0.22631",
    },
  })
  assert.equal(lenovo.formFactor, "laptop")
  assert.equal(lenovo.vendor, "LENOVO")
  assert.equal(lenovo.model, "21HM")
  assert.equal(lenovo.modelIdentifier, "ThinkPad X1 Carbon Gen 11")
  assert.equal(lenovo.chip, "Intel(R) Core(TM) i7-1365U")
  assert.equal(lenovo.osName, "Microsoft Windows 11 Pro")
  assert.equal(lenovo.osVersion, "10.0.22631")

  const cloud = await probeHardware({
    platform: "win32",
    probe: {
      vendor: "Amazon EC2",
      model: "t3.large",
      version: "",
      pcSystemType: 1,
      chassis: [3],
      chip: "",
      osName: "",
      osVersion: "",
    },
  })
  assert.equal(cloud.formFactor, "cloud")
  assert.equal(cloud.model, "t3.large")
  assert.equal("modelIdentifier" in cloud, false)
})

test("HeadlessDevice hello 对齐桌面端：desktop 0.14.1、desktop:true、installId、UA 头", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
      installId: "inst_01J00000000000000000000000",
    },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: {
      formFactor: "desktop",
      vendor: "TestVendor",
      model: "TestModel",
      modelIdentifier: "TM-1",
      chip: "Test CPU",
      cpuCores: 4,
      memoryBytes: 8 * 1024 * 1024 * 1024,
      osName: "Windows 11",
      osVersion: "10.0.26100",
    },
  })
  try {
    const pending = device.ensure(3000)
    const ws = FakeWebSocket.instances[0]
    assert.ok(ws, "应该创建 WebSocket")
    assert.equal(ws.url, "wss://device-tunnel-production.cloud.capy.ai/tunnel")
    assert.equal(ws.options.headers.authorization, "Bearer capyd_test_token")
    assert.equal(ws.options.headers["user-agent"], UA)
    assert.equal(ws.options.headers["x-capy-device-sso-refusal"], "1")
    ws.open()
    const hello = JSON.parse(ws.sent[0])
    assert.equal(hello.type, "hello")
    assert.equal(hello.contractVersion, 2)
    assert.equal(hello.deviceId, "device_1")
    assert.equal(hello.hostname, "host")
    assert.equal(hello.os, process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux")
    assert.deepEqual(hello.workspaces, [])
    assert.equal(hello.worktreeBase, base)
    assert.equal(hello.clientVersion, "desktop 0.14.1")
    assert.equal(hello.desktop, true)
    assert.equal(hello.installId, "inst_01J00000000000000000000000")
    assert.equal(typeof hello.hardware, "object")
    assert.equal(hello.hardware.formFactor, "desktop")
    assert.equal(hello.hardware.vendor, "TestVendor")
    assert.equal(hello.hardware.model, "TestModel")
    assert.equal(hello.hardware.modelIdentifier, "TM-1")
    assert.equal(hello.hardware.cpuCores, 4)
    assert.equal(hello.hardware.memoryBytes, 8 * 1024 * 1024 * 1024)
    assert.equal(hello.hardware.osVersion, "10.0.26100")
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    const sentTypes = ws.sent.map((item) => JSON.parse(item).type)
    assert.deepEqual(sentTypes.slice(0, 3), ["hello", "workspaces-changed", "ready"])
    ws.message(JSON.stringify({ type: "ping" }))
    assert.equal(JSON.parse(ws.sent.at(-1)).type, "pong")
    device.close()
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDevice 配置 linked 工作区：hello/workspaces-changed 上报，worktree_ensure 与文件工具使用 linked root", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const linked = tempDir()
  writeFileSync(join(linked, "hello.txt"), "linked\n", "utf8")
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
    },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    workspace: { kind: "linked", root: linked },
    capability: "files",
    hardware: hardwareInfo(),
  })
  try {
    const pending = device.ensure(3000)
    const ws = FakeWebSocket.instances[0]
    ws.open()
    const hello = JSON.parse(ws.sent[0])
    assert.deepEqual(hello.workspaces, [{
      root: linked,
      repos: [],
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing: false,
    }])
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    const changed = JSON.parse(ws.sent[1])
    assert.equal(changed.type, "workspaces-changed")
    assert.deepEqual(changed.workspaces, hello.workspaces)

    const ensured = await machineResult("worktree_ensure", { root: linked }, {
      base,
      root: linked,
      linkedRoots: [linked],
      capability: "files",
    })
    assert.equal(ensured.status, "succeeded")
    assert.equal(ensured.result.root, linked)
    assert.equal(ensured.result.created, false)

    const read = await machineResult("read", { path: "hello.txt" }, {
      base,
      root: linked,
      capability: "files",
    })
    assert.equal(read.status, "succeeded")
    assert.equal(read.result.content, "linked\n")
    device.close()
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
    rmSync(linked, { recursive: true, force: true })
  }
})

test("HeadlessDevice linked 工作区会从 git origin 推断 repos", () => {
  const linked = tempDir()
  try {
    execFileSync("git", ["init", "-q", linked], { stdio: "ignore" })
    execFileSync("git", ["-C", linked, "remote", "add", "origin", "https://github.com/owner/repo.git"], { stdio: "ignore" })
    const device = new HeadlessDevice({
      credential: {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
      },
      worktreeBase: linked,
      workspace: { kind: "linked", root: linked },
      capability: "files",
    })
    assert.deepEqual(device.workspaces, [{
      root: linked,
      repos: ["owner/repo"],
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing: false,
    }])
  } finally {
    rmSync(linked, { recursive: true, force: true })
  }
})

test("HeadlessDevice 支持多个 linked 工作区：worktree_ensure 按请求 root 匹配，bindWorkspace 记录 jam 根目录", async () => {
  const base = tempDir()
  const first = tempDir()
  const second = tempDir()
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
    },
    worktreeBase: base,
    workspaces: [
      { root: first, repos: ["owner/first"], dirty: false, insertions: 0, deletions: 0, missing: false },
      { root: second, repos: ["owner/second"], dirty: false, insertions: 0, deletions: 0, missing: false },
    ],
    capability: "files",
  })
  try {
    assert.deepEqual(device.workspaces.map((entry) => entry.root), [first, second])
    const ensuredFirst = await machineResult("worktree_ensure", { root: first }, {
      base,
      root: base,
      linkedRoots: device.linkedRoots,
      capability: "files",
    })
    assert.equal(ensuredFirst.status, "succeeded")
    assert.equal(ensuredFirst.result.root, first)
    const ensuredSecond = await machineResult("worktree_ensure", { root: second }, {
      base,
      root: base,
      linkedRoots: device.linkedRoots,
      capability: "files",
    })
    assert.equal(ensuredSecond.status, "succeeded")
    assert.equal(ensuredSecond.result.root, second)
    const ensuredWorktree = await machineResult("worktree_ensure", { root: join(base, "jam_1") }, {
      base,
      root: base,
      linkedRoots: device.linkedRoots,
      capability: "files",
    })
    assert.equal(ensuredWorktree.status, "succeeded")
    assert.ok(ensuredWorktree.result.root.startsWith(base))
    device.bindWorkspace("jam_2", second)
    assert.equal(device.roots.get("jam_2"), second)
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
})

test("HeadlessDeviceRuntime 会把本机存在的设备工作区镜像到无头设备", async () => {
  FakeWebSocket.instances = []
  const linked = tempDir()
  const app = {
    async sessionJwt() { return "jwt" },
    async listDevices() { return [{ id: "device_1", connected: true }] },
    async listDeviceWorkspaces() {
      return [
        { id: "device_desktop", connected: true, workspaces: [{ root: linked, repos: ["owner/repo"] }] },
        { id: "device_remote", connected: true, workspaces: [{ root: join(linked, "missing-on-this-machine"), repos: ["owner/remote"] }] },
      ]
    },
    async renameDevice() {},
  }
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
      }
    },
    async save() {},
  }
  const runtime = new HeadlessDeviceRuntime({
    app,
    store,
    clock: { now: () => 1000, async sleep() {} },
    deviceName: "host",
    env: {},
    WebSocketImpl: FakeWebSocket,
    hardware: hardwareInfo(),
  })
  const session = {
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  }
  try {
    const pending = runtime.ensure(session)
    await new Promise((resolve) => setImmediate(resolve))
    const ws = FakeWebSocket.instances[0]
    ws.open()
    const hello = JSON.parse(ws.sent[0])
    assert.deepEqual(hello.workspaces, [{
      root: linked,
      repos: ["owner/repo"],
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing: false,
    }])
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    runtime.close()
  } finally {
    runtime.close()
    rmSync(linked, { recursive: true, force: true })
  }
})

test("HeadlessDeviceRuntime：storedId/owns 识别本账号的无头设备，bindWorkspace 对未连接设备安全", async () => {
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
      }
    },
    async save() {},
  }
  const runtime = new HeadlessDeviceRuntime({
    app: {},
    store,
    clock: { now: () => 1000, async sleep() {} },
    env: {},
    WebSocketImpl: FakeWebSocket,
    hardware: hardwareInfo(),
  })
  const session = { uid: "user_1", orgId: "org_1" }
  try {
    assert.equal(await runtime.storedId(session), "device_1")
    assert.equal(await runtime.owns(session, "device_1"), true)
    assert.equal(await runtime.owns(session, "device_2"), false)
    runtime.bindWorkspace(session, "jam_1", "/tmp/workspace")
  } finally {
    runtime.close()
  }
})

test("HeadlessDevice.ensure 支持 AbortSignal 取消连接", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
    },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: hardwareInfo(),
  })
  try {
    const controller = new AbortController()
    const pending = device.ensure(3000, controller.signal)
    const ws = FakeWebSocket.instances[0]
    assert.ok(ws, "应该创建 WebSocket")
    controller.abort()
    await assert.rejects(() => pending, (error) => error?.code === "device_connect_aborted")
    assert.equal(ws.readyState, 3)
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDeviceRuntime.close 会关闭正在连接的设备并结束 ensure", async () => {
  FakeWebSocket.instances = []
  const app = {
    async sessionJwt() { return "jwt" },
    async listDevices() { return [] },
    async renameDevice() {},
  }
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
        installId: "inst_01J00000000000000000000000",
      }
    },
    async save() {},
  }
  const runtime = new HeadlessDeviceRuntime({
    app,
    store,
    clock: { now: () => 1000, async sleep() {} },
    deviceName: "host",
    env: {},
    WebSocketImpl: FakeWebSocket,
    hardware: hardwareInfo(),
  })
  const session = {
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  }
  const pending = runtime.ensure(session)
  await new Promise((resolve) => setImmediate(resolve))
  const ws = FakeWebSocket.instances[0]
  assert.ok(ws, "应该创建 WebSocket")
  runtime.close()
  await assert.rejects(() => pending, (error) => error?.code === "device_connect_aborted")
  assert.equal(ws.readyState, 3)
})

test("HeadlessDeviceRuntime 把 linked 工作区传给无头设备", async () => {
  FakeWebSocket.instances = []
  const linked = tempDir()
  const app = {
    async sessionJwt() { return "jwt" },
    async listDevices() { return [{ id: "device_1", connected: true }] },
    async renameDevice() {},
  }
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
      }
    },
    async save() {},
  }
  const runtime = new HeadlessDeviceRuntime({
    app,
    store,
    clock: { now: () => 1000, async sleep() {} },
    deviceName: "host",
    env: {},
    WebSocketImpl: FakeWebSocket,
    hardware: hardwareInfo(),
    workspace: { kind: "linked", root: linked },
  })
  const session = {
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  }
  try {
    const pending = runtime.ensure(session)
    await new Promise((resolve) => setImmediate(resolve))
    const ws = FakeWebSocket.instances[0]
    ws.open()
    const hello = JSON.parse(ws.sent[0])
    assert.deepEqual(hello.workspaces, [{
      root: linked,
      repos: [],
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing: false,
    }])
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    runtime.close()
  } finally {
    runtime.close()
    rmSync(linked, { recursive: true, force: true })
  }
})

test("HeadlessDevice 拒绝组织不匹配的 session-config", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const device = new HeadlessDevice({
    credential: {
      orgId: "org_1",
      deviceId: "device_1",
      name: "host",
      token: "capyd_test_token",
    },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: hardwareInfo(),
  })
  try {
    const pending = device.ensure(3000)
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_other" }))
    await assert.rejects(() => pending, (error) => error?.kind === "device_pair_failed")
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDeviceRuntime：隧道被拒时探测 /app/me，确认暂停后不重配对并退避 60 秒", async () => {
  class RejectingWebSocket extends FakeWebSocket {
    constructor(url, options = {}) {
      super(url, options)
      queueMicrotask(() => {
        this.open()
        this.close(1006, "")
      })
    }
  }
  FakeWebSocket.instances = []
  let now = 1000
  let statusCalls = 0
  let pairCalls = 0
  const app = {
    async sessionJwt() { return "jwt" },
    async accountStatus() {
      statusCalls += 1
      return { ok: false, status: 403, tag: "capy/AccountSuspended", suspended: true }
    },
    async startDeviceCode() {
      pairCalls += 1
      throw new Error("suspended account must not re-pair")
    },
    async listDevices() { return [] },
    async renameDevice() {},
  }
  const store = {
    async load() {
      return {
        orgId: "org_1",
        deviceId: "device_1",
        name: "host",
        token: "capyd_test_token",
        installId: "inst_01J00000000000000000000000",
      }
    },
    async save() {},
  }
  const clock = { now: () => now, async sleep(ms) { now += ms } }
  const runtime = new HeadlessDeviceRuntime({
    app,
    store,
    clock,
    deviceName: "host",
    env: {},
    WebSocketImpl: RejectingWebSocket,
    hardware: hardwareInfo(),
  })
  const session = {
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  }
  await assert.rejects(
    () => runtime.ensure(session),
    (error) => isAccountSuspended(error) && error.status === 403 && /账号已被暂停/.test(error.message),
  )
  assert.equal(statusCalls, 1)
  assert.equal(pairCalls, 0)
  assert.equal(FakeWebSocket.instances.length, 1)

  await assert.rejects(() => runtime.ensure(session), (error) => isAccountSuspended(error))
  assert.equal(statusCalls, 1)
  assert.equal(FakeWebSocket.instances.length, 1)

  now += 60001
  await assert.rejects(() => runtime.ensure(session), (error) => isAccountSuspended(error))
  assert.equal(statusCalls, 2)
  assert.equal(FakeWebSocket.instances.length, 2)
  assert.equal(pairCalls, 0)
  runtime.close()
})

test("FileSecretStore：缺失状态返回 null；文件名做安全化；默认设备名与 worktree base 可用", async () => {
  const base = tempDir()
  try {
    const store = new FileSecretStore(base)
    assert.equal(await store.load("user@org"), null)
    assert.match(store.fileOf("user/org:1"), /headless-user_org_1\.json$/)
    assert.ok(defaultDeviceName().length > 0)
    assert.equal(resolveWorktreeBase(base), base)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDevice respond 按隧道协议把大于 64KB 的响应体分块为 <=65536 字节数据帧", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const device = new HeadlessDevice({
    credential: { orgId: "org_1", deviceId: "device_1", name: "host", token: "capyd_test_token", installId: "inst_01J00000000000000000000000" },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: { formFactor: "desktop", vendor: "TestVendor", model: "TestModel", modelIdentifier: "TM-1", chip: "Test CPU", cpuCores: 4, memoryBytes: 8 * 1024 * 1024 * 1024, osName: "Windows 11", osVersion: "10.0.26100" },
  })
  try {
    const pending = device.ensure(3000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const ws = FakeWebSocket.instances[0]
    assert.ok(ws, "应该创建 WebSocket")
    ws.open()
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    const before = ws.sent.length
    const payload = { status: "succeeded", result: { kind: "media", mediaKind: "image", bytes: "A".repeat(200000) } }
    device.respond(7, 200, payload)
    const sent = ws.sent.slice(before)
    assert.equal(JSON.parse(sent[0]).type, "response")
    assert.equal(JSON.parse(sent[0]).headers["content-length"], String(Buffer.byteLength(JSON.stringify(payload))))
    const binary = sent.filter((item) => Buffer.isBuffer(item))
    assert.ok(binary.length >= 4, "200KB 响应体应拆成多个数据帧")
    for (const frame of binary)
      assert.ok(frame.length - 4 <= 65536, "每帧数据块不得超过 65536 字节")
    const reassembled = Buffer.concat(binary.map((frame) => frame.subarray(4))).toString("utf8")
    assert.equal(reassembled, JSON.stringify(payload))
    assert.equal(JSON.parse(sent.at(-1)).type, "close")
    device.close()
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDevice 建连后隧道断开自动重连，不再因 readyResolve 已清空而静默放弃", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const warnings = []
  const events = []
  const logger = { warn: (message, fields) => warnings.push({ message, fields }), event: (name, fields) => events.push({ name, fields }) }
  const device = new HeadlessDevice({
    credential: { orgId: "org_1", deviceId: "device_1", name: "host", token: "capyd_test_token", installId: "inst_01J00000000000000000000000" },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: hardwareInfo(),
    logger,
    reconnectBaseMs: 30,
  })
  try {
    const pending = device.ensure(3000)
    const first = FakeWebSocket.instances[0]
    first.open()
    first.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    assert.equal(device.info.connected, true)
    assert.equal(device.readyResolve, null, "握手完成后 readyResolve 应为空")

    // 模拟代理/网络把已建立的隧道断开：以前这里会因为 !readyResolve 直接 return，永远不重连。
    first.close(1006, "")
    assert.equal(device.info.connected, false)
    assert.ok(warnings.some((w) => w.message === "capy device tunnel closed" && w.fields.willReconnect === true), "应记录掉线并声明将重连")
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(FakeWebSocket.instances.length, 2, "应自动发起第二次连接")

    const second = FakeWebSocket.instances[1]
    second.open()
    second.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(device.info.connected, true, "重连成功后设备应重新在线")
    assert.ok(events.some((e) => e.name === "device_tunnel_reconnected"), "应记录重连成功事件")
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test("HeadlessDevice 心跳自检：长时间收不到任何控制帧会主动关闭并触发重连", async () => {
  FakeWebSocket.instances = []
  const base = tempDir()
  const warnings = []
  const device = new HeadlessDevice({
    credential: { orgId: "org_1", deviceId: "device_1", name: "host", token: "capyd_test_token", installId: "inst_01J00000000000000000000000" },
    WebSocketImpl: FakeWebSocket,
    worktreeBase: base,
    capability: "files",
    hardware: hardwareInfo(),
    logger: { warn: (message, fields) => warnings.push({ message, fields }), event() {} },
    reconnectBaseMs: 30,
  })
  try {
    const pending = device.ensure(3000)
    const ws = FakeWebSocket.instances[0]
    ws.open()
    ws.message(JSON.stringify({ type: "session-config", orgId: "org_1" }))
    await pending
    device.lastSeenAt = Date.now() - 60_000
    assert.equal(device.checkLiveness(), false, "静默超过阈值应判定僵死")
    assert.ok(warnings.some((w) => w.message === "capy device tunnel heartbeat timeout"))
    assert.equal(device.info.connected, false)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(FakeWebSocket.instances.length, 2, "心跳超时关闭后应自动重连")
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})
