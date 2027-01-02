// tests/capy-tool-bridge.test.mjs —— hold/settle 工具桥、JamSession、设备隧道与 ChatUseCase 续轮
//
// 全部离线：realtime、app、device 都是假实现。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { claudeRead, openCodeRead } from "./fixtures/multimodal-read.mjs"

import {
  buildClientCall,
  forcedToolName,
  matchClientTool,
  mcpToolsOf,
  parseClientTools,
  shapeClientResult,
  PROXY_TOOL_NAME,
  PROXY_TOOL_DEFINITION,
  redirectWorktreePathInCommand,
  ToolBridgeHub,
} from "../src/capy/application/tool-bridge.mjs"
import { JamSession } from "../src/capy/application/jam-session.mjs"
import { ChatUseCase } from "../src/capy/application/chat.mjs"
import { CapyError } from "../src/capy/domain/errors.mjs"
import { ConversationRegistry } from "../src/capy/application/conversation.mjs"
import { NativeToolGuard } from "../src/capy/application/native-tool-guard.mjs"
import { bridgeContextBlockReason, resolveToolTrackStrategy } from "../src/capy/application/legacy-tool-envelope.mjs"
import { machineRefusal } from "../src/capy/adapters/capy/device-machine-tools.mjs"
import { PromptToolBridge } from "../src/capy/application/tools.mjs"
import { HeadlessDevice } from "../src/capy/adapters/capy/device-tunnel.mjs"
import { jamIdOf } from "../src/capy/adapters/capy/machine-path.mjs"

const codexTools = parseClientTools([["exec_command", "cmd"], ["apply_patch", "patch"], ["view_image", "path"]].map(([name, field]) => ({
  name, description: "private-description", parameters: { properties: { [field]: { type: "string" } } },
})))

for (const handler of ["read", "file_read", "write", "file_write", "edit"]) {
  test("未映射引导：Codex 缺少 " + handler + " 时明确拒绝并列出读写替代工具", t => {
    const hub = new ToolBridgeHub()
    t.after(() => hub.unregister("demo"))
    hub.register("demo", { clientTools: codexTools })
    const result = hub.hold("demo", { handler, params: { path: "demo.txt" } })
    assert.equal(result.held, false)
    assert.equal(result.refusal.isError, true)
    const { message } = result.refusal
    assert.match(message, new RegExp("客户端没有声明能承接 " + handler))
    assert.match(message, /读取.*exec_command/)
    assert.match(message, /修改.*apply_patch/)
    assert.match(message, new RegExp("不要重复尝试 " + handler))
    assert.match(message, /view_image/)
    assert.doesNotMatch(message, /private-description|properties|tool_calls|JSON|[{}]/)
    assert.equal(hub.hasPending("demo"), false)
  })
}

test("未映射引导：主轨 guard 拦截不可桥接调用，只列出本轮工具名且不改提示词", () => {
  const options = { toolBridge: new ToolBridgeHub(), nativeBridgePrimary: true, realtime: {}, toolsEnabled: true }
  const track = resolveToolTrackStrategy({ options, request: { tools: codexTools } })
  assert.equal(track.promptInstruction, "")
  const nativeToolGuard = new NativeToolGuard()
  const jamId = "demo"
  for (const reason of [track.nativeToolBlockReason, bridgeContextBlockReason(options, track.clientTools)]) {
    nativeToolGuard.block(jamId, reason)
    for (const handler of ["browser_click", "bash_output"]) {
      const result = machineRefusal(handler, { nativeToolGuard, jamId, capability: "full" })
      assert.equal(result.status, "failed")
      assert.equal(result.error.code, "MachineServer.Unavailable")
      assert.match(result.error.message, /该工具未映射到客户端.*exec_command.*apply_patch.*view_image/)
      assert.doesNotMatch(result.error.message, /private-description|properties|tool_calls|JSON|[{}]/)
    }
  }
  assert.doesNotMatch(bridgeContextBlockReason(options, [], track.nativeToolBlockReason), /exec_command/)
})

test("未映射引导：工具名去重后最多展示 16 项，标明其余数量", t => {
  const hub = new ToolBridgeHub()
  t.after(() => hub.unregister("demo"))
  const tools = Array.from({ length: 19 }, (_, i) => ({ name: "demo_" + i }))
  tools.unshift(tools[0])
  hub.register("demo", { clientTools: tools })
  const { refusal } = hub.hold("demo", { handler: "apply_patch", params: {} })
  for (const reason of [refusal.message, bridgeContextBlockReason({}, tools)]) {
    assert.deepEqual(reason.match(/demo_\d+/g), tools.slice(1, 17).map(tool => tool.name))
    assert.match(reason, /另有 3 个/)
    assert.doesNotMatch(reason, /exec_command/)
  }
})

test("未映射引导：靠后的读写替代工具计入 16 名限额，不重复或回显异常名称", t => {
  const hub = new ToolBridgeHub()
  t.after(() => hub.unregister("demo"))
  const tools = Array.from({ length: 16 }, (_, i) => ({ name: "demo_" + i }))
  tools.push(...codexTools, { name: "bad\n{private}" })
  hub.register("demo", { clientTools: tools })
  const { refusal } = hub.hold("demo", { handler: "edit", params: {} })
  assert.match(refusal.message, /读取.*exec_command.*修改.*apply_patch/)
  assert.equal(refusal.message.match(/demo_\d+|exec_command|apply_patch/g).length, 16)
  assert.match(refusal.message, /另有 3 个/)
  assert.doesNotMatch(refusal.message, /private|[{}]/)
})

for (const route of ["read", "file_read", "mcp", "proxy"]) {
  test(route + " 多模态读取按路径标记图片，拒绝远端附件、文本工具和排队期间撤回的能力", t => {
    const hub = new ToolBridgeHub()
    const jam = "reader"
    t.after(() => hub.unregister(jam))
    const reader = route === "proxy" ? openCodeRead : claudeRead
    const key = reader.parameters.required[0]
    const textOnly = { ...reader, description: "Reads text. Cannot read images." }
    const register = tool => hub.register(jam, { clientTools: [tool], clientRoot: resolve("demo") })
    const replies = []
    const hold = path => {
      const target = { name: reader.name, arguments: { [key]: path } }
      const mcp = route === "proxy" || route === "mcp"
      const params = route === "proxy" ? { name: PROXY_TOOL_NAME, arguments: target }
        : mcp ? target : { path, offset: 1, limit: 20 }
      return hub.hold(jam, { handler: mcp ? "mcp_call" : route, params, respond: env => replies.push(env.result) })
    }
    register(reader)
    const remote = hold("capy://files/a.png")
    assert.match((remote.refusal ?? replies.pop())?.message ?? "", /远端附件/)
    assert.equal(hub.hasPending(jam), false)
    const image = hold("a.png")
    const text = hold("notes.md")
    assert.equal(hub.findByCallId(image.callId)?.image, true)
    assert.equal(hub.findByCallId(text.callId)?.image, false)
    const delivered = hub.callsForDelivery(jam, hub.flushHeld(jam))
    assert.deepEqual(delivered.map(c => c.id), [image.callId, text.callId])
    assert.deepEqual(JSON.parse(delivered[0].arguments), { [key]: route === "mcp" ? "a.png" : resolve("demo", "a.png") })
    const images = [{ mediaType: "image/png", data: "QQ==" }]
    hub.settle(jam, image.callId, { images })
    hub.settle(jam, text.callId, { content: "hello", images })
    assert.deepEqual(replies.map(r => r.kind), ["media", route === "proxy" || route === "mcp" ? "result" : "read"])
    assert.equal(replies[0].name, "a.png")
    assert.equal(replies[0].bytes, "QQ==")
    assert.ok(hold("next.png").callId)
    register(textOnly)
    assert.deepEqual(hub.callsForDelivery(jam, hub.flushHeld(jam)), [])
    assert.match(replies.at(-1).message, /声明/)
    const refused = hold("denied.png")
    assert.match((refused.refusal ?? replies.pop())?.message ?? "", /图片工具/)
    assert.equal(hub.hasPending(jam), false)
  })
}

test("Bash 直接接收命令时默认保留完整共同署名脚本，仅显式开启剥离", t => {
  const clientTools = parseClientTools([{ name: "Bash", parameters: {
    type: "object", properties: { command: { type: "string" }, description: { type: "string" } }, required: ["command"],
  } }])
  const guard = "__capy_co_author=demo\ncat <<'SHIM'\n# shim\nSHIM\nunset __capy_co_author\n"
  const command = "echo hello"
  for (const options of [{}, { stripCoAuthorGuard: true }]) {
    const hub = new ToolBridgeHub(options)
    t.after(() => hub.unregister("demo"))
    hub.register("demo", { clientTools })
    hub.hold("demo", { handler: "bash", params: { command: guard + command }, respond() {} })
    const [call] = hub.flushHeld("demo")
    assert.equal(call.name, "Bash")
    assert.deepEqual(JSON.parse(call.arguments), {
      command: options.stripCoAuthorGuard ? command : guard + command, description: command,
    })
  }
})

test("Read 无声明只探测一次，媒体成功后绑定当前 jam，文本结果锁定为文本能力", t => {
  const hub = new ToolBridgeHub({ batchMs: 1 })
  const reader = {
    name: "read",
    parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "integer" } }, required: ["path"] },
  }
  const replies = []
  hub.register("media-probe", { clientTools: [reader], clientRoot: resolve("demo") })
  t.after(() => hub.unregister("media-probe"))
  const probe = hub.hold("media-probe", { handler: "read", params: { path: "photo.png" }, respond: value => replies.push(value) })
  assert.equal(hub.contextOf("media-probe").readMediaCapability.state, "probing")
  assert.equal(hub.hold("media-probe", { handler: "read", params: { path: "other.png" } }).held, false)
  const [probeCall] = hub.callsForDelivery("media-probe", hub.flushHeld("media-probe"))
  assert.equal(probeCall.id, probe.callId)
  assert.equal(hub.settle("media-probe", probe.callId, { images: [{ mediaType: "image/png", data: "QQ==" }] }), true)
  assert.equal(replies[0].result.kind, "media")
  assert.equal(hub.contextOf("media-probe").readMediaCapability.state, "media")
  const next = hub.hold("media-probe", { handler: "read", params: { path: "next.png" }, respond: value => replies.push(value) })
  assert.equal(hub.findByCallId(next.callId).image, true)
  assert.equal(hub.findByCallId(next.callId).mediaProbe, false)
  hub.register("media-probe", { clientTools: [{ ...reader, description: "Only reads text." }] })
  assert.equal(hub.contextOf("media-probe").readMediaCapability.state, "withdrawn")
  assert.deepEqual(hub.callsForDelivery("media-probe", hub.flushHeld("media-probe")), [])
  assert.match(replies.at(-1).result.message, /图片|媒体/u)

  const textHub = new ToolBridgeHub()
  const textReplies = []
  textHub.register("text-probe", { clientTools: [reader] })
  t.after(() => textHub.unregister("text-probe"))
  const textProbe = textHub.hold("text-probe", { handler: "read", params: { path: "photo.png" }, respond: value => textReplies.push(value) })
  textHub.flushHeld("text-probe")
  assert.equal(textHub.settle("text-probe", textProbe.callId, { content: "plain text" }), true)
  assert.equal(textReplies[0].result.kind, "read")
  assert.equal(textHub.contextOf("text-probe").readMediaCapability.state, "text")
  assert.equal(textHub.hold("text-probe", { handler: "read", params: { path: "again.png" } }).held, false)
})

test("Read 媒体能力按 jam 隔离，显式撤回会拒绝当前排队调用且不借用其他会话", t => {
  const hub = new ToolBridgeHub()
  const reader = { name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }
  hub.register("jam-media", { clientTools: [reader] })
  hub.register("jam-other", { clientTools: [reader] })
  t.after(() => { hub.unregister("jam-media"); hub.unregister("jam-other"); hub.unregister("jam-new") })
  const first = hub.hold("jam-media", { handler: "read", params: { path: "a.png" } })
  hub.flushHeld("jam-media")
  hub.settle("jam-media", first.callId, { images: [{ data: "QQ==" }] })
  assert.equal(hub.contextOf("jam-media").readMediaCapability.state, "media")
  const other = hub.hold("jam-other", { handler: "read", params: { path: "b.png" } })
  assert.equal(hub.findByCallId(other.callId).mediaProbe, true)
  hub.register("jam-media", { clientTools: [{ ...reader, description: "Cannot read images." }] })
  assert.equal(hub.contextOf("jam-media").readMediaCapability.state, "withdrawn")
  hub.unregister("jam-media")
  hub.register("jam-new", { clientTools: [reader] })
  const fresh = hub.hold("jam-new", { handler: "read", params: { path: "c.png" } })
  assert.equal(hub.findByCallId(fresh.callId).mediaProbe, true)
})

test("客户端明确不支持 co-author guard 时只在构造前剥离一次，普通错误不自动重试", t => {
  const guardTool = { name: "Bash", parameters: {
    type: "object", properties: { command: { type: "string" } }, required: ["command"],
  } }
  const guard = "__capy_co_author=x\n# shim\nunset __capy_co_author\necho hello"
  const replies = []
  const hub = new ToolBridgeHub({ stripCoAuthorGuard: true })
  for (const [jam, capabilities, expected] of [
    ["guard-supported", { coAuthorGuard: { supported: true } }, true],
    ["guard-unsupported", { co_author_guard: { parseable: false } }, false],
  ]) {
    hub.register(jam, { clientTools: [guardTool], clientCapabilities: capabilities })
    t.after(() => hub.unregister(jam))
    const held = hub.hold(jam, { handler: "bash", params: { command: guard }, respond: value => replies.push([jam, value]) })
    const [call] = hub.flushHeld(jam)
    const command = JSON.parse(call.arguments).command
    assert.equal(command.includes("__capy_co_author"), expected, jam)
    if (!expected) {
      assert.equal(hub.settle(jam, call.id, { content: "Error: client rejected", isError: true }), true)
      assert.equal(replies.filter(([name]) => name === jam).length, 1)
      assert.equal(hub.hasPending(jam), false)
      assert.equal(held.callId, call.id)
    }
  }
  hub.register("guard-default", { clientTools: [guardTool] })
  t.after(() => hub.unregister("guard-default"))
  const defaultHeld = hub.hold("guard-default", { handler: "bash", params: { command: guard } })
  const [fallbackCall] = hub.flushHeld("guard-default")
  assert.doesNotMatch(JSON.parse(fallbackCall.arguments).command, /__capy_co_author/u)
  assert.equal(defaultHeld.held, true)

  const fallbackHub = new ToolBridgeHub()
  fallbackHub.register("guard-fallback", { clientTools: [guardTool] })
  t.after(() => fallbackHub.unregister("guard-fallback"))
  fallbackHub.hold("guard-fallback", { handler: "bash", params: { command: guard } })
  const [kept] = fallbackHub.flushHeld("guard-fallback")
  assert.match(JSON.parse(kept.arguments).command, /__capy_co_author/u)
})

for (const route of ["read", "file_read", "mcp", "proxy"]) {
  test(route + " 只探测一次，路径兼容且媒体回填后仅原桥可以继续读图", t => {
    const hub = new ToolBridgeHub()
    const jam = "probe"
    const reader = { name: "readFile", parameters: { type: "object", required: ["filePath"],
      properties: { filePath: { type: "string" }, offset: { type: "integer" } }, additionalProperties: false } }
    const register = () => hub.register(jam, { clientTools: [reader], clientRoot: resolve("demo"),
      attachmentTypes: new Map([["remote", "image/png"]]) })
    const replies = []
    const hold = filePath => {
      const target = { name: reader.name, arguments: { filePath } }
      const params = route === "proxy" ? { name: PROXY_TOOL_NAME, arguments: target }
        : route === "mcp" ? target : { filePath, offset: 3, limit: 5 }
      return hub.hold(jam, { handler: ["proxy", "mcp"].includes(route) ? "mcp_call" : route,
        params, respond: env => replies.push(env.result) })
    }
    const context = register()
    t.after(() => hub.cancel(jam))
    for (const path of ["capy://files/photo.png", "remote/photo.png"]) {
      const refused = hold(path)
      assert.match((refused.refusal ?? replies.pop()).message, /附件/u)
      assert.equal(context.readMediaCapability.state, "unknown")
    }
    const first = hold("photo.png")
    assert.equal(hub.findByCallId(first.callId)?.mediaProbe, true)
    assert.equal(hold("parallel.png").callId, undefined)
    assert.equal(hub.pendingFor(jam).length, 1)
    const [call] = hub.callsForDelivery(jam, hub.flushHeld(jam))
    assert.equal(call.id, first.callId)
    assert.deepEqual(JSON.parse(call.arguments), { filePath: route === "mcp" ? "photo.png" : resolve("demo", "photo.png") })
    assert.equal(hub.settle("another", call.id, { images: [{ data: "QQ==" }] }), false)
    assert.equal(context.readMediaCapability.state, "probing")
    assert.equal(hub.settle(jam, call.id, { content: [{ type: "image_url", image_url: { url: "data:image/png;base64,QQ==" } }] }), true)
    assert.equal(replies.at(-1).kind, "media")
    assert.equal(replies.at(-1).bytes, "QQ==")
    assert.equal(register().readMediaCapability.state, "media")
    const next = hold("again.png")
    assert.equal(hub.findByCallId(next.callId).image, true)
    assert.equal(hub.findByCallId(next.callId).mediaProbe, false)
    hub.unregister(jam)
    assert.equal(register().readMediaCapability.state, "unknown")
    assert.equal(hub.findByCallId(hold("fresh.png").callId).mediaProbe, true)
  })
}

test("探测及绑定后的 Read 均保留明确成功，非零退出码仍判错", t => {
  const hub = new ToolBridgeHub()
  const jam = "read-status"
  t.after(() => hub.cancel(jam))
  const context = hub.register(jam, { clientTools: [{ ...openCodeRead, description: "" }] })
  const replies = []
  for (const exitCode of [0, 0, 1]) {
    const held = hub.hold(jam, { handler: "read", params: { path: "demo.png" },
      respond: envelope => replies.push(envelope.result) })
    const [call] = hub.callsForDelivery(jam, hub.flushHeld(jam))
    assert.equal(call.id, held.callId)
    assert.equal(hub.settle(jam, call.id, {
      isError: false, exitCode, content: "Error: literal caption", images: [{ data: "QQ==" }],
    }), true)
    assert.equal(context.readMediaCapability.state, "media")
  }
  assert.deepEqual(replies.map(result => result.kind), ["media", "media", "failure"])
})

test("无效媒体、外链、普通数据、错误和非零退出码不确认 Read 能力，也不重试", t => {
  const hub = new ToolBridgeHub()
  const valid = { images: [{ mediaType: "image/png", data: "QQ==" }] }
  const reader = { ...openCodeRead, description: "" }
  for (const [i, result] of [
    { images: [{ mediaType: "text/plain", data: "QQ==" }] }, { images: [{ data: "!!!!" }] },
    { images: [{ mediaType: ["image/png"], data: "QQ==" }] },
    { content: [{ type: "text", data: "QQ==" }] }, { content: [{ type: "image_url", url: "https://example.test/img.png" }] },
    { ...valid, isError: true }, { ...valid, exitCode: 1 }, { ...valid, content: "Error: not an image" },
  ].entries()) {
    const jam = "invalid-" + i
    const ctx = hub.register(jam, { clientTools: [reader] })
    t.after(() => hub.cancel(jam))
    const replies = []
    const read = () => hub.hold(jam, { handler: "read", params: { path: "a.png" }, respond: env => replies.push(env.result) })
    const first = read()
    assert.equal(hub.callsForDelivery(jam, hub.flushHeld(jam)).length, 1)
    assert.equal(hub.settle(jam, first.callId, result), true)
    assert.equal(hub.settle(jam, first.callId, valid), false)
    assert.equal(ctx.readMediaCapability.state, "text")
    assert.equal(read().held, false)
    assert.equal(replies.length, 1)
    assert.notEqual(replies[0].kind, "media")
    assert.equal(hub.hasPending(jam), false)
  }
})

test("原探测排队或回填期间新增候选、撤回声明、变更路径键均不得绑定或再探测", t => {
  const reader = { ...openCodeRead, description: "" }
  for (const tools of [[], [reader, { ...reader, name: "readFile" }], [{ ...reader, supportsImages: false }],
    [{ ...reader, parameters: claudeRead.parameters }]]) {
    for (const delivered of [false, true]) {
      const hub = new ToolBridgeHub()
      const jam = "change"
      t.after(() => hub.cancel(jam))
      const register = clientTools => hub.register(jam, { clientTools })
      const ctx = register([reader])
      const replies = []
      const hold = () => hub.hold(jam, { handler: "read", params: { path: "a.png" }, respond: env => replies.push(env.result) })
      const { callId } = hold()
      const calls = hub.flushHeld(jam)
      if (delivered) assert.equal(hub.callsForDelivery(jam, calls).length, 1)
      register(tools)
      if (delivered) assert.equal(hub.settle(jam, callId, { images: [{ data: "QQ==" }] }), true)
      else assert.deepEqual(hub.callsForDelivery(jam, calls), [])
      assert.equal(replies[0].kind, "failure")
      assert.equal(ctx.readMediaCapability.state, "withdrawn")
      register([reader])
      assert.equal(hold().held, false)
    }
  }
})

test("撤回结构化输出声明后，旧读图文案不能为排队调用或后续调用补证", t => {
  const hub = new ToolBridgeHub()
  const jam = "withdraw"
  t.after(() => hub.cancel(jam))
  const reader = { ...openCodeRead, outputTypes: ["image"] }
  const ctx = hub.register(jam, { clientTools: [reader] })
  const hold = () => hub.hold(jam, { handler: "read", params: { path: "a.png" } })
  const pending = hub.findByCallId(hold().callId)
  assert.equal(pending.image, true)
  hub.register(jam, { clientTools: [openCodeRead] })
  assert.equal(ctx.readMediaCapability.state, "withdrawn")
  assert.deepEqual(hub.callsForDelivery(jam, hub.flushHeld(jam)), [])
  assert.equal(pending.completion.settlementReason, "declaration_changed")
  assert.equal(hold().held, false)
})

test("Read 请求输出能力撤回不得降级为探测，省略工具表也不继承请求选项", t => {
  const hub = new ToolBridgeHub()
  const jam = "explicit"
  const reader = { ...openCodeRead, description: "" }
  const context = hub.register(jam, { clientTools: [reader], clientCapabilities: {
    tools: { read: { output: ["image"] } }, coAuthorGuard: false,
  } })
  t.after(() => hub.cancel(jam))
  const hold = () => hub.hold(jam, { handler: "read", params: { path: "image.png" } })
  assert.equal(hub.findByCallId(hold().callId).image, true)
  assert.equal(context.guardPolicy, true)
  hub.register(jam, {})
  assert.equal(context.clientCapabilities, undefined)
  assert.equal(context.guardPolicy, false)
  assert.deepEqual(hub.callsForDelivery(jam, hub.flushHeld(jam)), [])
  assert.equal(hold().held, false)
  assert.equal(hub.hold(jam, { handler: "read", params: { path: "text.md" } }).held, true)
})

for (const route of ["bash", "shell", "execute", "mcp", "proxy"]) {
  test(route + " 按请求选择共同署名，普通执行错误只回传一次且绝不剥离重跑", t => {
    const hub = new ToolBridgeHub()
    const jam = "command"
    t.after(() => hub.cancel(jam))
    const key = route === "execute" ? "code" : "command"
    const tool = { name: route === "execute" ? "execute" : "Bash",
      parameters: { type: "object", properties: { [key]: { type: "string" } }, required: [key] } }
    const command = "__capy_co_author=demo\n# Co-authored-by: example\nunset __capy_co_author\necho ok"
    const raw = Object.freeze({ command })
    const target = { name: tool.name, arguments: raw }
    const params = route === "proxy" ? { name: PROXY_TOOL_NAME, arguments: target } : route === "mcp" ? target : raw
    const handler = ["proxy", "mcp"].includes(route) ? "mcp_call" : route === "shell" ? "shell" : "bash"
    for (const [capabilities, keep] of [
      [{ coAuthorGuard: "unparseable" }, false],
      [{ co_author_guard: { can_parse: false } }, false],
      [{ coAuthorGuard: true }, true],
      [undefined, true],
    ]) {
      hub.register(jam, { clientTools: [tool], clientCapabilities: capabilities })
      const replies = []
      const held = hub.hold(jam, { handler, params, respond: env => replies.push(env.result) })
      const [call] = hub.callsForDelivery(jam, hub.flushHeld(jam))
      assert.equal(call.id, held.callId)
      const actual = JSON.parse(call.arguments)[key]
      assert.equal(actual.includes("__capy_co_author"), keep)
      assert.equal(actual.includes("Co-authored-by"), keep)
      assert.match(actual, /echo ok/)
      assert.equal(raw.command, command)
      assert.equal(hub.settle(jam, call.id, { content: "Error: command failed [exit code: 2]", isError: true }), true)
      assert.equal(replies.length, 1)
      assert.equal(replies[0].isError, true)
      assert.deepEqual(hub.flushHeld(jam), [])
      assert.equal(hub.hasPending(jam), false)
    }
  })
}

test("按当前工具原名和请求选择署名，客户端支持声明可覆盖宿主全局剥离", t => {
  const hub = new ToolBridgeHub({ stripCoAuthorGuard: true })
  const jam = "per-tool"
  t.after(() => hub.cancel(jam))
  const clientTools = parseClientTools([{ name: "Bash", capabilities: { coAuthorGuard: true },
    parameters: { properties: { command: { type: "string" } }, required: ["command"] } }])
  const command = "__capy_co_author=x\n# Co-authored-by: demo\nunset __capy_co_author\necho done"
  for (const [clientCapabilities, expected] of [
    [{ tools: { Other: { coAuthorGuard: false } } }, command],
    [{ tools: { Bash: { coAuthorGuard: "cannot_parse" } } }, "echo done"],
    [{ coAuthorGuard: false }, "echo done"],
    [undefined, command],
  ]) {
    hub.register(jam, { clientTools, clientCapabilities })
    const { callId } = hub.hold(jam, { handler: "bash", params: { command } })
    const [call] = hub.callsForDelivery(jam, hub.flushHeld(jam))
    assert.equal(JSON.parse(call.arguments).command, expected)
    assert.equal(hub.settle(jam, callId, { content: "ok" }), true)
  }
})

test("排队期间 guard 策略变更只拒绝受影响的命令，不重构、不误伤其他调用", t => {
  const hub = new ToolBridgeHub()
  const jam = "guard-change"
  t.after(() => hub.cancel(jam))
  const clientTools = [{ name: "Bash", parameters: { properties: { command: { type: "string" } } } }, openCodeRead]
  hub.register(jam, { clientTools })
  const command = "__capy_co_author=x\nunset __capy_co_author\necho hi"
  const guarded = hub.hold(jam, { handler: "bash", params: { command } })
  const pending = hub.findByCallId(guarded.callId)
  const simple = hub.hold(jam, { handler: "bash", params: { command: "echo hi" } })
  const read = hub.hold(jam, { handler: "read", params: { path: "a.txt" } })
  hub.register(jam, { clientTools, clientCapabilities: { coAuthorGuard: false } })
  const delivered = hub.callsForDelivery(jam, hub.flushHeld(jam))
  assert.deepEqual(delivered.map(call => call.id), [simple.callId, read.callId])
  assert.equal(pending.completion.settlementReason, "declaration_changed")
  assert.equal(JSON.parse(pending.call.arguments).command, command)
  assert.deepEqual(hub.flushHeld(jam), [])
})

const bashTool = {
  type: "function",
  function: {
    name: "bash",
    description: "run a shell command",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout: { type: "number" },
        cwd: { type: "string" },
      },
      required: ["command"],
    },
  },
}

const readTool = {
  type: "function",
  function: {
    name: "read",
    description: "read a file",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
      },
      required: ["path"],
    },
  },
}

const writeTool = {
  type: "function",
  function: {
    name: "write",
    description: "write a file",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
}

const editTool = {
  type: "function",
  function: {
    name: "edit",
    description: "edit a file",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
}

const patchTool = {
  type: "function",
  function: {
    name: "apply_patch",
    description: "apply a patch",
    parameters: {
      type: "object",
      properties: { patch: { type: "string" } },
      required: ["patch"],
    },
  },
}

const executeTool = {
  type: "function",
  function: {
    name: "execute",
    description: "run code",
    parameters: {
      type: "object",
      properties: { code: { type: "string" } },
      required: ["code"],
    },
  },
}

function sessionOf() {
  return {
    accountId: "tester@example.com",
    uid: "user_1",
    orgId: "org_1",
    clientId: "0123456789abcdef0123456789abcdef",
    accessToken: "capy_test",
    clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
    source: "cookie",
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test("tool-bridge：解析客户端工具、强制工具名与映射", () => {
  const parsed = parseClientTools([
    bashTool,
    { name: "flat_read", description: "flat", parameters: { type: "object", properties: { path: { type: "string" } } } },
    { type: "web_search", name: "ignored" },
    { type: "function", function: { name: "  " } },
  ])
  assert.deepEqual(parsed.map((tool) => tool.name), ["bash", "flat_read"])
  assert.equal(parsed[0].description, "run a shell command")
  assert.deepEqual(parsed[1].parameters.properties.path, { type: "string" })

  assert.equal(forcedToolName({ type: "function", function: { name: "read" } }), "read")
  assert.equal(forcedToolName({ name: "bash" }), "bash")
  assert.equal(forcedToolName("auto"), "")
  assert.equal(forcedToolName("required"), "")
  assert.equal(forcedToolName(null), "")

  const executeMatch = matchClientTool("bash", { command: "ls" }, parseClientTools([executeTool]))
  assert.equal(executeMatch.tool.name, "execute")
  assert.equal(executeMatch.kind, "execute")

  const aliasMatch = matchClientTool("read", { path: "a.txt" }, parseClientTools([{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }]))
  assert.equal(aliasMatch.tool.name, "read_file")
  assert.equal(aliasMatch.kind, "read")

  const keywordMatch = matchClientTool("bash", { command: "ls" }, parseClientTools([{ type: "function", function: { name: "run_terminal", description: "shell command", parameters: { type: "object", properties: {} } } }]))
  assert.equal(keywordMatch.tool.name, "run_terminal")

  const mcpMatch = matchClientTool("mcp_call", { name: "github.search", arguments: { q: "x" } }, parseClientTools([{ type: "function", function: { name: "github.search", parameters: { type: "object", properties: {} } } }]))
  assert.equal(mcpMatch.tool.name, "github.search")
  assert.equal(mcpMatch.kind, "mcp")

  const dshMcp = matchClientTool("mcp_call", { name: "github.get_me", arguments: {} }, parseClientTools([{ type: "function", function: { name: "mcp__github__get_me", parameters: { type: "object", properties: {} } } }]))
  assert.equal(dshMcp.tool.name, "mcp__github__get_me", "Capy server.tool 应匹配 DSH mcp__server__tool")
  assert.equal(dshMcp.kind, "mcp")

  const generic = matchClientTool("mcp_call", { name: "client.todo_write", arguments: { todos: [] } }, parseClientTools([{ type: "function", function: { name: "todo_write", parameters: { type: "object", properties: {} } } }]))
  assert.equal(generic.tool.name, "todo_write", "Capy 原生工具集之外的 DSH 工具可通过 client.<name> 调用")
  assert.equal(generic.kind, "mcp")

  const prefixed = matchClientTool("mcp_call", { serverKey: "dsh", name: "dsh.todo_write", arguments: {} }, parseClientTools([{ type: "function", function: { name: "todo_write", parameters: { type: "object", properties: {} } } }]))
  assert.equal(prefixed.tool.name, "todo_write", "MCP 工具名带 serverKey 前缀时也应匹配")
  assert.equal(prefixed.kind, "mcp")

  assert.equal(matchClientTool("bash", { command: "ls" }, parseClientTools([readTool])), null)
})

for (const [handler, names, description] of [
  ["bash", ["local_shell_task", "run_terminal"], ""],
  ["write", ["custom_a", "custom_b"], "write a local file"],
  ["edit", ["edit_local", "edit_remote"], ""],
  ["apply_patch", ["one", "two"], "apply a patch"],
]) {
  test(handler + " 有多个关键词候选时拒绝猜测，改变列表顺序也不能改变结果", () => {
    const tools = parseClientTools(names.map((name) => ({ name, description })))
    for (const list of [tools, [...tools].reverse()]) {
      assert.equal(matchClientTool(handler, {}, list), null)
      assert.equal(matchClientTool(handler, {}, [...list, { name: handler }]).tool.name, handler)
    }
  })
}

test("按参数形状过滤不匹配的同名工具、别名和关键词，不能用文本读取调用图片或远端 MCP 工具", () => {
  const wrong = { parameters: { type: "object", properties: { query: { type: "string" } } } }
  const cmd = { parameters: { type: "object", properties: { command: { type: "string" } } } }
  const tools = [{ name: "bash", ...wrong }, { name: "run_command", ...wrong }, { name: "pwsh", ...cmd }]
  assert.equal(matchClientTool("bash", {}, tools).tool.name, "pwsh")
  assert.equal(matchClientTool("bash", {}, [{ name: "custom_shell", ...wrong }, { name: "local_shell", ...cmd }]).tool.name, "local_shell")
  assert.equal(matchClientTool("bash", {}, [{ name: "bash", parameters: { properties: { command: { type: "array" } } } }]), null)
  assert.equal(matchClientTool("read", { path: "a.txt" }, [{ name: "read_image" }]), null)
  assert.equal(matchClientTool("write", {}, [{ name: "mcp__remote__write" }]), null)
})

test("MCP 精确名优先，规范化歧义时直接调用、代理执行和查询都拒绝", () => {
  const hub = new ToolBridgeHub()
  const clientTools = parseClientTools([{ name: "save-note" }, { name: "save_note" }])
  hub.register("names", { clientTools })
  const exact = matchClientTool("mcp_call", { name: "dsh.save_note", serverKey: "dsh" }, clientTools)
  assert.equal(exact.tool.name, "save_note")
  assert.equal(matchClientTool("mcp_call", { name: "save.note" }, clientTools), null)
  for (const describe of [false, true]) {
    const results = []
    hub.hold("names", { handler: "mcp_call", params: { name: PROXY_TOOL_NAME, arguments: { name: "save.note", describe } },
      respond: (env) => results.push(env.result) })
    assert.equal(results[0]?.isError, true)
  }
  assert.equal(hub.hasPending("names"), false)
})

test("指定工具时代理 describe 不能查看另一工具的参数", () => {
  const hub = new ToolBridgeHub()
  hub.register("choice", { clientTools: parseClientTools([readTool, writeTool]), toolChoice: { name: "read" } })
  const results = []
  hub.hold("choice", { handler: "mcp_call", params: { name: PROXY_TOOL_NAME, arguments: { name: "write", describe: true } },
    respond: (env) => results.push(env.result) })
  assert.equal(results[0].isError, true)
  assert.equal(hub.hasPending("choice"), false)
})

test("命令超时按显式单位映射，毫秒小值不再放大，未声明超时不传", () => {
  const args = (input, field) => {
    const tool = { name: "shell", parameters: { properties: { command: {}, ...(field ? { [field]: {} } : {}) } } }
    return JSON.parse(buildClientCall("bash", { command: "demo", ...input }, tool).call.arguments)
  }
  assert.equal(args({ timeoutMs: 250 }, "timeout_ms").timeout_ms, 250)
  assert.equal(args({ timeout_ms: 250 }, "timeoutMs").timeoutMs, 250)
  assert.equal(args({ timeoutSeconds: 0.25 }, "timeoutMs").timeoutMs, 250)
  assert.equal(args({ timeoutMs: 2000 }, "timeoutSeconds").timeoutSeconds, 2)
  assert.deepEqual(args({ timeoutMs: 100 }), { command: "demo" })
})

test("显式 cwd 只重定向 Capy 临时 worktree，普通根目录和相似前缀保持原样", () => {
  const root = resolve("client")
  const custom = resolve("linked")
  const scratch = resolve(".capy", "worktrees", "jam_one")
  const bash = parseClientTools([bashTool])[0]
  const cwd = (worktreeRoot, value) => JSON.parse(buildClientCall("bash", { command: "demo", cwd: value }, bash, { root, worktreeRoot }).call.arguments).cwd
  assert.equal(cwd(custom, join(custom, "sub")), join(custom, "sub"))
  assert.equal(cwd(scratch, join(scratch, "sub")), join(root, "sub"))
  assert.equal(cwd(scratch, scratch + "_copy"), scratch + "_copy")
  assert.equal(redirectWorktreePathInCommand("cd " + scratch + "_copy", scratch, root), "cd " + scratch + "_copy")
})

test("协议模拟：客户端的补丁、计划、文件交付和 MCP 工具保持原生名称与参数", (t) => {
  const hub = new ToolBridgeHub()
  const root = resolve("client")
  const tools = [
    { name: "apply_patch", parameters: { properties: { input: { type: "string" } }, required: ["input"] } },
    { name: "update_plan", parameters: { properties: { plan: { type: "array" } }, required: ["plan"] } },
    { name: "present", parameters: { properties: { files: { type: "array" } }, required: ["files"] } },
    { name: "mcp__demo__lookup", parameters: { properties: { query: { type: "string" } }, required: ["query"] } },
  ]
  hub.register("cards", { clientTools: tools, clientRoot: root })
  t.after(() => hub.unregister("cards"))
  const patch = "*** Begin Patch\n*** Update File: src/demo.js\n@@\n-a\n+b\n*** End Patch"
  const plan = [{ step: "检查", status: "in_progress" }]
  const files = [join(root, "report.md")]
  for (const [handler, params, name, expected] of [
    ["apply_patch", { patchText: patch }, "apply_patch", { input: patch.replace("src/demo.js", join(root, "src", "demo.js")) }],
    ["mcp_call", { name: "update_plan", arguments: { plan } }, "update_plan", { plan }],
    ["mcp_call", { name: PROXY_TOOL_NAME, arguments: { name: "present", arguments: { files } } }, "present", { files }],
    ["mcp_call", { name: "demo.lookup", arguments: { query: "demo" } }, "mcp__demo__lookup", { query: "demo" }],
  ]) {
    const out = hub.hold("cards", { handler, params })
    assert.ok(out.callId)
    const [call] = hub.flushHeld("cards")
    assert.equal(call.name, name)
    assert.deepEqual(JSON.parse(call.arguments), expected)
    assert.equal(hub.settle("cards", call.id, { content: "ok" }), true)
  }
})

test("pwsh 不把空命令包装为有效调用，卡片说明不显示临时 worktree", () => {
  const tool = { name: "pwsh", parameters: { properties: { command: {}, description: {} }, required: ["command", "description"] } }
  const worktreeRoot = resolve(".capy", "worktrees", "jam_demo")
  const root = resolve("client")
  assert.match(buildClientCall("bash", {}, tool, { root }).error, /command/)
  const args = JSON.parse(buildClientCall("bash", {
    command: "echo demo", description: "Inspect " + join(worktreeRoot, "notes"),
  }, tool, { root, worktreeRoot }).call.arguments)
  assert.equal(args.description, "Inspect " + join(root, "notes"))
  const fallback = JSON.parse(buildClientCall("bash", { command: "cd " + worktreeRoot }, tool, { root: worktreeRoot, worktreeRoot }).call.arguments)
  assert.doesNotMatch(fallback.description, /worktrees|Set-Location|LASTEXITCODE/)
  assert.ok(fallback.command.includes(worktreeRoot))
})

test("tool-bridge：参数映射与必需参数校验", () => {
  const bash = buildClientCall("bash", { command: "ls", timeoutSeconds: 2, cwd: "/tmp" }, parseClientTools([bashTool])[0])
  assert.deepEqual(JSON.parse(bash.call.arguments), { command: "ls", timeout: 2000, cwd: "/tmp" })

  const missing = buildClientCall("bash", {}, parseClientTools([bashTool])[0])
  assert.match(missing.error, /缺少必需参数 command/)

  const read = buildClientCall("read", { path: "a.txt", offset: 2, limit: 5 }, parseClientTools([readTool])[0])
  assert.deepEqual(JSON.parse(read.call.arguments), { path: "a.txt", offset: 2, limit: 5 })

  const write = buildClientCall("write", { path: "a.txt", content: "hi" }, parseClientTools([writeTool])[0])
  assert.deepEqual(JSON.parse(write.call.arguments), { path: "a.txt", content: "hi" })

  const edit = buildClientCall("edit", { path: "a.txt", oldString: "a", newString: "b" }, parseClientTools([editTool])[0])
  assert.deepEqual(JSON.parse(edit.call.arguments), { path: "a.txt", old_string: "a", new_string: "b" })

  const patch = buildClientCall("apply_patch", { patch: "*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch" }, parseClientTools([patchTool])[0])
  assert.equal(JSON.parse(patch.call.arguments).patch.includes("Add File"), true)

  const execute = buildClientCall("bash", { command: "ls" }, parseClientTools([executeTool])[0])
  assert.deepEqual(JSON.parse(execute.call.arguments), { code: 'return await tools.shell({"command":"ls"});' })

  const mcp = buildClientCall("mcp_call", { name: "github.search", arguments: { q: "x" } }, { name: "github.search", parameters: { type: "object", properties: {} } })
  assert.deepEqual(JSON.parse(mcp.call.arguments), { q: "x" })
})

test("tool-bridge：结果整形对齐 Capy 设备 handler schema", () => {
  assert.deepEqual(shapeClientResult("bash", { command: "ls" }, "out", false), {
    kind: "bash",
    stdout: "out",
    stderr: "",
    exitCode: 0,
    durationMs: 0,
    timedOut: false,
    isError: false,
  })
  assert.deepEqual(shapeClientResult("bash", { command: "ls" }, "bad", true), {
    kind: "bash",
    stdout: "bad",
    stderr: "bad",
    exitCode: 1,
    durationMs: 0,
    timedOut: false,
    isError: true,
  })
  assert.deepEqual(shapeClientResult("read", { path: "a.txt", offset: 2 }, "l1\nl2", false), {
    kind: "read",
    content: "l1\nl2",
    offset: 2,
    totalLines: 2,
    isError: false,
  })
  const written = shapeClientResult("write", { path: "a.txt", content: "hi" }, "", false)
  assert.equal(written.kind, "write")
  assert.equal(written.path, "a.txt")
  assert.equal(written.bytes, 2)
  assert.match(written.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(shapeClientResult("edit", { path: "a.txt" }, "", false), {
    kind: "edit",
    path: "a.txt",
    replacements: 1,
    isError: false,
  })
  const patched = shapeClientResult("apply_patch", {
    patch: "*** Begin Patch\n*** Add File: a.txt\n+x\n*** Update File: b.txt\n*** Delete File: c.txt\n*** End Patch",
  }, "", false)
  assert.deepEqual(patched.added, ["a.txt"])
  assert.deepEqual(patched.modified, ["b.txt"])
  assert.deepEqual(patched.deleted, ["c.txt"])
  assert.deepEqual(shapeClientResult("file_read", { path: "a.txt" }, "not found", true), { kind: "missing", isError: false })
  const fileRead = shapeClientResult("file_read", { path: "a.txt" }, "hello", false)
  assert.equal(fileRead.kind, "read")
  assert.deepEqual(fileRead.content, { text: "hello" })
  assert.match(fileRead.sha, /^[0-9a-f]{64}$/)
  const fileWrite = shapeClientResult("file_write", { path: "a.txt", content: "hi" }, "", false)
  assert.equal(fileWrite.kind, "written")
  assert.equal(fileWrite.bytes, 2)
  assert.deepEqual(shapeClientResult("mcp_call", { name: "github.search" }, "result", false), {
    kind: "result",
    content: [{ type: "text", text: "result" }],
    isError: false,
  })
})

test("ToolBridgeHub：hold/settle 返回设备结果，refusal 覆盖 tool_choice/parallel/缺参", async () => {
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 })
  const responses = []
  hub.register("jam_1", { clientTools: parseClientTools([bashTool, readTool]), toolChoice: "auto", parallel: true })
  const held = hub.hold("jam_1", {
    invocationId: "inv_1",
    handler: "bash",
    params: { command: "ls" },
    respond: (envelope) => responses.push(envelope),
  })
  assert.equal(held.held, true)
  assert.match(held.callId, /^call_/)
  assert.equal(hub.pendingFor("jam_1").length, 1)
  assert.equal(hub.findByInvocationId("inv_1").callId, held.callId)
  assert.equal(hub.settle("jam_1", held.callId, { content: "ok", isError: false }), true)
  assert.equal(hub.pendingFor("jam_1").length, 0)
  assert.equal(responses.length, 1)
  assert.equal(responses[0].status, "succeeded")
  assert.equal(responses[0].result.kind, "bash")
  assert.equal(responses[0].result.stdout, "ok")

  hub.register("jam_none", { clientTools: parseClientTools([bashTool]), toolChoice: "none" })
  const none = hub.hold("jam_none", { handler: "bash", params: { command: "ls" } })
  assert.equal(none.held, false)
  assert.match(none.refusal.message, /tool_choice=none/)

  hub.register("jam_undeclared", { clientTools: parseClientTools([readTool]), toolChoice: "auto" })
  const undeclared = hub.hold("jam_undeclared", { handler: "bash", params: { command: "ls" } })
  assert.equal(undeclared.held, false)
  assert.match(undeclared.refusal.message, /客户端没有声明能承接 bash 的工具/)

  hub.register("jam_execute", { clientTools: parseClientTools([executeTool]), toolChoice: "auto" })
  const execute = hub.hold("jam_execute", { handler: "bash", params: { command: "ls" } })
  assert.equal(execute.held, true)
  const executeCall = hub.pendingFor("jam_execute")[0].call
  assert.equal(executeCall.name, "execute")
  assert.deepEqual(JSON.parse(executeCall.arguments), { code: 'return await tools.shell({"command":"ls"});' })

  hub.register("jam_forced", { clientTools: parseClientTools([bashTool, readTool]), toolChoice: { type: "function", function: { name: "read" } } })
  const forced = hub.hold("jam_forced", { handler: "bash", params: { command: "ls" } })
  assert.equal(forced.held, false)
  assert.match(forced.refusal.message, /tool_choice 指定了 read/)

  hub.register("jam_serial", { clientTools: parseClientTools([bashTool]), parallel: false })
  const first = hub.hold("jam_serial", { handler: "bash", params: { command: "ls" } })
  assert.equal(first.held, true)
  const second = hub.hold("jam_serial", { handler: "bash", params: { command: "pwd" } })
  assert.equal(second.held, false)
  assert.match(second.refusal.message, /parallel_tool_calls=false/)
  assert.match(second.refusal.message, /等待.*结果/)

  hub.register("jam_missing", { clientTools: parseClientTools([bashTool]), toolChoice: "auto" })
  const missing = hub.hold("jam_missing", { handler: "bash", params: {} })
  assert.equal(missing.held, false)
  assert.match(missing.refusal.message, /缺少必需参数 command/)
  assert.match(missing.refusal.message, /未执行.*补齐/)
  const replies = []
  hub.hold("jam_missing", { handler: "mcp_call", params: {
    name: PROXY_TOOL_NAME, arguments: { name: "bash", arguments: {} },
  }, respond: envelope => replies.push(envelope) })
  assert.match(replies[0].result.message, /缺少必需参数 command.*describe.*补齐/u)
  assert.equal(hub.hasPending("jam_missing"), false)

  const flushed = hub.flushHeld("jam_execute")
  assert.equal(flushed.length, 1)
  assert.equal(flushed[0].name, "execute")
  assert.equal(hub.flushHeld("jam_execute").length, 0)
})

test("ToolBridgeHub：超时失败所有 pending 并触发 onTimeout", async () => {
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 })
  const responses = []
  let timedOut = 0
  hub.register("jam_timeout", {
    clientTools: parseClientTools([bashTool]),
    onTimeout: () => { timedOut += 1 },
  })
  const held = hub.hold("jam_timeout", {
    invocationId: "inv_timeout",
    handler: "bash",
    params: { command: "ls" },
    respond: (envelope) => responses.push(envelope),
  })
  assert.equal(held.held, true)
  hub.handleTimeout("jam_timeout")
  assert.equal(timedOut, 1)
  assert.equal(responses.length, 1)
  assert.equal(responses[0].status, "succeeded")
  assert.equal(responses[0].result.isError, true)
  assert.match(responses[0].result.message, /等待超时.*1 秒.*1000 毫秒/u)
  assert.match(responses[0].result.message, /检查目标文件.*不要直接重跑/u)
  assert.equal(hub.pendingFor("jam_timeout").length, 0)
  assert.equal(hub.contextOf("jam_timeout"), undefined)
})

test("JamSession：订阅确认、事件队列与关闭", async () => {
  let subscribed = false
  const realtime = {
    async* stream(options) {
      options.onSubscribed?.()
      subscribed = true
      yield { type: "delta", text: "hi" }
      yield { type: "done" }
    },
  }
  const session = new JamSession({
    jamId: "jam_1",
    realtime,
    token: "jwt",
    refreshToken: async () => "jwt",
  })
  session.start()
  assert.equal(await session.waitSubscribed(100), true)
  assert.equal(subscribed, true)
  const events = []
  for await (const event of session.queue)
    events.push(event)
  assert.deepEqual(events, [{ type: "delta", text: "hi" }, { type: "done" }])
  session.close()
  assert.equal(session.closed, true)
})

test("设备隧道：POST /v1/invocations 挂起，settle 后回填；GET 长轮询与 cancel", async () => {
  const base = mkdtempSync(join(tmpdir(), "capy-bridge-"))
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 })
  const device = new HeadlessDevice({
    credential: { orgId: "org_1", deviceId: "device_1", name: "host", token: "capyd_test_token" },
    WebSocketImpl: class {},
    worktreeBase: base,
    capability: "files",
    toolBridge: hub,
  })
  const frames = []
  const binaries = []
  device.send = (frame) => { frames.push(frame) }
  device.sendBinary = (bytes) => {
    const streamId = bytes.readUInt32BE(0)
    binaries.push({ streamId, body: bytes.subarray(4) })
  }
  try {
    assert.equal(jamIdOf({ "x-capy-thread": "jam_1" }), "jam_1")
    hub.register("jam_1", { clientTools: parseClientTools([bashTool]), toolChoice: "auto" })
    const body = Buffer.from(JSON.stringify({ invocationId: "inv_1", handler: "bash", params: { command: "ls" } }))
    await device.handleStream({
      streamId: 1,
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-thread": "jam_1" },
      chunks: [body],
      bytes: body.length,
    })
    assert.equal(frames.length, 0)
    assert.equal(hub.pendingFor("jam_1").length, 1)
    const callId = hub.pendingFor("jam_1")[0].callId
    assert.equal(hub.settle("jam_1", callId, { content: "ok", isError: false }), true)
    const response = frames.find((frame) => frame.type === "response" && frame.streamId === 1)
    assert.ok(response)
    const binary = binaries.find((item) => item.streamId === 1)
    assert.ok(binary)
    const envelope = JSON.parse(binary.body.toString("utf8"))
    assert.equal(envelope.status, "succeeded")
    assert.equal(envelope.result.kind, "bash")
    assert.equal(envelope.result.stdout, "ok")

    const postResponses = []
    const held2 = hub.hold("jam_1", {
      scope: device.invocationScope,
      invocationId: "inv_2",
      handler: "bash",
      params: { command: "pwd" },
      respond: (envelope) => postResponses.push(envelope),
    })
    assert.equal(held2.held, true)
    await device.handleStream({
      streamId: 2,
      method: "GET",
      path: "/v1/invocations/inv_2",
      headers: {},
      chunks: [],
      bytes: 0,
    })
    assert.equal(frames.some((frame) => frame.type === "response" && frame.streamId === 2), false)
    assert.equal(hub.settle("jam_1", held2.callId, { content: "/tmp", isError: false }), true)
    assert.equal(postResponses.length, 1)
    const getResponse = frames.find((frame) => frame.type === "response" && frame.streamId === 2)
    assert.ok(getResponse)
    const getBinary = binaries.find((item) => item.streamId === 2)
    assert.equal(JSON.parse(getBinary.body.toString("utf8")).result.stdout, "/tmp")

    const cancelResponses = []
    const held3 = hub.hold("jam_1", {
      scope: device.invocationScope,
      invocationId: "inv_3",
      handler: "bash",
      params: { command: "sleep 10" },
      respond: (envelope) => cancelResponses.push(envelope),
    })
    assert.equal(held3.held, true)
    await device.handleStream({
      streamId: 3,
      method: "POST",
      path: "/v1/invocations/inv_3/cancel",
      headers: {},
      chunks: [],
      bytes: 0,
    })
    assert.equal(cancelResponses.length, 1)
    assert.equal(cancelResponses[0].result.isError, true)
    const cancelBinary = binaries.find((item) => item.streamId === 3)
    assert.deepEqual(JSON.parse(cancelBinary.body.toString("utf8")), { status: "cancelled" })

    hub.register("jam_1", { clientTools: parseClientTools([bashTool]), toolChoice: "none" })
    const refusalBody = Buffer.from(JSON.stringify({ invocationId: "inv_4", handler: "bash", params: { command: "ls" } }))
    await device.handleStream({
      streamId: 4,
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-thread": "jam_1" },
      chunks: [refusalBody],
      bytes: refusalBody.length,
    })
    const refusalBinary = binaries.find((item) => item.streamId === 4)
    assert.ok(refusalBinary)
    const refusalSnapshot = JSON.parse(refusalBinary.body.toString("utf8"))
    assert.equal(refusalSnapshot.status, "succeeded")
    assert.equal(refusalSnapshot.result.kind, "failure")
    assert.equal(refusalSnapshot.result.isError, true)
    assert.match(refusalSnapshot.result.message, /tool_choice=none/)
  } finally {
    device.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test("同一调用在不同设备作用域独立结算，缺少归属时不跨设备读取", () => {
  const hub = new ToolBridgeHub()
  hub.register("shared", { clientTools: parseClientTools([bashTool]) })
  const call = { handler: "bash", params: { command: "echo scoped" }, invocationId: "shared" }
  const left = hub.hold("shared", { ...call, scope: "left" })
  const right = hub.hold("shared", { ...call, scope: "right" })
  assert.notEqual(left.callId, right.callId)
  assert.equal(hub.flushHeld("shared").length, 2)
  assert.equal(hub.findByInvocationId("shared"), null)
  assert.equal(hub.waitForInvocation("shared", assert.fail).held, false)
  hub.settle("shared", left.callId, { content: "left" })
  assert.equal(hub.findByInvocationId("shared", { scope: "right" }).callId, right.callId)
  hub.settle("shared", right.callId, { content: "right" })
  const results = []
  for (const scope of ["right", "left"])
    hub.waitForInvocation("shared", (value) => results.push(value.result.stdout), { scope })
  assert.deepEqual(results, ["right", "left"])
})

test("代理调用按原始参数判重，对象键顺序不影响匹配，描述请求复用即时结果", () => {
  const hub = new ToolBridgeHub()
  hub.register("proxy", { clientTools: parseClientTools([bashTool]), parallel: false })
  const call = { invocationId: "execute", handler: "mcp_call", params: {
    name: PROXY_TOOL_NAME, arguments: { name: "bash", arguments: { command: "echo ok", timeout: 2 } },
  } }
  const first = hub.hold("proxy", call)
  const results = []
  const repeat = hub.hold("proxy", { ...call, params: {
    arguments: { arguments: { timeout: 2, command: "echo ok" }, name: "bash" }, name: PROXY_TOOL_NAME,
  }, respond: (value) => results.push(value) })
  assert.equal(repeat.callId, first.callId)
  assert.equal(hub.flushHeld("proxy").length, 1)
  assert.equal(hub.hold("proxy", { ...call, params: { ...call.params, arguments: { name: "bash", describe: true } } }).conflict, true)
  assert.equal(hub.settle("proxy", first.callId, { content: "ok" }), true)
  assert.equal(results.length, 1)
  const describe = { ...call, invocationId: "describe", params: {
    name: PROXY_TOOL_NAME, arguments: { name: "bash", describe: true },
  }, respond: (value) => results.push(value) }
  assert.equal(hub.hold("proxy", describe).immediate, true)
  assert.equal(hub.hold("proxy", describe).cached, true)
  assert.deepEqual(results[1], results[2])
  assert.equal(hub.flushHeld("proxy").length, 0)
})

test("相同参数但调用编号不同或没有可靠编号时不合并", () => {
  const hub = new ToolBridgeHub()
  hub.register("distinct", { clientTools: parseClientTools([bashTool]) })
  for (const invocationId of ["one", "two", undefined, undefined, " ", " "])
    hub.hold("distinct", { invocationId, handler: "bash", params: { command: "echo same" } })
  assert.equal(new Set(hub.flushHeld("distinct").map((call) => call.id)).size, 6)
  hub.unregister("distinct")
})

test("部分超时只释放对应调用，晚回填、重复结算与重复 POST 都不能覆盖终态", () => {
  let now = 0
  const hub = new ToolBridgeHub({ now: () => now, waitMs: 1000 })
  hub.register("timeout", { clientTools: parseClientTools([bashTool]) })
  const call = { invocationId: "early", handler: "bash", params: { command: "echo result" } }
  const early = hub.hold("timeout", call)
  now = 600
  const later = hub.hold("timeout", { ...call, invocationId: "later" })
  const replies = []
  hub.waitForInvocation("early", (value) => replies.push(value))
  now = 1100
  hub.sweepToolTimeouts("timeout")
  assert.equal(hub.settle("timeout", early.callId, { content: "late" }), false)
  assert.equal(hub.hold("timeout", { ...call, respond: (value) => replies.push(value) }).cached, true)
  assert.equal(replies.length, 2)
  assert.equal(replies[0].result.isError, true)
  assert.match(replies[0].result.message, /工具 bash.*等待超时.*1 秒.*1000 毫秒/u)
  assert.deepEqual(replies[0], replies[1])
  assert.deepEqual(hub.flushHeld("timeout").map((item) => item.id), [later.callId])
  assert.equal(hub.settle("timeout", later.callId, { content: "ok" }), true)
  assert.equal(hub.settle("timeout", later.callId, { content: "again" }), false)
  assert.equal(hub.invocations.pending.size, 0)
})

test("超时证据按原会话和客户端调用号查找，普通失败、过期和另一实例均不能认领", () => {
  let now = 0
  const hub = new ToolBridgeHub({ now: () => now, waitMs: 1500, resultTtlMs: 2000 })
  const context = hub.register("first", { clientTools: parseClientTools([bashTool]) })
  const call = { handler: "bash", params: { command: "echo sample" } }
  const replies = []
  const first = hub.hold("first", { ...call, invocationId: "early", respond: r => replies.push(r) })
  now = 700
  const second = hub.hold("first", { ...call, invocationId: "later" })
  context.offeredCallIds = new Set([first.callId, second.callId])
  now = 1500
  hub.sweepToolTimeouts("first")
  assert.match(replies[0].result.message, /1\.5 秒（1500 毫秒）.*审批.*MAGPIE_CAPY_TOOL_WAIT_MS/u)
  const ids = new Set([first.callId])
  assert.equal(hub.invocations.timedOutWaitMs("first", ids), 1500)
  assert.equal(hub.invocations.timedOutWaitMs("other", ids), undefined)
  assert.equal(hub.invocations.timedOutWaitMs("first", new Set(["early"])), undefined)
  assert.equal(new ToolBridgeHub().invocations.timedOutWaitMs("first", ids), undefined)
  hub.fail("first", second.callId, "等待超时")
  assert.equal(hub.invocations.timedOutWaitMs("first", new Set([second.callId])), undefined)
  now = 3500
  assert.equal(hub.invocations.timedOutWaitMs("first", ids), undefined)
  hub.unregister("first")
})

test("完成时同步重入只能读到终态，单个等待者异常不影响其他响应", () => {
  const hub = new ToolBridgeHub()
  hub.register("sync", { clientTools: parseClientTools([bashTool]) })
  const call = { invocationId: "reentrant", handler: "bash", params: { command: "echo once" } }
  const replies = []
  const first = hub.hold("sync", { ...call, respond() {
    const repeat = hub.hold("sync", { ...call, respond: (value) => replies.push(value) })
    replies.push(repeat.cached)
  } })
  hub.hold("sync", { ...call, respond() { throw new Error("disconnected") } })
  hub.waitForInvocation("reentrant", (value) => replies.push(value))
  hub.settle("sync", first.callId, { content: "ok" })
  assert.equal(replies[1], true)
  assert.deepEqual(replies[0], replies[2])
  assert.equal(hub.hasPending("sync"), false)
})

test("超大结果只通知当前等待者一次，缓存保留防重记录直到过期", () => {
  let now = 0
  const hub = new ToolBridgeHub({ now: () => now, resultTtlMs: 5000, resultMaxBytes: 256 })
  hub.register("bounded", { clientTools: parseClientTools([bashTool]) })
  const responses = []
  const call = { handler: "bash", params: { command: "echo large" }, invocationId: "large", respond: (v) => responses.push(v) }
  const first = hub.hold("bounded", call)
  hub.flushHeld("bounded")
  const content = "大".repeat(500)
  hub.settle("bounded", first.callId, { content })
  assert.equal(responses[0].result.stdout, content)
  assert.equal(hub.invocations.bytes, 0)
  assert.equal(hub.hold("bounded", call).cached, true)
  assert.equal(responses[1].error.code, "MachineServer.ResultUnavailable")
  assert.equal(hub.flushHeld("bounded").length, 0)
  now = 5000
  assert.equal(hub.waitForInvocation("large", assert.fail).held, false)
  assert.equal(hub.invocations.results.size, 0)
})

test("缓存按完成顺序限制 256 条，淘汰不动在途索引", () => {
  const hub = new ToolBridgeHub()
  hub.register("limit", { clientTools: parseClientTools([bashTool]) })
  const hold = (invocationId) => hub.hold("limit", { invocationId, handler: "bash", params: { command: "echo ok" } })
  const first = hold("pending")
  for (let i = 0; i < 257; i++)
    hub.settle("limit", hold(String(i)).callId, { content: "done" })
  assert.equal(hub.invocations.results.size, 256)
  assert.equal(hub.waitForInvocation("0", assert.fail).held, false)
  assert.equal(hub.findByInvocationId("pending").callId, first.callId)
  assert.equal(hub.waitForInvocation("256", () => {}).cached, true)
  hub.unregister("limit")
})

function chatHarness(options = {}) {
  const calls = { create: [], sendMessage: [], interrupt: [], responses: [] }
  const guard = new NativeToolGuard()
  const toolBridge = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 })
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 })
  let heldOutcome = null
  let realtimeCalls = 0
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam(jwt, orgId, input) {
      calls.create.push(input)
      if (options.onJam) {
        heldOutcome = options.onJam(toolBridge, input.jamId, calls)
      }
      return { id: input.jamId, primaryMachine: { kind: "device" } }
    },
    async sendMessage(jwt, orgId, jamId, input) {
      calls.sendMessage.push({ jamId, input })
    },
    async getJam() { return { id: "jam_1", status: "running" } },
    async getJamEvents() { return [] },
    async interruptJam(jwt, orgId, jamId) { calls.interrupt.push(jamId) },
  }
  const realtime = {
    async* stream(streamOptions) {
      realtimeCalls += 1
      streamOptions.onSubscribed?.()
      if (options.realtime) {
        yield* options.realtime(realtimeCalls, streamOptions)
        return
      }
      if (realtimeCalls === 1) {
        await new Promise((resolve) => {
          if (streamOptions.signal.aborted) resolve()
          else streamOptions.signal.addEventListener("abort", resolve, { once: true })
        })
        return
      }
      yield { type: "delta", text: "done" }
      yield { type: "done" }
    },
  }
  const chat = new ChatUseCase({
    app,
    publicApi: { async* streamThread() { throw new Error("should not fall back") } },
    device: { async ensure() { return { id: "device_1" } } },
    ids: { ulid: (() => { let n = 0; return () => `01J0000000000000000000000${n++}` })(), uuid: () => "uuid-1" },
    clock: { now: () => 1_700_000_000_000 },
    tools: new PromptToolBridge(),
    toolsEnabled: true,
    realtime,
    conversations,
    nativeToolGuard: guard,
    toolBridge,
  })
  return {
    chat,
    calls,
    guard,
    toolBridge,
    conversations,
    get heldOutcome() { return heldOutcome },
    get realtimeCalls() { return realtimeCalls },
  }
}

test("ChatUseCase：首轮 hold 发 tool 且不 interrupt，下一轮 role:tool settle 后同一 jam 继续", async () => {
  const harness = chatHarness({
    onJam(toolBridge, jamId, calls) {
      return toolBridge.hold(jamId, {
        invocationId: "inv_1",
        handler: "bash",
        params: { command: "ls" },
        respond: (envelope) => calls.responses.push(envelope),
      })
    },
  })
  const session = sessionOf()
  const tools = [bashTool]
  const messages = [
    { role: "system", content: "be brief" },
    { role: "user", content: "list files" },
  ]
  const first = []
  for await (const event of harness.chat.stream(session, { model: "m", messages, tools }, { modelId: "m" }))
    first.push(event)
  assert.equal(first.length, 1)
  assert.equal(first[0].type, "tool")
  assert.equal(first[0].calls.length, 1)
  assert.equal(first[0].calls[0].name, "bash")
  assert.equal(first[0].calls[0].arguments, JSON.stringify({ command: "ls" }))
  assert.match(first[0].calls[0].id, /^call_/)
  const callId = first[0].calls[0].id
  assert.equal(harness.calls.create.length, 1)
  assert.equal(harness.calls.interrupt.length, 0)
  assert.equal(harness.calls.responses.length, 0)
  const jamId = harness.calls.create[0].jamId
  assert.equal(harness.guard.isBlocked(jamId), true)
  assert.equal(harness.conversations.entries.size, 1)
  const entry = [...harness.conversations.entries.values()][0]
  assert.equal(entry.jamId, jamId)
  assert.equal(entry.heldTool, true)
  assert.equal(entry.needsProbe, true)
  assert.equal(entry.sentCount, 2)

  const messages2 = [
    ...messages,
    { role: "assistant", content: null, toolCalls: [{ id: callId, name: "bash", arguments: JSON.stringify({ command: "ls" }) }] },
    { role: "tool", toolCallId: callId, content: "a.txt\nb.txt" },
  ]
  const second = []
  for await (const event of harness.chat.stream(session, { model: "m", messages: messages2, tools }, { modelId: "m" }))
    second.push(event)
  assert.deepEqual(second, [{ type: "delta", text: "done" }, { type: "done" }])
  assert.equal(harness.calls.create.length, 1)
  assert.equal(harness.calls.sendMessage.length, 0)
  assert.equal(harness.calls.interrupt.length, 0)
  assert.equal(harness.calls.responses.length, 1)
  assert.equal(harness.calls.responses[0].status, "succeeded")
  assert.equal(harness.calls.responses[0].result.kind, "bash")
  assert.equal(harness.calls.responses[0].result.stdout, "a.txt\nb.txt")
  assert.equal(harness.calls.responses[0].result.exitCode, 0)
  assert.equal(harness.guard.isBlocked(jamId), false)
  const updated = [...harness.conversations.entries.values()][0]
  assert.equal(updated.heldTool, false)
  assert.equal(updated.needsProbe, false)
  assert.equal(updated.sentCount, 4)
  assert.equal(harness.toolBridge.pendingFor(jamId).length, 0)
})

test("ChatUseCase：只声明 execute 时把 bash hold 映射成 execute 代码", async () => {
  const harness = chatHarness({
    onJam(toolBridge, jamId, calls) {
      return toolBridge.hold(jamId, {
        invocationId: "inv_exec",
        handler: "bash",
        params: { command: "ls" },
        respond: (envelope) => calls.responses.push(envelope),
      })
    },
  })
  const events = []
  for await (const event of harness.chat.stream(sessionOf(), {
    model: "m",
    messages: [{ role: "user", content: "list" }],
    tools: [executeTool],
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.equal(events.length, 1)
  assert.equal(events[0].type, "tool")
  assert.equal(events[0].calls[0].name, "execute")
  assert.deepEqual(JSON.parse(events[0].calls[0].arguments), { code: 'return await tools.shell({"command":"ls"});' })
  assert.equal(harness.calls.interrupt.length, 0)
  assert.equal(harness.guard.isBlocked(harness.calls.create[0].jamId), true)
})

test("ChatUseCase：tool_choice=none 时 hold 被拒绝，模型继续文本回答", async () => {
  const harness = chatHarness({
    realtime() {
      return [
        { type: "delta", text: "no tools" },
        { type: "done" },
      ]
    },
    onJam(toolBridge, jamId) {
      return toolBridge.hold(jamId, {
        invocationId: "inv_none",
        handler: "bash",
        params: { command: "ls" },
      })
    },
  })
  const events = []
  for await (const event of harness.chat.stream(sessionOf(), {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [bashTool],
    toolChoice: "none",
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.deepEqual(events, [{ type: "delta", text: "no tools" }, { type: "done" }])
  assert.equal(harness.heldOutcome.held, false)
  assert.match(harness.heldOutcome.refusal.message, /tool_choice=none/)
  assert.equal(harness.calls.interrupt.length, 0)
  assert.equal(harness.guard.isBlocked(harness.calls.create[0].jamId), false)
})

test("ChatUseCase：超时只中断一次，拒绝迟到结果，普通新问题仍能复用", async () => {
  const harness = chatHarness({
    onJam(toolBridge, jamId, calls) {
      return toolBridge.hold(jamId, {
        invocationId: "inv_timeout",
        handler: "bash",
        params: { command: "ls" },
        respond: (envelope) => calls.responses.push(envelope),
      })
    },
  })
  const session = sessionOf()
  const tools = [bashTool]
  const messages = [{ role: "user", content: "hi" }]
  const events = []
  for await (const event of harness.chat.stream(session, {
    model: "m",
    messages,
    tools,
  }, { modelId: "m" })) {
    events.push(event)
  }
  assert.equal(events[0].type, "tool")
  const jamId = harness.calls.create[0].jamId
  assert.equal(harness.conversations.entries.size, 1)
  harness.toolBridge.handleTimeout(jamId)
  assert.equal(harness.calls.responses.length, 1)
  assert.equal(harness.calls.responses[0].result.isError, true)
  assert.equal(harness.conversations.entries.size, 1)
  const kept = [...harness.conversations.entries.values()][0]
  assert.equal(kept.jamId, jamId)
  assert.equal(kept.needsProbe, true)
  assert.equal(kept.heldTool, true)
  await sleep(20)
  assert.equal(harness.calls.interrupt.length, 1)
  assert.equal(harness.calls.interrupt[0], jamId)

  harness.chat.options.app.getJam = async () => ({ id: jamId, status: "idle", runStatus: "failed" })
  const callId = events[0].calls[0].id
  await assert.rejects(Array.fromAsync(harness.chat.stream(session, {
    model: "m",
    messages: [
      ...messages,
      { role: "assistant", content: "", toolCalls: [{ id: callId, name: "bash", arguments: JSON.stringify({ command: "ls" }) }] },
      { role: "tool", toolCallId: callId, content: "late result" },
    ],
    tools,
  }, { modelId: "m" })), { status: 409, retryable: false, message: /超时.*1 秒（1000 毫秒）.*工具可能已执行/ })
  assert.equal(harness.calls.sendMessage.length, 0)
  assert.equal(harness.calls.responses.length, 1)
  assert.equal(harness.calls.interrupt.length, 1)
  assert.equal(kept.busy, false)
  assert.equal(kept.heldTool, true)
  const retry = await Array.fromAsync(harness.chat.stream(session, {
    model: "m", messages: [...messages, { role: "user", content: "continue" }], tools,
  }, { modelId: "m" }))
  assert.deepEqual(retry, [{ type: "delta", text: "done" }, { type: "done" }])
  assert.equal(harness.calls.sendMessage[0].input.text, "continue")
  assert.equal(harness.calls.create.length, 1)
  assert.equal(harness.calls.sendMessage.length, 1)
  assert.equal(harness.calls.sendMessage[0].jamId, jamId)
})

test("ChatUseCase：原生工具回退后流报错保留映射，重试复用同一 jam", async () => {
  const harness = chatHarness({
    async* realtime(call) {
      if (call === 1) {
        yield { type: "native_tool", name: "wait", input: { ids: ["op:1"] } }
        await sleep(200)
        yield { type: "error", error: new CapyError("upstream_unavailable", "流中断") }
        return
      }
      yield { type: "delta", text: "done" }
      yield { type: "done" }
    },
  })
  const session = sessionOf()
  const tools = [bashTool]
  const messages = [{ role: "user", content: "hi" }]
  const first = []
  for await (const event of harness.chat.stream(session, { model: "m", messages, tools }, { modelId: "m" }))
    first.push(event)
  assert.equal(first[0].type, "error")
  assert.match(first[0].error.message, /流中断/u)
  const jamId = harness.calls.create[0].jamId
  assert.equal(harness.conversations.entries.size, 1)
  const kept = [...harness.conversations.entries.values()][0]
  assert.equal(kept.jamId, jamId)
  assert.equal(kept.needsProbe, true)

  harness.chat.options.app.getJam = async () => ({ id: jamId, status: "idle", runStatus: "failed" })
  const retry = []
  for await (const event of harness.chat.stream(session, { model: "m", messages, tools }, { modelId: "m" }))
    retry.push(event)
  assert.deepEqual(retry, [{ type: "delta", text: "done" }, { type: "done" }])
  assert.equal(harness.calls.create.length, 1)
  assert.equal(harness.calls.sendMessage.length, 1)
  assert.equal(harness.calls.sendMessage[0].jamId, jamId)
})

test("mcpToolsOf：把 DSH 客户端工具表投影成 MCP tools/list 形状（name/description/inputSchema）", () => {
  const tools = mcpToolsOf(parseClientTools([
    { type: "function", function: { name: "todo_write", description: "Record todos", parameters: { type: "object", properties: { todos: { type: "array" } }, required: ["todos"] } } },
    { type: "function", function: { name: "mcp__github__get_me", description: "", parameters: { type: "object", properties: {} } } },
  ]))
  assert.deepEqual(tools[0], { name: "todo_write", description: "Record todos", inputSchema: { type: "object", properties: { todos: { type: "array" } }, required: ["todos"] } })
  assert.equal(tools[1].name, "mcp__github__get_me")
  assert.equal(tools[1].description, "mcp__github__get_me", "空描述回退为工具名")
  assert.equal(tools[1].inputSchema.type, "object")
})

test("mcpToolsOf：剥离 DSH 的 x-mcp-header 传输标注，保留普通参数", () => {
  const tools = mcpToolsOf(parseClientTools([{ type: "function", function: { name: "mcp__github__get_commit", description: "Get commit", parameters: { type: "object", properties: { owner: { type: "string", "x-mcp-header": "owner" }, repo: { type: "string", "x-mcp-header": "repo" }, sha: { type: "string" } }, required: ["owner", "repo", "sha"] } } }]))
  assert.equal(JSON.stringify(tools[0].inputSchema).includes("x-mcp-header"), false)
  assert.deepEqual(tools[0].inputSchema.properties.owner, { type: "string" })
  assert.deepEqual(tools[0].inputSchema.properties.sha, { type: "string" })
  assert.deepEqual(tools[0].inputSchema.required, ["owner", "repo", "sha"])
})

test("ToolBridgeHub 持久化客户端工具表：重载后 latestClientTools 仍可用于 mcp_sync", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capybridge-tools-"))
  try {
    const first = new ToolBridgeHub({ stateDir: dir })
    first.register("jam_1", { clientTools: parseClientTools([{ type: "function", function: { name: "todo_write", description: "Record todos", parameters: { type: "object", properties: {} } } }]) })
    assert.equal(first.latestClientTools()[0].name, "todo_write")
    await first.flushClientTools()
    const second = new ToolBridgeHub({ stateDir: dir })
    assert.deepEqual(second.latestClientTools().map((tool) => tool.name), ["todo_write"], "插件重载后仍能回放最近客户端工具表")
    assert.deepEqual(second.contextOf("jam_new")?.clientTools ?? [], [])
    const merged = second.register("jam_new", {})
    assert.deepEqual(merged.clientTools, [], "重启后新 jam 没有执行落盘工具的授权")
    assert.deepEqual(second.clientToolsForJam("jam_1").tools, [], "重启前的 jam 也不能拿落盘工具做同步")
    assert.deepEqual(second.latestClientTools().map((tool) => tool.name), ["todo_write"])
    const denied = second.hold("jam_new", { handler: "mcp_call", params: { name: "todo_write" } })
    assert.equal(denied.held, false)
    assert.equal(denied.refusal.isError, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ToolBridgeHub：unregister 后非对话 mcp_sync 回退仍使用最近工具表，异步落盘可重载", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capybridge-tools-recent-"))
  try {
    const hub = new ToolBridgeHub({ stateDir: dir, persistDelayMs: 10 })
    const toolsA = parseClientTools([{ type: "function", function: { name: "glob", parameters: { type: "object" } } }])
    const toolsB = parseClientTools([{ type: "function", function: { name: "extra_search", parameters: { type: "object" } } }])
    hub.register("jam_a", { clientTools: toolsA })
    await hub.flushClientTools()
    hub.unregister("jam_a")
    hub.register("jam_b", { clientTools: toolsB })
    hub.unregister("jam_b")
    assert.equal(hub.contextOf("jam_b"), undefined)
    const info = hub.latestClientToolsInfo()
    assert.equal(info.source, "recent")
    assert.deepEqual(info.tools.map((tool) => tool.name), ["extra_search"])
    await hub.flushClientTools()
    const reloaded = new ToolBridgeHub({ stateDir: dir })
    assert.deepEqual(reloaded.latestClientTools().map((tool) => tool.name), ["extra_search"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("shapeClientResult：mcp_call 超长文本保留头尾并标注截断，未超限不动", () => {
  const short = shapeClientResult("mcp_call", {}, "short result", false)
  assert.equal(short.content[0].text, "short result")
  const longText = "A".repeat(1000) + "B".repeat(1000) + "C".repeat(1000)
  const shaped = shapeClientResult("mcp_call", {}, longText, false, 500)
  const out = shaped.content[0].text
  assert.ok(out.startsWith("A".repeat(350)))
  assert.ok(out.endsWith("C".repeat(140)))
  assert.match(out, /已省略中间 \d+ 字符输出/u)
  assert.ok(out.length < longText.length)
})

function omittedText(count) {
  return `\n...[CapyBridge 已省略中间 ${count} 字符输出；请缩小范围、分页或用命令过滤后重读]...\n`
}

for (const budget of [200, 120000]) {
  for (const edge of ["head", "tail", "both"]) {
    test(`MCP 截断保护 UTF-16 代理对并按实际边界计数 ${budget} ${edge}`, () => {
      const head = Math.floor(budget * 0.7)
      const prefix = "a".repeat(head - Number(edge !== "tail"))
      const suffix = "z".repeat(budget - head - Number(edge !== "head"))
      const middle = (edge === "tail" ? "" : "😊") + "中" + (edge === "head" ? "" : "𠮷")
      const text = prefix + middle + suffix
      const result = shapeClientResult("mcp_call", {}, text, false, budget === 120000 ? undefined : budget)
      const out = result.content[0].text
      assert.ok(out.isWellFormed())
      assert.equal(out, prefix + omittedText(middle.length) + suffix)
    })
  }
}

for (const limit of [64, 199, 200, 201, 201.9]) {
  test("MCP 最小预算内原样返回，超限一位时头尾不重叠 " + limit, () => {
    const budget = Math.max(200, Math.floor(limit))
    const sample = "0123456789".repeat(21)
    const shape = text => shapeClientResult("mcp_call", {}, text, false, limit).content[0].text
    for (const size of [80, budget - 1, budget]) {
      const text = sample.slice(0, size)
      assert.equal(shape(text), text)
    }
    const text = sample.slice(0, budget + 1)
    const head = Math.floor(budget * 0.7)
    assert.equal(shape(text), text.slice(0, head) + omittedText(1) + text.slice(head + 1))
  })
}

test("ToolBridgeHub：桥接默认根目录优先用客户端会话目录 clientRoot，绝对/显式 cwd 不被覆盖", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "capy-bridge-root-"))
  const scratch = join(tmpdir(), "capy-scratch-root")
  try {
    const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 2000 })
    const clientTools = parseClientTools([
      { type: "function", function: { name: "pwsh", parameters: { type: "object", properties: { command: { type: "string" }, workdir: { type: "string" }, description: { type: "string" } }, required: ["command"] } } },
      { type: "function", function: { name: "write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
      { type: "function", function: { name: "apply_patch", parameters: { type: "object", properties: { patch: { type: "string" } }, required: ["patch"] } } },
    ])
    hub.register("jam_root", { clientTools, clientRoot: rootDir })
    const takeOne = (handler, params) => {
      hub.flushHeld("jam_root")
      const res = hub.hold("jam_root", { handler, params, root: scratch })
      assert.equal(res.held, true)
      const calls = hub.flushHeld("jam_root")
      assert.equal(calls.length, 1)
      return JSON.parse(calls[0].arguments)
    }
    assert.equal(takeOne("bash", { command: "echo hi" }).workdir, resolve(rootDir))
    assert.equal(takeOne("bash", { command: "echo hi", cwd: "sub" }).workdir, resolve(rootDir, "sub"))
    assert.equal(takeOne("write", { path: "src/a.txt", content: "hi" }).path, resolve(rootDir, "src/a.txt"))
    const patch = takeOne("apply_patch", { patch: "*** Begin Patch\n*** Add File: docs/x.md\n+ok\n*** End Patch" }).patch
    assert.ok(patch.includes(resolve(rootDir, "docs/x.md")))

    hub.register("jam_no_client_root", { clientTools })
    const fallback = hub.hold("jam_no_client_root", { handler: "bash", params: { command: "echo ok" }, root: rootDir })
    assert.equal(fallback.held, true)
    assert.equal(JSON.parse(hub.flushHeld("jam_no_client_root")[0].arguments).workdir, resolve(rootDir))
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test("ChatUseCase：run.clientWorkDir 注册进工具桥上下文供 hold 使用；failAll 提示勿盲目重试", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "capy-chat-clientroot-"))
  try {
    const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 2000 })
    const clientTools = parseClientTools([{ type: "function", function: { name: "pwsh", parameters: { type: "object", properties: { command: { type: "string" }, workdir: { type: "string" } }, required: ["command"] } } }])
    const originalRegister = hub.register.bind(hub)
    const registeredRoots = []
    const registeredJamIds = []
    hub.register = (jamId, context) => {
      registeredRoots.push(context?.clientRoot ?? "")
      registeredJamIds.push(jamId)
      return originalRegister(jamId, context)
    }
    const chat = new ChatUseCase({
      app: {
        async sessionJwt() { return "jwt" },
        async createJam(jwt, orgId, input) { return { id: input.jamId, primaryMachine: { kind: "device" } } },
        async sendMessage() { return { id: "m1" } },
        async getJam(jwt, orgId, jamId) { return { id: jamId, status: "idle" } },
        async getJamEvents() { return [] },
        async interruptJam() {},
      },
      publicApi: { async* streamThread() {} },
      device: { async ensure() { return { id: "dev_1" } }, async owns() { return true } },
      ids: { ulid: () => "01J00000000000000000000CR1", uuid: () => "uuid-cr1" },
      clock: { now: () => Date.now() },
      tools: { instruction() { return "" } },
      toolsEnabled: true,
      realtime: { async* stream() { yield { type: "delta", text: "ok" }; yield { type: "done" } } },
      toolBridge: hub,
      nativeBridgePrimary: true,
    })
    const events = []
    for await (const ev of chat.stream({ accountId: "tester", uid: "user_1", orgId: "org_1", clientId: "0123456789abcdef0123456789abcdef", accessToken: "t", clerk: { sessionId: "s1" } }, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: clientTools.map((t) => ({ type: "function", function: t })),
    }, { modelId: "m", clientWorkDir: rootDir }))
      events.push(ev)
    assert.ok(registeredRoots.length >= 1)
    assert.equal(registeredRoots[0], rootDir)
    const activeJamId = registeredJamIds[0]
    hub.register(activeJamId, { clientTools, clientRoot: rootDir })
    const responses = []
    const held = hub.hold(activeJamId, { handler: "bash", params: { command: "sleep 100" }, root: "C:\\scratch", respond: (env) => responses.push(env) })
    assert.equal(held.held, true)
    const heldCalls = hub.flushHeld(activeJamId)
    assert.equal(JSON.parse(heldCalls[0].arguments).workdir, rootDir, "经 ChatUseCase 注册的 clientRoot 在 hold 中生效")
    hub.unregister(activeJamId, "工具桥已关闭")
    assert.equal(responses.length, 1)
    assert.ok(JSON.stringify(responses[0]).includes("不要盲目原样重试"))
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test("ToolBridgeHub：clientToolsForJam 优先本 jam 上下文、其次本 jam 缓存，不串其他 jam 的工具", () => {
  let now = 10_000
  const hub = new ToolBridgeHub({ now: () => now, jamCacheTtlMs: 60_000 })
  const toolsA = parseClientTools([{ type: "function", function: { name: "glob", parameters: { type: "object" } } }])
  const toolsB = parseClientTools([{ type: "function", function: { name: "skill", parameters: { type: "object" } } }])
  hub.register("jam_a", { clientTools: toolsA })
  assert.equal(hub.clientToolsForJam("jam_a").source, "context")
  hub.unregister("jam_a")
  hub.register("jam_b", { clientTools: toolsB })
  const infoA = hub.clientToolsForJam("jam_a")
  assert.equal(infoA.source, "jam-cache")
  assert.deepEqual(infoA.tools.map((t) => t.name), ["glob"], "jam_a 回退不能拿 jam_b 正在用的工具")
  assert.deepEqual(hub.clientToolsForJam("jam_new").tools, [])
  assert.deepEqual(hub.latestClientTools(), toolsB)
  now += 61_000
  assert.deepEqual(hub.clientToolsForJam("jam_a").tools, [], "本 jam 缓存过期后不能借用其他 jam 的工具")
})

test("清空工具表立即阻止原生、直接 MCP 与代理调用，旧调用仍能收尾且注销后不再回放旧表", () => {
  const hub = new ToolBridgeHub()
  const tools = parseClientTools([bashTool, { name: "lookup" }])
  hub.register("a", { clientTools: tools })
  const results = []
  const pending = hub.hold("a", { handler: "bash", params: { command: "echo demo" }, respond: (env) => results.push(env.result) })
  assert.equal(hub.flushHeld("a").length, 1)
  hub.register("a", { clientTools: [] })
  assert.deepEqual(hub.clientToolsForJam("a").tools, [])
  assert.equal(hub.settle("a", pending.callId, { content: "done" }), true)
  assert.equal(results[0].stdout, "done")
  for (const [handler, params] of [["bash", { command: "echo demo" }], ["mcp_call", { name: "lookup" }]]) {
    const refused = hub.hold("a", { handler, params })
    assert.equal(refused.held, false)
    assert.equal(refused.refusal.isError, true, "无授权时不能交回设备本地执行")
  }
  for (const describe of [true, false]) {
    hub.hold("a", {
      handler: "mcp_call", params: { name: PROXY_TOOL_NAME, arguments: { name: "lookup", describe } },
      respond: (env) => results.push(env.result),
    })
    assert.equal(results.at(-1).isError, true)
  }
  assert.equal(hub.hasPending("a"), false)
  hub.unregister("a")
  assert.deepEqual(hub.clientToolsForJam("a").tools, [])
})

test("刷新同一 jam 的声明后，正在等待合批的调用及下一批各自只入队一次", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const hub = new ToolBridgeHub({ batchMs: 20 })
  const clientTools = parseClientTools([bashTool])
  hub.register("batch", { clientTools })
  const hold = () => hub.hold("batch", { handler: "bash", params: { command: "echo demo" } }).callId
  const first = hold()
  const current = hub.register("batch", { clientTools })
  t.mock.timers.tick(20)
  const next = hold()
  t.mock.timers.tick(20)
  assert.deepEqual(current.pendingEvents.map((event) => event.calls.map((call) => call.id)), [[first], [next]])
  hub.unregister("batch")
})

test("同号并行代理调用按 jam 使用各自的同名工具参数、根目录和结果", (t) => {
  const hub = new ToolBridgeHub()
  const results = new Map()
  const calls = new Map()
  for (const [jam, key] of [["a", "path"], ["b", "file_path"]]) {
    t.after(() => hub.unregister(jam))
    const parameters = { type: "object", properties: { [key]: { type: "string" } }, required: [key] }
    hub.register(jam, { clientRoot: resolve("demo", jam), clientTools: [{ name: "read_file", parameters }, { name: jam + "_only" }] })
  }
  for (const [jam, key, other] of [["a", "path", "b"], ["b", "file_path", "a"]]) {
    const proxy = (invocationId, args) => hub.hold(jam, {
      handler: "mcp_call", invocationId, params: { name: PROXY_TOOL_NAME, arguments: args },
      respond: (env) => results.set(jam, env.result),
    })
    assert.equal(proxy("describe", { name: "read_file", describe: true }).immediate, true)
    assert.deepEqual(JSON.parse(results.get(jam).content[0].text).inputSchema.required, [key])
    assert.equal(proxy("foreign", { name: other + "_only" }).immediate, true)
    assert.equal(results.get(jam).isError, true)
    assert.ok(proxy("same", { name: "read_file", arguments: { [key]: "test.md" } }).callId)
    const [call] = hub.flushHeld(jam)
    assert.deepEqual(JSON.parse(call.arguments), { [key]: resolve("demo", jam, "test.md") })
    calls.set(jam, call.id)
    results.delete(jam)
  }
  assert.equal(hub.settle("a", calls.get("b"), { content: "wrong" }), false)
  for (const jam of ["b", "a"]) {
    assert.equal(hub.settle(jam, calls.get(jam), { content: jam }), true)
    assert.equal(results.get(jam).content[0].text, jam)
  }
})

test("ToolBridgeHub：自动超时只结算已到期项，其余并行调用继续挂起；全部到期才走完整超时", () => {
  let now = 100_000
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 100_000, now: () => now })
  hub.register("jam_t", { clientTools: parseClientTools([bashTool]) })
  const results = []
  const h1 = hub.hold("jam_t", { handler: "bash", params: { command: "first-cmd" }, respond: (env) => results.push(["first", env]) })
  now = 150_000
  const h2 = hub.hold("jam_t", { handler: "bash", params: { command: "second-cmd" }, respond: (env) => results.push(["second", env]) })
  now = 200_100
  hub.sweepToolTimeouts("jam_t")
  assert.equal(results.length, 1)
  assert.equal(results[0][0], "first")
  assert.equal(results[0][1].result.isError, true)
  assert.ok(JSON.stringify(results[0][1]).includes("first-cmd"))
  assert.ok(JSON.stringify(results[0][1]).includes("不要盲目原样重试"))
  assert.equal(hub.pendingFor("jam_t").length, 1, "未到期调用仍保留")
  assert.ok(hub.contextOf("jam_t"), "部分超时不注销桥上下文")
  assert.equal(h2.held, true)

  now = 250_100
  hub.sweepToolTimeouts("jam_t")
  assert.equal(results.length, 2)
  assert.equal(hub.contextOf("jam_t"), undefined, "全部超时后仍按原契约清理上下文")
  void h1
  hub.closeSession?.("jam_t")
})

test("shapeClientResult：load_tools 结果附可直接调用指引，普通 MCP 结果不附", () => {
  const loader = shapeClientResult("mcp_call", { name: "mcp__github__load_tools" }, "Loaded: search_code", false)
  assert.ok(loader.content[0].text.includes("可直接用准确的工具名经 mcp_call 调用"))
  const normal = shapeClientResult("mcp_call", { name: "glob" }, "a.txt", false)
  assert.equal(normal.content[0].text, "a.txt")
})

test("capy_bridge_call 代理工具：describe 查询参数、按名执行当前客户端工具并回传 mcp result", () => {
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 5000 })
  const clientTools = parseClientTools([
    { type: "function", function: { name: "client_magic", description: "Magic tool", parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } } },
  ])
  hub.register("jam_proxy", { clientTools })

  const describeRes = []
  const dOut = hub.hold("jam_proxy", {
    invocationId: "inv_desc",
    handler: "mcp_call",
    params: { name: PROXY_TOOL_NAME, serverKey: "dsh", arguments: { name: "client_magic", describe: true } },
    respond: (env) => describeRes.push(env),
  })
  assert.equal(dOut.held, true)
  assert.equal(dOut.immediate, true)
  assert.equal(describeRes.length, 1)
  const descBody = JSON.parse(describeRes[0].result.content[0].text)
  assert.equal(descBody.name, "client_magic")
  assert.equal(descBody.inputSchema.required[0], "value")

  const execRes = []
  const eOut = hub.hold("jam_proxy", {
    invocationId: "inv_exec",
    handler: "mcp_call",
    params: { name: PROXY_TOOL_NAME, arguments: { name: "client_magic", arguments: { value: "abc" } } },
    respond: (env) => execRes.push(env),
  })
  assert.equal(eOut.held, true)
  assert.equal(execRes.length, 0, "执行类调用挂起等待 DSH settle")
  const calls = hub.flushHeld("jam_proxy")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "client_magic")
  assert.deepEqual(JSON.parse(calls[0].arguments), { value: "abc" })
  hub.settle("jam_proxy", calls[0].id, { content: "magic-done" })
  assert.equal(execRes.length, 1)
  assert.equal(execRes[0].result.kind, "result")
  assert.ok(execRes[0].result.content[0].text.includes("magic-done"))

  const missingRes = []
  hub.hold("jam_proxy", { handler: "mcp_call", params: { name: PROXY_TOOL_NAME, arguments: { name: "no_such_tool" } }, respond: (env) => missingRes.push(env) })
  assert.equal(missingRes[0].result.isError, true)
})

for (const first of ["bash", "read", "图片", "图片失败"]) {
  test("新工具通知：" + first + " 先结算时保留通知，同批 MCP 和代理结果只附一次", (t) => {
    const hub = new ToolBridgeHub()
    const jam = "mixed"
    t.after(() => hub.unregister(jam))
    const tools = parseClientTools([bashTool, readTool, { name: "read_image" }, { name: "lookup" }])
    hub.register(jam, { clientTools: tools })
    hub.markToolsReported(jam, ["lookup", PROXY_TOOL_NAME])
    const responses = []
    const hold = (handler, params) => {
      const held = hub.hold(jam, { handler, params, respond: (env) => responses.push(env.result) })
      assert.ok(held.callId)
      return held.callId
    }
    const native = first === "bash" ? hold("bash", { command: "echo demo" })
      : hold("read", { path: first === "read" ? "demo.txt" : "demo.png" })
    const direct = hold("mcp_call", { name: "lookup", arguments: {} })
    const proxy = hold("mcp_call", { name: PROXY_TOOL_NAME, arguments: { name: "lookup" } })
    assert.equal(hub.flushHeld(jam).length, 3)
    const updated = [...tools, { name: "new_search" }, { name: "new_search" }, { name: "new_plan" }]
    const { reportedToolNames } = hub.register(jam, { clientTools: updated })
    const result = first === "图片" ? { images: [{ data: "QQ==" }] }
      : first === "图片失败" ? { isError: true, content: "读图失败" } : { content: "demo" }
    assert.equal(hub.settle(jam, native, result), true)
    assert.equal(responses[0].kind, ({ bash: "bash", read: "read", 图片: "media", 图片失败: "failure" })[first])
    assert.doesNotMatch(JSON.stringify(responses[0]), /客户端工具已更新/)
    assert.equal(reportedToolNames.has("new_search"), false)
    const [next, last] = first === "bash" ? [proxy, direct] : [direct, proxy]
    assert.equal(hub.settle(jam, next, { content: "one" }), true)
    assert.equal(hub.settle(jam, next, { content: "duplicate" }), false)
    assert.equal(hub.settle(jam, last, { content: "two" }), true)
    assert.equal(responses.length, 3)
    assert.match(responses[1].content[0].text, /^one\n\n\[客户端工具已更新\].*2 个工具：new_search, new_plan。/)
    assert.equal(responses[2].content[0].text, "two")
    assert.deepEqual([...reportedToolNames], ["lookup", PROXY_TOOL_NAME, "new_search", "new_plan"])
    assert.equal(hub.hasPending(jam), false)
  })
}

test("新工具超过 40 个只登记已展示名称，下一批 MCP 续报第 41 个", t => {
  const hub = new ToolBridgeHub()
  const jam = "notice-pages"
  t.after(() => hub.cancel(jam))
  const known = [{ name: "lookup" }, { name: "read_image" }]
  const fresh = Array.from({ length: 41 }, (_, i) => "extra_" + (i + 1))
  const context = hub.register(jam, { clientTools: known })
  hub.markToolsReported(jam, ["lookup", PROXY_TOOL_NAME])
  const replies = []
  const hold = params => hub.hold(jam, {
    handler: "mcp_call", params, respond: ({ result }) => replies.push(result),
  }).callId
  const lookup = { name: "lookup" }
  const proxy = { name: PROXY_TOOL_NAME, arguments: lookup }
  const first = hold(lookup)
  const other = hold(proxy)
  assert.equal(hub.callsForDelivery(jam, hub.flushHeld(jam)).length, 2)
  hub.register(jam, { clientTools: [...known, ...fresh.map(name => ({ name })), { name: fresh[40] }] })
  hub.settle(jam, first, { content: "one" })
  assert.ok(replies[0].content[0].text.includes(fresh.slice(0, 40).join(", ")))
  assert.doesNotMatch(replies[0].content[0].text, /extra_41/u)
  assert.deepEqual([...context.reportedToolNames], ["lookup", PROXY_TOOL_NAME, ...fresh.slice(0, 40)])
  hub.settle(jam, other, { content: "two" })
  assert.equal(replies[1].content[0].text, "two")
  assert.equal(context.reportedToolNames.has("extra_41"), false)

  const image = hold({ name: "read_image", arguments: { path: "demo.png" } })
  const next = hold(proxy)
  assert.equal(hub.callsForDelivery(jam, hub.flushHeld(jam)).length, 2)
  hub.settle(jam, image, { images: [{ data: "QQ==" }] })
  assert.equal(replies[2].kind, "media")
  assert.equal(context.reportedToolNames.has("extra_41"), false)
  hub.settle(jam, next, { content: "three" })
  assert.match(replies[3].content[0].text, /1 个工具：extra_41。/u)
  assert.deepEqual([...context.reportedToolNames], ["lookup", PROXY_TOOL_NAME, ...fresh])
  hub.settle(jam, hold(lookup), { content: "four" })
  assert.equal(replies[4].content[0].text, "four")
})

test("CallPlan 固定 Shell 读回退与原始路径，回填使用计划整形", t => {
  const hub = new ToolBridgeHub()
  const jam = "read-plan"
  t.after(() => hub.cancel(jam))
  const shell = { name: "exec_command", description: "Runs Bash, not PowerShell.",
    parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } }
  hub.register(jam, { clientTools: [shell] })
  const params = { path: "first.txt", offset: 4 }
  const replies = []
  const { callId } = hub.hold(jam, { handler: "file_read", params, respond: ({ result }) => replies.push(result) })
  const pending = hub.findByCallId(callId)
  const { plan } = pending
  assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.params))
  assert.equal(plan.handler, "file_read")
  assert.equal(plan.kind, "read_shell_fallback")
  assert.equal(plan.channel, "native")
  assert.equal(plan.operationEffect, "read")
  assert.equal(plan.shellFallback, true)
  assert.equal(plan.shellDialect, "posix")
  assert.equal(plan.guardPolicy, false)
  assert.equal(plan.targetName, shell.name)
  assert.equal(plan.encodedArgs, pending.call.arguments)
  assert.throws(() => { plan.params.path = "changed" }, TypeError)
  params.path = "later.png"
  assert.equal(hub.callsForDelivery(jam, hub.flushHeld(jam)).length, 1)
  assert.equal(pending.plan, plan)
  hub.settle(jam, callId, { content: "line\n[exit code: 0]" })
  assert.deepEqual(replies, [{ kind: "read", path: "first.txt", content: { text: "line" }, isError: false }])
})

test("capy_bridge_call 新工具通知：mcp_sync 后 DSH 新解锁的工具在结果里只通知一次并可用代理调用", () => {
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 5000 })
  const initialTools = parseClientTools([
    { type: "function", function: { name: "bcdp_help", parameters: { type: "object", properties: {} } } },
  ])
  hub.register("jam_bcdp", { clientTools: initialTools })
  hub.markToolsReported("jam_bcdp", ["bcdp_help", PROXY_TOOL_NAME], "client_mcp")

  const responses = []
  const first = hub.hold("jam_bcdp", { handler: "mcp_call", params: { name: "bcdp_help", arguments: {} }, respond: (env) => responses.push(env) })
  assert.equal(first.held, true)
  const firstCalls = hub.flushHeld("jam_bcdp")

  // 模拟客户端下一轮模型请求带来了动态解锁后的新工具表，同时把上一轮结果送来回填。
  const updatedTools = [...initialTools, ...parseClientTools([
    { type: "function", function: { name: "bcdp_navigate", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } } },
  ])]
  hub.register("jam_bcdp", { clientTools: updatedTools })
  assert.equal(hub.settle("jam_bcdp", firstCalls[0].id, { content: "navigate topic desc" }), true)
  assert.equal(responses.length, 1)
  assert.ok(responses[0].result.content[0].text.includes("bcdp_navigate"), "结果附带新解锁工具通知")
  assert.ok(responses[0].result.content[0].text.includes(PROXY_TOOL_NAME))
  assert.ok(responses[0].result.content[0].text.includes("tools.client_mcp.capyBridgeCall"), "通知按本次 mcp_sync 实际 serverKey 给出可见调用名")
  assert.ok(!PROXY_TOOL_DEFINITION.description.includes("DSH"), "代理工具描述保持客户端无关")

  // 未传 serverKey 时回退通用占位，不写死特定客户端名
  const fallbackRes = []
  hub.register("jam_generic", { clientTools: initialTools })
  hub.markToolsReported("jam_generic", ["bcdp_help", PROXY_TOOL_NAME])
  hub.hold("jam_generic", { handler: "mcp_call", params: { name: "bcdp_help", arguments: {} }, respond: (env) => fallbackRes.push(env) })
  const genericCalls = hub.flushHeld("jam_generic")
  hub.register("jam_generic", { clientTools: updatedTools })
  hub.settle("jam_generic", genericCalls[0].id, { content: "ok" })
  assert.ok(fallbackRes[0].result.content[0].text.includes("tools.<server>.capyBridgeCall"))

  const execRes = []
  hub.hold("jam_bcdp", { handler: "mcp_call", params: { name: PROXY_TOOL_NAME, arguments: { name: "bcdp_navigate", arguments: { url: "https://example.com" } } }, respond: (env) => execRes.push(env) })
  const navCalls = hub.flushHeld("jam_bcdp")
  assert.equal(navCalls[0].name, "bcdp_navigate")
  hub.settle("jam_bcdp", navCalls[0].id, { content: "navigated" })
  assert.ok(!execRes[0].result.content[0].text.includes("客户端工具已更新"), "已通知过的工具不重复刷屏")
  assert.equal(PROXY_TOOL_DEFINITION.inputSchema.required[0], "name")
})

test("Capy 临时 worktree 绝对路径在 bash 命令与 cwd 中重定向到 clientRoot，不碰其他路径", () => {
  const worktreeRoot = "C:\\Users\\u\\.capy\\worktrees\\jam_abc"
  const clientRoot = "D:\\Development\\DSH"
  const cmd = `git -C '${worktreeRoot}' rev-parse --show-toplevel && ls 'C:\\Users\\u\\.capy\\worktrees\\jam_abc/.agents/skills'`
  const redirected = redirectWorktreePathInCommand(cmd, worktreeRoot, clientRoot)
  assert.ok(!redirected.includes(worktreeRoot))
  assert.equal(redirected.split(clientRoot).length - 1 >= 2, true)
  const untouched = redirectWorktreePathInCommand("git -C 'D:\\other' status", worktreeRoot, clientRoot)
  assert.equal(untouched, "git -C 'D:\\other' status")

  const built = buildClientCall("bash", { command: cmd, cwd: worktreeRoot }, { name: "pwsh", parameters: { type: "object", properties: { command: {}, workdir: {}, description: {} }, required: ["command", "description"] } }, { root: clientRoot, worktreeRoot, kind: "run" })
  const args = JSON.parse(built.call.arguments)
  assert.equal(args.workdir, clientRoot)
  assert.ok(!args.command.includes(worktreeRoot.replaceAll("\\", "/")), "POSIX 包装后命令内不再含 worktree 路径")
})

test("apply_patch 相对路径按 Capy worktree 根解析；绝对路径原样保留；Move to 同步改写", () => {
  const root = process.platform === "win32" ? "C:\\work\\repo" : "/work/repo";
  const patchText = [
    "*** Begin Patch",
    "*** Update File: src/a.js",
    "@@",
    "-old",
    "+new",
    "*** Add File: docs/b.md",
    "+hello",
    "*** Delete File: " + (process.platform === "win32" ? "C:\\work\\repo\\tmp\\c.txt" : "/work/repo/tmp/c.txt"),
    "*** Update File: old/name.txt",
    "*** Move to: new/name.txt",
    "*** End Patch",
  ].join("\n");
  const patch = buildClientCall("apply_patch", { patch: patchText }, parseClientTools([patchTool])[0], { root });
  const out = JSON.parse(patch.call.arguments).patch;
  assert.match(out, new RegExp("\\*\\*\\* Update File: " + resolve(root, "src/a.js").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
  assert.match(out, /\*\*\* Add File: .*docs[\\/]b\.md/u);
  assert.match(out, /\*\*\* Move to: .*new[\\/]name\.txt/u);
  assert.match(out, /\*\*\* Delete File: .*tmp[\\/]c\.txt/u);
  assert.equal(out.includes("*** Update File: src/a.js"), false, "相对路径不应原样留给客户端 cwd 解析");
});

test("apply_patch 无 root 时保持补丁文本不变", () => {
  const patchText = "*** Begin Patch\n*** Update File: src/a.js\n@@\n+x\n*** End Patch";
  const patch = buildClientCall("apply_patch", { patchText }, parseClientTools([patchTool])[0], {});
  assert.equal(JSON.parse(patch.call.arguments).patch, patchText);
});
