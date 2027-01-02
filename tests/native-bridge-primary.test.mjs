// 原生工具桥主轨回归：Capy 用自己的原生工具 -> 设备隧道 hold -> 映射为客户端工具 -> settle 回传。
import test from "node:test";
import assert from "node:assert/strict";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { RealtimeClient } from "../src/capy/adapters/capy/realtime-client.mjs";
import { routeInvocation } from "../src/capy/adapters/capy/invocation-router.mjs";
import { invocationScopeOf } from "../src/capy/application/invocations.mjs";
import { accountKey } from "../src/capy/domain/account.mjs";
import { JamSession } from "../src/capy/application/jam-session.mjs";
import { CapyError, publicErrorMessage } from "../src/capy/domain/errors.mjs";
import { NativeToolGuard } from "../src/capy/application/native-tool-guard.mjs";
import { ConversationRegistry, hashMessages } from "../src/capy/application/conversation.mjs";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { collectAttachments } from "../src/capy/application/attachments.mjs";
import path from "node:path";
import { mkdtempSync, unlinkSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { ToolBridgeHub, buildClientCall, matchClientTool, parseClientTools, wrapPosixForPowerShell, inferToolError, shapeClientResult } from "../src/capy/application/tool-bridge.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";
import { parseChatRequest } from "../src/capy/protocol/openai.mjs";
import { _internal } from "../index.mjs";
import { claudeRead, openCodeRead } from "./fixtures/multimodal-read.mjs";

const toolConflict = { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u };

const session = {
  accountId: "tester",
  uid: "user_1",
  orgId: "org_1",
  clientId: "0123456789abcdef0123456789abcdef",
  accessToken: "capy_test",
  clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  source: "cookie",
};

const CLIENT_TOOLS = [
  { type: "function", function: { name: "read", parameters: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, required: ["file_path"] } } },
  { type: "function", function: { name: "read_image", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } } },
  { type: "function", function: { name: "pwsh", parameters: { type: "object", properties: { description: { type: "string" }, command: { type: "string" }, timeoutMs: { type: "number" }, workdir: { type: "string" } }, required: ["description", "command"] } } },
  { type: "function", function: { name: "edit", parameters: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["file_path"] } } },
];

function makeApp(calls, onCreate) {
  return {
    async sessionJwt() { return "jwt"; },
    async createJam(jwt, orgId, input, signal, clientId) {
      calls.create.push({ input });
      onCreate?.(input.jamId);
      return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
    },
    async sendMessage(jwt, orgId, jamId, input) {
      calls.send.push({ jamId, input });
      return { id: "msg_1", deduped: false };
    },
    async getJam(jwt, orgId, jamId) { return { id: jamId, status: "running" }; },
    async getJamEvents() { return []; },
    async interruptJam(jwt, orgId, jamId) { calls.interrupt.push(jamId); },
  };
}

function makeChat({ app, realtime, toolBridge, nativeBridgePrimary, conversations, device, deviceOfflineGraceMs }) {
  let n = 0;
  return new ChatUseCase({
    app,
    publicApi: { async* streamThread() {} },
    device: device ?? { async ensure() { return { id: "device_1" }; }, async owns() { return true; } },
    ids: { ulid: () => `01J0000000000000000000000${n++}`, uuid: () => `uuid-${n++}` },
    clock: { now: () => 1_700_000_000_000 },
    tools: new PromptToolBridge(),
    toolsEnabled: true,
    realtime,
    toolBridge,
    nativeBridgePrimary,
    ...(deviceOfflineGraceMs !== undefined ? { deviceOfflineGraceMs } : {}),
    ...(conversations ? { conversations, reuseEnabled: true } : {}),
  });
}

async function collect(events) {
  const out = [];
  for await (const event of events) out.push(event);
  return out;
}

function idleRealtime(calls = []) {
  return {
    async* stream({ jamId }) {
      calls.push(jamId);
      await new Promise(() => {});
    },
  };
}

for (const mode of ["失败", "未确认", "带进度"]) {
  test("原生附件" + mode + " → present 回填 → 只交付一次最终答复并保留独立进度", async t => {
    const calls = { create: [], send: [], interrupt: [] };
    const hub = new ToolBridgeHub({ batchMs: 1000 });
    const subscriptions = [], settled = Promise.withResolvers(), ready = Promise.withResolvers();
    const receipts = [];
    class Socket extends EventTarget {
      readyState = 1;
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(raw) {
        const frame = JSON.parse(raw);
        if (frame.type !== "subscribe") return;
        this.jamId = frame.scopes[0].slice(4);
        subscriptions.push(this);
        this.frame({ type: "subscribed", scopes: frame.scopes });
        ready.resolve(this);
      }
      frame(data) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
      push(delta) { this.frame({ type: "delta", jamId: this.jamId, delta }); }
      llm(event) { this.push({ type: "llm-event", event }); }
      close() { this.readyState = 3; }
    }
    const chat = makeChat({
      app: makeApp(calls), realtime: new RealtimeClient({ WebSocketImpl: Socket }),
      toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry(),
    });
    const tools = [{ type: "function", function: { name: "present",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
    const run = { conversationKey: "attachment-demo", modelId: "m" };
    const messages = [{ role: "user", content: "交付报告" }];
    const first = collect(chat.stream(session, { model: "m", messages, tools }, { ...run }));
    const ws = await ready.promise;
    const jamId = ws.jamId;
    t.after(() => hub.unregister(jamId));
    const progress = mode === "带进度" ? "正在准备报告。" : "";
    if (progress) ws.llm({ type: "text-delta", text: progress });
    const native = { name: "message_user", id: "attachment" };
    ws.llm({ ...native, type: "tool-input-delta", text: '{"state":"final","text":"不可交付的初稿"' });
    ws.llm({ ...native, type: "tool-input-delta", text: ',"files":["report"]}' });
    ws.llm({ ...native, type: "tool-call", input: { state: "final", text: "不可交付的初稿", files: ["report"] } });
    const invocationScope = invocationScopeOf(accountKey(session), session.orgId, "device_1");
    assert.equal(hub.contextOf(jamId).invocationScope, invocationScope);
    const refused = await routeInvocation({ toolBridge: hub, invocations: hub.invocations, invocationScope,
      outputOwnerKnown: true, defaultRoot: tmpdir() }, {
      jamId, invocationId: "stage", handler: "files_stage", params: { files: [{ path: "report" }] },
    });
    assert.equal(refused.response.payload.status, "failed");
    assert.match(refused.response.payload.error.message, /present/u);
    if (mode === "失败") ws.llm({ ...native, type: "tool-error", message: "failed" });
    // 故意没有 execute 通知，run-end 可能早于工具合批计时器。
    const held = hub.hold(jamId, {
      handler: "mcp_call", invocationId: "delivery",
      params: { name: "capy_bridge_call", arguments: { name: "present", arguments: { path: "report" } } },
      respond(envelope) { receipts.push(envelope); settled.resolve(); return true; },
    });
    assert.equal(held.held, true);
    ws.push({ type: "run-end", status: "done" });
    const before = await first;
    assert.deepEqual(before.map(e => e.type), progress ? ["delta", "tool"] : ["tool"]);
    if (progress) assert.equal(before[0].text, progress);
    const [call] = before.at(-1).calls;
    assert.equal(call.name, "present");
    assert.equal(ws.readyState, 3);
    const next = [...messages, { role: "assistant", content: progress, toolCalls: [call] },
      { role: "tool", toolCallId: call.id, content: "已交付" }];
    const second = collect(chat.stream(session, { model: "m", messages: next, tools }, { ...run }));
    await Promise.race([settled.promise, second]);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].status, "succeeded");
    assert.equal(receipts[0].result.isError, false);
    assert.equal(subscriptions.length, 2);
    const continuation = subscriptions[1];
    assert.equal(continuation.jamId, jamId);
    continuation.llm({ ...native, type: "tool-result", result: { ok: true } });
    const text = "报告已交付。";
    if (mode === "失败") {
      continuation.llm({ type: "text-delta", text: "报告" });
      continuation.llm({ type: "text-delta", text: "已交付。" });
    } else {
      continuation.llm({ ...native, id: "answer", type: "tool-call", input: { state: "final", text } });
    }
    continuation.push({ type: "run-end", status: "completed" });
    const after = await second;
    assert.equal(after.at(-1).type, "done");
    assert.equal([...before, ...after].filter(e => e.type === "delta").map(e => e.text).join(""), progress + text);
    assert.equal(hub.hasPending(jamId), false);
    assert.deepEqual([calls.create.length, calls.send.length, calls.interrupt.length], [1, 0, 0]);
  });
}

test("主轨：不再注入 JSON 信封工具表，提示模型可正常使用原生工具", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  const realtime = {
    async* stream() {
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }], tools: CLIENT_TOOLS }, { modelId: "m" }));
  assert.equal(calls.create.length, 1);
  const prompt = calls.create[0].input.message;
  assert.doesNotMatch(prompt, /"tool_calls"\s*:/);
  assert.doesNotMatch(prompt, /TOOL BRIDGE MODE/);
  assert.match(prompt, /hi/);
  assert.deepEqual(events.map((e) => e.type), ["delta", "done"]);
});

test("主轨：execute 外层事件被忽略，不计数不熔断", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const realtime = {
    async* stream() {
      for (let i = 0; i < 8; i += 1)
        yield { type: "native_tool", name: "execute", input: { code: "return await tools.capy.bash({command:'ls'})" } };
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }], tools: CLIENT_TOOLS }, { modelId: "m" }));
  assert.equal(events.some((e) => e.type === "error"), false);
  assert.equal(calls.interrupt.length, 0);
  assert.deepEqual(events.map((e) => e.type), ["delta", "done"]);
});

const WEB_TOOLS = ["web_search", "web_fetch"].map(name => ({ type: "function", function: { name } }));
const webNotifications = [...Array(5).fill("web_search"), "web_fetch"];

async function replayNativeGuard({ names = webNotifications, tools = WEB_TOOLS, toolChoice, failInterrupt, primary = true, reasoningOnly = false } = {}) {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub();
  const guard = new NativeToolGuard();
  const app = makeApp(calls);
  if (failInterrupt) {
    app.interruptJam = async (...args) => {
      calls.interrupt.push(args[2]);
      throw new Error("private-interrupt-detail");
    };
  }
  const realtime = { async* stream() {
    for (const name of names)
      yield { type: "native_tool", name, input: { url: "private-address", body: "private-content" } };
    yield { type: reasoningOnly ? "reasoning" : "delta", text: "ok" };
    yield { type: "done" };
  } };
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: primary });
  const logs = [];
  chat.options.logger = { event(name, fields) { if (name === "native_tool_guard_triggered") logs.push(fields); } };
  chat.options.nativeToolGuard = guard;
  const run = {};
  const events = await collect(chat.stream(session, {
    model: "m", messages: [{ role: "user", content: "demo" }], tools, toolChoice,
  }, run));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 0);
  assert.equal(hub.callSerial, 0);
  const jamId = calls.create[0].input.jamId;
  return { events, logs, run, blocked: guard.isBlocked(jamId), interrupts: calls.interrupt.length };
}

test("内置工具熔断：五次网页通知仍可答复，主轨 execute 和 mcp_call 不计数", async () => {
  const names = [...Array(8).fill("execute"), ...Array(5).fill("web_fetch"), ...Array(6).fill("mcp_call")];
  const { events, logs, interrupts } = await replayNativeGuard({ names });
  assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
  assert.deepEqual(logs, []);
  assert.equal(interrupts, 0);
});

test("内置工具熔断：未超限但只收到通知和推理时，不误报熔断或权限问题", async () => {
  const { events, logs } = await replayNativeGuard({ names: ["web_fetch"], reasoningOnly: true });
  assert.deepEqual(events.map(e => e.type), ["reasoning", "error"]);
  const message = publicErrorMessage(events[1].error);
  assert.match(message, /Capy 内置工具通知.+没有返回客户端工具调用或正文.+先核实/u);
  assert.doesNotMatch(message, /权限|上限|中断请求|capy_bridge_call/u);
  assert.deepEqual(logs, []);
});

test("内置工具熔断：不同名称累计到第六次才触发，只说明最后一项和当前声明", async () => {
  const { events, logs, interrupts, blocked, run } = await replayNativeGuard();
  assert.deepEqual(events.map(e => e.type), ["error"]);
  const { error } = events[0];
  assert.equal(error.kind, "upstream_unavailable");
  assert.equal(error.status, 503);
  assert.equal(error.retryable, true);
  const message = publicErrorMessage(error);
  assert.match(message, /累计 6 次.+上限 5 次.+最后一项为 web_fetch.+同名通知 1 次/u);
  assert.match(message, /中断请求成功/u);
  assert.match(message, /客户端已声明同名工具.+MCP.+capy_bridge_call/u);
  assert.match(message, /无法确认工具是否已执行.+先核实/u);
  assert.doesNotMatch(message, /连续调用|已中止线程|权限|请重试|private-/u);
  assert.deepEqual(logs, [{ tool: "web_fetch", count: 6, limit: 5, sameNameCount: 1, client: "declared", interrupt: "succeeded" }]);
  assert.equal(interrupts, 1);
  assert.equal(blocked, false);
  assert.equal(run.needsProbe, true);
});

test("内置工具熔断：六次同名通知且中断失败时不重复中断，保留设备侧保护", async () => {
  const { events, logs, interrupts, blocked } = await replayNativeGuard({
    names: Array(6).fill("web_fetch"), failInterrupt: true,
  });
  assert.equal(interrupts, 1);
  assert.equal(blocked, true);
  const message = publicErrorMessage(events[0].error);
  assert.match(message, /同名通知 6 次.+已尝试中断.+未能确认/u);
  assert.doesNotMatch(message, /已中止线程|中断请求成功|private-/u);
  assert.equal(logs[0].interrupt, "unconfirmed");
});

for (const [label, options, client, hint] of [
  ["未声明", { tools: CLIENT_TOOLS }, "undeclared", /客户端未声明同名工具/u],
  ["禁用", { toolChoice: "none" }, "restricted", /已声明.+本轮不允许/u],
  ["指定其他工具", { toolChoice: { function: { name: "web_search" } } }, "restricted", /已声明.+本轮不允许/u],
  ["声明重复", { tools: [...WEB_TOOLS, WEB_TOOLS[1]] }, "ambiguous", /同名工具.+重复/u],
  ["非主轨", { primary: false }, "inactive", /先核实/u],
]) {
  test("内置工具熔断：" + label + "时不建议调用同名 MCP 工具", async () => {
    const { events, logs, interrupts } = await replayNativeGuard(options);
    assert.deepEqual(events.map(e => e.type), ["error"]);
    const message = publicErrorMessage(events[0].error);
    assert.match(message, hint);
    assert.doesNotMatch(message, /capy_bridge_call|权限|MCP/u);
    assert.equal(logs[0].client, client);
    assert.equal(interrupts, 1);
  });
}

test("内置工具熔断：未识别的事件名称与输入不进入日志或公开提示", async () => {
  const names = [...webNotifications.slice(0, 5), "private-tool?value=private-body"];
  const { events, logs } = await replayNativeGuard({ names });
  assert.doesNotMatch(JSON.stringify(logs) + publicErrorMessage(events[0].error), /private-/u);
  assert.equal(logs[0].tool, "other");
});

for (const proxy of [false, true]) {
  test("内置工具熔断：实时通知不代发，" + (proxy ? "代理" : "同名 MCP") + "调用只交付并结算一次", async () => {
    const calls = { create: [], send: [], interrupt: [] };
    const hub = new ToolBridgeHub();
    const results = [];
    const realtime = { async* stream({ jamId }) {
      yield { type: "native_tool", name: "web_fetch", input: { url: "notification" } };
      // 即使误入旧信封模式的延迟事件，主轨仍只认设备发来的调用。
      yield { type: "native_tool_fallback", name: "web_fetch", input: { url: "stale" } };
      yield { type: "native_tool", name: "mcp_call" };
      assert.equal(hub.hold(jamId, { handler: "web_fetch", params: {} }).held, false);
      const direct = { name: "web_fetch", arguments: { url: "from-device" } };
      const params = proxy ? { name: "capy_bridge_call", arguments: direct } : direct;
      const out = hub.hold(jamId, { invocationId: "web-1", handler: "mcp_call", params, respond: r => results.push(r) });
      assert.equal(out.held, true);
      yield { type: "done" };
    } };
    const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub });
    const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "demo" }], tools: WEB_TOOLS }, {}));
    assert.deepEqual(events.map(e => e.type), ["tool"]);
    const jamId = calls.create[0].input.jamId;
    const [call] = events[0].calls;
    assert.equal(events[0].calls.length, 1);
    assert.equal(call.name, "web_fetch");
    assert.deepEqual(JSON.parse(call.arguments), { url: "from-device" });
    assert.equal(hub.settle(jamId, call.id, { content: "ok" }), true);
    assert.equal(hub.settle(jamId, call.id, { content: "duplicate" }), false);
    assert.equal(results.length, 1);
    assert.equal(results[0].result.content[0].text, "ok");
    assert.equal(calls.interrupt.length, 0);
    hub.unregister(jamId);
  });
}

test("主轨：设备隧道 hold 映射为客户端工具，settle 回传原生形状", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 2000 });
  const responses = [];
  let heldCallId = "";
  const app = makeApp(calls, (jamId) => {
    const out = hub.hold(jamId, { handler: "bash", params: { command: "Get-Date" }, invocationId: "inv_1", respond: (env) => responses.push(env) });
    assert.equal(out.held, true);
    heldCallId = out.callId;
  });
  const chat = makeChat({ app, realtime: idleRealtime(), toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "现在几点" }], tools: CLIENT_TOOLS }, { modelId: "m" }));
  const toolEvent = events.find((e) => e.type === "tool");
  assert.ok(toolEvent, "应产出客户端 tool 事件");
  assert.equal(toolEvent.calls[0].name, "pwsh");
  const mapped = JSON.parse(toolEvent.calls[0].arguments);
  assert.match(mapped.command, /Get-Date/, "POSIX bash 命令应被保留并包进 bash -c");
  assert.match(mapped.command, /-c/);
  assert.equal(mapped.timeout, undefined, "客户端 pwsh schema 未声明 timeout 时不透传多余参数");
  assert.ok(typeof mapped.description === "string" && mapped.description.length > 0, "DSH pwsh 必填 description 必须被满足");
  assert.equal(toolEvent.calls[0].id, heldCallId);
  // DSH 回传结果 -> settle 整形为 Capy 原生 bash 形状
  const settled = hub.settle(calls.create[0].input.jamId, heldCallId, { content: "2026-12-26 18:00:00" });
  assert.equal(settled, true);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].status, "succeeded");
  assert.equal(responses[0].result.kind, "bash");
  assert.equal(responses[0].result.stdout, "2026-12-26 18:00:00");
  assert.equal(responses[0].result.exitCode, 0);
});

test("主轨：原生 read 的 limit 被夹到 1e4 再交给客户端，且路径/offset 保留", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 2000 });
  const app = makeApp(calls, (jamId) => {
    const out = hub.hold(jamId, { handler: "read", params: { path: "D:\\AgentTools\\a.txt", offset: 1, limit: 50000 }, invocationId: "inv_2", respond: () => {} });
    assert.equal(out.held, true);
  });
  const chat = makeChat({ app, realtime: idleRealtime(), toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "读文件" }], tools: CLIENT_TOOLS }, { modelId: "m" }));
  const toolEvent = events.find((e) => e.type === "tool");
  assert.ok(toolEvent);
  assert.equal(toolEvent.calls[0].name, "read");
  assert.deepEqual(JSON.parse(toolEvent.calls[0].arguments), { file_path: "D:\\AgentTools\\a.txt", offset: 1, limit: 10000 });
});

test("主轨：bash→PowerShell 包装保留 POSIX 命令并转义单引号、切到 Capy worktree 根目录", () => {
  const root = "C:\\Users\\x\\.capy\\worktrees\\jam_1";
  const wrapped = wrapPosixForPowerShell("ls -1Ap 'C:\\a b'", { root });
  assert.match(wrapped, /^Set-Location -LiteralPath 'C:\\Users\\x\\\.capy\\worktrees\\jam_1'; /);
  assert.match(wrapped, /-c 'ls -1Ap ''C:\\a b'''; exit \$LASTEXITCODE$/);
});

test("主轨：OpenAI 工具结果没有 isError 时从文本推断失败并提取退出码", () => {
  assert.equal(inferToolError("Error: cannot read x", false), true);
  assert.equal(inferToolError("ls: cannot access\n[exit code: 2]", false), true);
  assert.equal(inferToolError("all good", false), false);
  const shaped = shapeClientResult("bash", {}, "ls: cannot access\n[exit code: 2]", true);
  assert.equal(shaped.exitCode, 2);
  assert.equal(shaped.isError, true);
  assert.match(shaped.stderr, /cannot access/);
});

test("主轨：原生 read 的相对路径按 Capy worktree 根目录解析", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 2000 });
  const root = process.platform === "win32" ? "C:\\work\\jam_1" : "/work/jam_1";
  const app = makeApp(calls, (jamId) => {
    const out = hub.hold(jamId, { handler: "read", params: { path: "notes/a.txt", offset: 1, limit: 10 }, root, invocationId: "inv_3", respond: () => {} });
    assert.equal(out.held, true);
  });
  const chat = makeChat({ app, realtime: idleRealtime(), toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "读" }], tools: CLIENT_TOOLS }, { modelId: "m" }));
  const toolEvent = events.find((e) => e.type === "tool");
  assert.deepEqual(JSON.parse(toolEvent.calls[0].arguments), { file_path: path.resolve(root, "notes/a.txt"), offset: 1, limit: 10 });
});

test("主轨：DSH pwsh 声明 workdir/timeoutMs 时映射到这些参数，不再多余透传", () => {
  const tools = parseClientTools([{ type: "function", function: { name: "pwsh", description: "Execute a PowerShell command (pwsh -Command) and return its stdout/stderr.", parameters: { type: "object", properties: { command: { type: "string" }, timeoutMs: { type: "number" }, workdir: { type: "string" } }, required: ["command"] } } }]);
  const built = buildClientCall("bash", { command: "ls -1Ap", timeout: 30000, cwd: "C:\\work\\jam_1" }, tools[0], { root: "C:\\fallback" });
  const args = JSON.parse(built.call.arguments);
  assert.equal(args.workdir, "C:\\work\\jam_1");
  assert.equal(args.timeoutMs, 30000);
  assert.equal(args.timeout, undefined);
  assert.match(args.command, /-c 'ls -1Ap'/);
  assert.doesNotMatch(args.command, /Set-Location/);
});

test("主轨映射：pwsh/powershell/shell 与 edit 参数别名可被正确承接", () => {
  const tools = parseClientTools(CLIENT_TOOLS);
  const run = matchClientTool("bash", {}, tools);
  assert.equal(run.tool.name, "pwsh");
  assert.equal(matchClientTool("shell", {}, tools).tool.name, "pwsh");
  assert.equal(matchClientTool("powershell", {}, tools).tool.name, "pwsh");
  const editTool = tools.find((tool) => tool.name === "edit");
  const built = buildClientCall("edit", { path: "a.txt", old_text: "x", new_text: "y" }, editTool);
  assert.deepEqual(JSON.parse(built.call.arguments), { file_path: "a.txt", old_string: "x", new_string: "y" });
});

test("主轨：pwsh 必填 description 透传/缺失合成，timeoutSeconds 换算毫秒", () => {
  const tools = parseClientTools(CLIENT_TOOLS);
  const pwsh = tools.find((tool) => tool.name === "pwsh");
  const withDesc = JSON.parse(buildClientCall("bash", { command: "echo hi", description: "Print greeting", timeoutSeconds: 30 }, pwsh).call.arguments);
  assert.equal(withDesc.description, "Print greeting");
  assert.equal(withDesc.timeoutMs, 30000);
  const noDesc = JSON.parse(buildClientCall("bash", { command: "Get-Date" }, pwsh).call.arguments);
  assert.match(noDesc.description, /Get-Date/);
  const seconds = JSON.parse(buildClientCall("bash", { command: "Get-Date", timeout: 30 }, pwsh).call.arguments);
  assert.equal(seconds.timeoutMs, 30000, "Capy bash 的 timeout（秒）应换算为毫秒");
  const millis = JSON.parse(buildClientCall("bash", { command: "Get-Date", timeout: 30000 }, pwsh).call.arguments);
  assert.equal(millis.timeoutMs, 30000);
});

test("主轨：Capy 内部 tool-outputs 路径在 Windows 上清洗非法冒号，读写一致", () => {
  const tools = parseClientTools([{ type: "function", function: { name: "write", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] } } }]);
  const raw = "C:\\Users\\x\\.capy\\worktrees\\jam_1\\~\\.capy\\tool-outputs\\jam_1:call_2.log";
  const built = buildClientCall("write", { path: raw, content: "log" }, tools[0], { root: "C:\\Users\\x\\.capy\\worktrees\\jam_1" });
  const args = JSON.parse(built.call.arguments);
  if (process.platform === "win32")
    assert.equal(args.file_path, raw.replace("jam_1:call_2.log", "jam_1_call_2.log"));
  else
    assert.equal(args.file_path, raw);
  assert.equal(args.content, "log");
});

test("主轨：DSH 原生桥在实时通道暂不可用时返回可重试错误，而不是回退 JSON 信封", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  const realtime = { isAvailable: () => false, async* stream() { yield { type: "done" }; } };
  const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub, nativeBridgePrimary: true });
  await assert.rejects(
    () => collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }], tools: CLIENT_TOOLS }, { modelId: "m" })),
    (error) => error?.kind === "upstream_unavailable" && /实时通道暂时不可用/.test(error.message)
  );
  assert.equal(calls.create.length, 0);
});

test("主轨：held_tool 回传后复用同一 jam 并 settle 结果，最终输出答案", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 5000 });
  const conversations = new ConversationRegistry();
  let subscriptions = 0;
  const realtime = {
    async* stream({ onSubscribed }) {
      subscriptions += 1;
      onSubscribed?.();
      if (subscriptions === 1) {
        await new Promise(() => {});
        return;
      }
      yield { type: "delta", text: "最终答案" };
      yield { type: "done" };
    },
  };
  const app = makeApp(calls, (jamId) => {
    hub.hold(jamId, { handler: "bash", params: { command: "Get-Date" }, invocationId: "inv_reuse", respond: () => {} });
  });
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations });
  const conversation = { sessionId: "s-reuse" };
  const first = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "现在几点" }], tools: CLIENT_TOOLS }, { modelId: "m", conversation }));
  const toolEvent = first.find((e) => e.type === "tool");
  assert.ok(toolEvent);
  const jamA = calls.create[0].input.jamId;
  const messages = [
    { role: "user", content: "现在几点" },
    { role: "assistant", toolCalls: toolEvent.calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })) },
    { role: "tool", toolCallId: toolEvent.calls[0].id, content: "2026-12-26 18:00:00" },
  ];
  const second = await collect(chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS, responseDirective: "FORMAT_FOLLOWUP" }, { modelId: "m", conversation }));
  assert.equal(calls.create.length, 1, "第二次请求应复用同一 jam，而不是新建线程");
  assert.ok(calls.send.length === 0, "续轮不应重新 sendMessage");
  assert.ok(second.some((e) => e.type === "delta" && e.text.includes("最终答案")));
  assert.equal(hub.hasPending(jamA), false, "工具结果应已 settle 掉挂起调用");
});

for (const mode of ["省略", "清空", "改为另一工具"]) {
  test("工具回填续轮" + mode + "工具表，先结算原调用，后续只用有效声明", async (t) => {
    const calls = { create: [], send: [], interrupt: [] };
    const hub = new ToolBridgeHub({ batchMs: 2 });
    const delivered = [];
    const after = [];
    const app = makeApp(calls, (jamId) => {
      t.after(() => hub.unregister(jamId));
      hub.hold(jamId, { handler: "bash", params: { command: "echo demo" }, respond: (env) => {
        delivered.push(env.result.stdout);
        after.push(hub.clientToolsForJam(jamId).tools.map((tool) => tool.name));
        for (const name of ["lookup", "new_plan", "other_only"]) {
          hub.hold(jamId, {
            handler: "mcp_call", params: { name: "capy_bridge_call", arguments: { name, describe: true } },
            respond: (reply) => after.push(!reply.result.isError),
          });
        }
      } });
    });
    let subscriptions = 0;
    const realtime = { async* stream({ onSubscribed }) {
      onSubscribed?.();
      if (++subscriptions === 1) await new Promise(() => {});
      for (let i = 0; i < 6; i++) yield { type: "native_tool", name: "execute" };
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    } };
    const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry() });
    const run = { conversationKey: "one" };
    const messages = [{ role: "user", content: "demo" }];
    const tools = [CLIENT_TOOLS[2], { name: "lookup" }];
    const first = await collect(chat.stream(session, { model: "m", messages, tools }, { ...run }));
    const [call] = first.find((event) => event.type === "tool").calls;
    hub.register("other", { clientTools: [{ name: "other_only" }] });
    const next = {
      model: "m", messages: [...messages, { role: "assistant", toolCalls: [call] }, { role: "tool", toolCallId: call.id, content: "done" }],
    };
    if (mode !== "省略") next.tools = mode === "清空" ? [] : [{ name: "new_plan" }];
    const second = await collect(chat.stream(session, next, { ...run }));
    assert.deepEqual(delivered, ["done"]);
    assert.deepEqual(after, mode === "省略" ? [["pwsh", "lookup"], true, false, false]
      : mode === "清空" ? [[], false, false, false] : [["new_plan"], false, true, false]);
    assert.deepEqual(second.map((event) => event.type), ["delta", "done"]);
    assert.equal(calls.create.length, 1);
    assert.equal(calls.send.length, 0);
    assert.equal(calls.interrupt.length, 0);
  });
}

for (const mode of ["省略", "清空"]) {
  test("普通复用" + mode + "工具表时不再同步上轮工具", async () => {
    const calls = { create: [], send: [], interrupt: [] };
    const hub = new ToolBridgeHub();
    const realtime = { async* stream() { yield { type: "delta", text: "ok" }; yield { type: "done" }; } };
    const app = makeApp(calls);
    const seen = [];
    const send = app.sendMessage;
    app.sendMessage = async (...args) => {
      const jamId = args[2];
      seen.push(hub.clientToolsForJam(jamId).tools);
      return send(...args);
    };
    const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry() });
    const messages = [{ role: "user", content: "demo" }];
    await collect(chat.stream(session, { model: "m", messages, tools: [{ name: "lookup" }] }, { conversationKey: "one" }));
    const jamId = calls.create[0].input.jamId;
    assert.equal(hub.clientToolsForJam(jamId).source, "jam-cache");
    const next = { model: "m", messages: [...messages, { role: "assistant", content: "ok" }, { role: "user", content: "next" }] };
    if (mode === "清空") next.tools = [];
    await collect(chat.stream(session, next, { conversationKey: "one" }));
    assert.equal(calls.create.length, 1);
    assert.equal(calls.send.length, 1);
    assert.deepEqual(seen, [[]]);
    assert.deepEqual(hub.clientToolsForJam(jamId).tools, []);
  });
}

test("主轨：Capy 原生 read 图片映射为 DSH read_image，并回传 Capy media 结果", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 2000 });
  const responses = [];
  let heldCallId = "";
  const app = makeApp(calls, (jamId) => {
    const out = hub.hold(jamId, { handler: "read", params: { path: "D:\\pics\\p248.png", offset: 1, limit: 2000 }, invocationId: "inv_img", respond: (envelope) => responses.push(envelope) });
    assert.equal(out.held, true);
    heldCallId = out.callId;
  });
  const chat = makeChat({ app, realtime: idleRealtime(), toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "看图" }], tools: CLIENT_TOOLS }, { modelId: "m" }));
  const toolEvent = events.find((e) => e.type === "tool");
  assert.ok(toolEvent);
  assert.equal(toolEvent.calls[0].name, "read_image");
  assert.deepEqual(JSON.parse(toolEvent.calls[0].arguments), { file_path: "D:\\pics\\p248.png" });
  assert.equal(hub.settle(calls.create[0].input.jamId, heldCallId, { content: "Read image D:\\pics\\p248.png", images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }] }), true);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].result.kind, "media");
  assert.equal(responses[0].result.mediaKind, "image");
  assert.equal(responses[0].result.name, "p248.png");
  assert.equal(responses[0].result.mediaType, "image/png");
  assert.equal(responses[0].result.bytes, "iVBORw0KGgo=");
  assert.equal(responses[0].result.isError, false);
});

for (const [client, reader, field, marker, probe = false, onReturn] of [
  ["Claude Code", claudeRead, "file_path", id => `[From the result of Read (tool call ${id}):]`],
  ["通用媒体标记", openCodeRead, "path", () => "Attached media from tool result:"],
  ["OpenCode Chat 文件名回声", openCodeRead, "path", () => "sample.png"],
  ["无声明探测与文件名回声", { ...openCodeRead, description: "" }, "path", () => "sample.png", true],
  ["已交付探测回填时禁止新调用", { ...openCodeRead, description: "" }, "path", () => "sample.png", true,
    { toolChoice: "none", parallelToolCalls: false }],
  ["无声明探测与编号回声", { ...claudeRead, description: "Read a file." }, "file_path",
    id => `[From the result of Read (tool call ${id}):]`, true],
]) test(`主轨：${client} 通用读取工具回传 media，拆分图片不作为新用户附件`, async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 1, waitMs: 5000 });
  const replies = [];
  const app = makeApp(calls, jamId => {
    hub.hold(jamId, { handler: "read", params: { path: "sample.png", offset: 1, limit: 10 },
      invocationId: "photo", respond: value => replies.push(value.result) });
  });
  let turns = 0;
  const realtime = { async* stream({ onSubscribed }) {
    onSubscribed?.();
    if (++turns > 1) yield { type: "delta", text: "ok" };
    yield { type: "done" };
  } };
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry() });
  const turn = async messages => {
    const prepared = await collectAttachments(messages, {});
    assert.equal(prepared.attachments.length, 0);
    return collect(chat.stream(session, { model: "m", messages: prepared.messages,
      ...messages.length > 1 ? onReturn : {},
      tools: [{ type: "function", function: reader }] }, { conversationKey: "photo" }));
  };
  const first = { role: "user", content: "看图" };
  const [event] = await turn([first]);
  const [call] = event.calls;
  assert.equal(call.name, reader.name);
  assert.equal(hub.findByCallId(call.id).mediaProbe, probe);
  assert.deepEqual(JSON.parse(call.arguments), { [field]: "sample.png" });
  const events = await turn([first, { role: "assistant", content: "", toolCalls: event.calls },
    { role: "tool", toolCallId: call.id, content: "Image read successfully: sample.png [image/png]" },
    { role: "user", content: [
      { type: "text", text: marker(call.id) },
      { type: "image_url", url: "data:image/png;base64,Qg==" },
    ] }]);
  assert.deepEqual(replies, [{ kind: "media", mediaKind: "image", name: "sample.png",
    mediaType: "image/png", bytes: "Qg==", isError: false }]);
  assert.equal(events.at(-1).type, "done");
  assert.deepEqual([calls.create.length, calls.send.length], [1, 0]);
});

test("读图：失败调用不占用其他工具的回传图片，也不把用户新图当作工具结果", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 1, waitMs: 5000 });
  const replies = new Map();
  const app = makeApp(calls, jamId => {
    for (const key of ["a", "b", "c"])
      hub.hold(jamId, { handler: "read", params: { path: key + ".png" }, invocationId: key, respond: env => replies.set(key, env.result) });
  });
  let turns = 0;
  const realtime = { async* stream({ onSubscribed }) {
    onSubscribed?.();
    if (++turns > 1) yield { type: "delta", text: "ok" };
    yield { type: "done" };
  } };
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry() });
  const run = { conversationKey: "pictures" };
  const first = { role: "user", content: "看图" };
  const request = messages => ({ model: "m", messages, tools: CLIENT_TOOLS });
  const [tool] = await collect(chat.stream(session, request([first]), run));
  assert.equal(tool.calls.length, 3);
  const image = (text, data) => ({ role: "user", content: [
    { type: "text", text }, { type: "image_url", url: `data:image/png;base64,${data}` },
  ] });
  const messages = [
    first, { role: "assistant", content: "", toolCalls: tool.calls },
    { role: "tool", toolCallId: tool.calls[0].id, content: "Error: missing", isError: true },
    { role: "tool", toolCallId: tool.calls[2].id, content: "Read image c" },
    image("Attached image(s) from tool result:", "Qw=="),
    { role: "tool", toolCallId: tool.calls[1].id, content: "Read image b" },
    image("用户补发", "VQ=="),
  ];
  const prepared = await collectAttachments(messages, {});
  assert.deepEqual(prepared.attachments.map(a => a.messageIndex), [6]);
  await collect(chat.stream(session, request(messages), run));
  assert.equal(replies.get("a").isError, true);
  assert.equal(replies.get("c").bytes, "Qw==");
  assert.equal(replies.get("b").isError, true);
  assert.doesNotMatch(JSON.stringify([...replies.values()]), /用户补发|VQ==/);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, calls.create[0].input.jamId);
  assert.match(calls.send[0].input.text, /用户补发/);
});

test("读图：当前线程的附件编号在续轮仍可识别，远端路径不转为本机读取", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 5000 });
  const checks = [];
  const app = makeApp(calls);
  const realtime = { async* stream({ jamId, onSubscribed }) {
    onSubscribed?.();
    const result = hub.hold(jamId, { handler: "read", params: { path: "/remote/file_demo" }, invocationId: "read_" + checks.length, respond() {} });
    checks.push(result.refusal);
    if (result.held) hub.fail(jamId, result.callId, "结束测试");
    yield { type: "delta", text: "ok" };
    yield { type: "done" };
  } };
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry() });
  const request = { model: "m", messages: [{ role: "user", content: "看图" }], tools: CLIENT_TOOLS };
  await collect(chat.stream(session, request, { conversationKey: "images", files: [{ fileId: "file_demo", mediaType: "image/png", name: "photo.png" }] }));
  await collect(chat.stream(session, { ...request, messages: [...request.messages, { role: "user", content: "继续" }] }, { conversationKey: "images" }));
  assert.equal(checks.length, 2);
  for (const refusal of checks) assert.match(refusal?.message ?? "", /图片附件/);
  hub.register("other", { clientTools: parseClientTools(CLIENT_TOOLS) });
  const local = hub.hold("other", { handler: "read", params: { path: "/remote/file_demo" }, invocationId: "local", respond() {} });
  assert.equal(local.held, true);
  hub.cancel("other");
});

test("读图：未知 Capy 附件路径与无图片工具的本地图片不派给文本 read", () => {
  const hub = new ToolBridgeHub();
  const reader = CLIENT_TOOLS.find(t => t.function.name === "read").function;
  hub.register("no-image", { clientTools: parseClientTools([{ ...reader, outputSchema: { type: "string" } }]) });
  for (const path of ["~/.capy/attachments/unknown", "D:/pics/photo.png"]) {
    const outcome = hub.hold("no-image", { handler: "file_read", params: { path }, invocationId: path, respond() {} });
    if (outcome.held) hub.fail("no-image", outcome.callId, "结束测试");
    assert.match(outcome.refusal?.message ?? "", /附件|图片工具/);
  }
});

for (const proxy of [false, true]) {
  test(`读图：MCP ${proxy ? "代理" : "直接"}调用拒绝远端编号并正确回填本地图片`, () => {
    const hub = new ToolBridgeHub();
    hub.register("demo", { clientTools: parseClientTools(CLIENT_TOOLS), attachmentTypes: new Map([["file_demo", "image/png"]]) });
    const results = [];
    function read(file_path) {
      const params = proxy
        ? { name: "capy_bridge_call", arguments: { name: "read_image", arguments: { file_path } } }
        : { name: "client.read_image", arguments: { file_path } };
      return hub.hold("demo", { handler: "mcp_call", params, invocationId: file_path, respond: env => results.push(env.result) });
    }
    try {
      const remote = read("/remote/file_demo");
      assert.match((remote.refusal ?? results.pop())?.message ?? "", /图片附件/);
      assert.equal(hub.hasPending("demo"), false);
      const local = read("F:/project/demo/ok.png");
      assert.ok(local.callId);
      hub.settle("demo", local.callId, { images: [{ mediaType: "image/png", data: "QQ==" }] });
      assert.equal(results[0].kind, "media");
      assert.equal(results[0].name, "ok.png");
    } finally { hub.cancel("demo"); }
  });
}

test("主轨：匹配回填只上传追问图片，合成图片仅结算给对应调用", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 1, waitMs: 5000 });
  const replies = [];
  const app = makeApp(calls, jamId => {
    hub.hold(jamId, { handler: "read", params: { path: "photo.png" }, invocationId: "photo",
      respond: value => replies.push(value.result) });
  });
  let turns = 0;
  const realtime = { async* stream({ onSubscribed }) {
    onSubscribed?.();
    if (++turns > 1) yield { type: "delta", text: "ok" };
    yield { type: "done" };
  } };
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry() });
  const image = (text, data) => ({ role: "user", content: [
    { type: "text", text }, { type: "image_url", url: `data:image/png;base64,${data}` },
  ] });
  const first = image("用户原图", "QQ==");
  const uploaded = [];
  const turn = async messages => {
    const prepared = await collectAttachments(messages, {});
    return collect(chat.stream(session, { model: "m", messages: prepared.messages, tools: CLIENT_TOOLS }, {
      conversationKey: "with-images",
      uploadFiles: async (start, end, indexes) => {
        const chosen = prepared.attachments.filter(a => a.messageIndex >= start && (!indexes || indexes.has(a.messageIndex)));
        uploaded.push(chosen.map(a => a.messageIndex));
        if (start > 0) {
          assert.deepEqual([start, end, [...indexes]], [4, undefined, [4]]);
          return [{ fileId: "follow-image", mediaType: "image/png" }];
        }
        return [{ fileId: "first-image", mediaType: "image/png" }];
      },
    }));
  };
  const [tool] = await turn([first]);
  assert.equal(tool.calls[0].name, "read_image");
  const events = await turn([first, { role: "assistant", content: "", toolCalls: tool.calls },
    { role: "tool", toolCallId: tool.calls[0].id, content: "Read image photo.png" },
    image("Attached image(s) from tool result:", "Qg=="), image("用户补图", "Qw==")]);
  assert.deepEqual(uploaded, [[0], [4]]);
  assert.deepEqual(replies.map(r => [r.kind, r.bytes]), [["media", "Qg=="]]);
  assert.equal(events.at(-1).type, "done");
  assert.deepEqual([calls.create.length, calls.send.length, calls.interrupt.length], [1, 1, 0]);
  assert.doesNotMatch(JSON.stringify(replies), /用户补图|Qw==/);
  assert.equal(calls.send[0].jamId, calls.create[0].input.jamId);
  assert.match(calls.send[0].input.text, /用户补图/);
  assert.doesNotMatch(calls.send[0].input.text, /用户原图|Read image|Attached image/);
  assert.deepEqual(calls.send[0].input.files, [{ fileId: "follow-image", mediaType: "image/png" }]);
});

test("主轨：DSH read_image 回传的合成图片消息随工具结果 settle 成 media", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 5000 });
  const conversations = new ConversationRegistry();
  const responses = [];
  let subscriptions = 0;
  const realtime = {
    async* stream({ onSubscribed }) {
      subscriptions += 1;
      onSubscribed?.();
      if (subscriptions === 1) {
        await new Promise(() => {});
        return;
      }
      yield { type: "delta", text: "看到了" };
      yield { type: "done" };
    },
  };
  const app = makeApp(calls, (jamId) => {
    hub.hold(jamId, { handler: "read", params: { path: "D:\\pics\\page_1.png" }, invocationId: "inv_img2", respond: (envelope) => responses.push(envelope) });
  });
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations });
  const conversation = { sessionId: "s-img" };
  const first = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "看图" }], tools: CLIENT_TOOLS }, { modelId: "m", conversation }));
  const toolEvent = first.find((e) => e.type === "tool");
  assert.ok(toolEvent);
  assert.equal(toolEvent.calls[0].name, "read_image");
  const messages = [
    { role: "user", content: "看图" },
    { role: "assistant", toolCalls: toolEvent.calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })) },
    { role: "tool", toolCallId: toolEvent.calls[0].id, content: "Read image D:\\pics\\page_1.png (100x100)" },
    { role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, { type: "image_url", url: "data:image/png;base64,QUJD" }] },
  ];
  const second = await collect(chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS }, { modelId: "m", conversation }));
  assert.equal(calls.create.length, 1, "应复用同一 jam");
  assert.equal(responses.length, 1);
  assert.equal(responses[0].result.kind, "media");
  assert.equal(responses[0].result.bytes, "QUJD");
  assert.equal(responses[0].result.mediaType, "image/png");
  assert.ok(second.some((e) => e.type === "delta" && e.text.includes("看到了")));
});

// 独立的内存注册表模拟不同宿主的启动时刻。仅防重文件和深拷贝的落盘快照共享。
async function heldReplay(t, { size = 2, conversation = { sessionId: "reload" }, count = 1, rounds = 1, initialTools = CLIENT_TOOLS,
  checkpoint = true, disk = false, clientWorkDir, firstQuestion, prepareHistory } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "capy-return-"));
  const invocationLedgerFile = path.join(dir, "invocations.json");
  t.after(() => {
    if (disk) unlinkSync(store.fileOf(a.conversations.getResponse("first").accountKey));
    unlinkSync(invocationLedgerFile);
    rmdirSync(dir);
  });
  let saved;
  const store = disk ? new FileConversationStore({ dir }) : {
    save(accountKey, doc) { saved = structuredClone({ accountKey, ...doc }); },
    loadAll() { return saved ? [structuredClone(saved)] : []; },
  };
  const messages = Array.from({ length: size }, (_, i) => ({
    role: i === 0 ? "system" : i % 2 ? "user" : "assistant", content: "sample-" + i,
  }));
  if (firstQuestion) messages[1].content = firstQuestion;
  prepareHistory?.(messages);
  const replies = [];
  const held = [];
  let jam;
  function host({ original = false, status = "running" } = {}) {
    const calls = { create: [], send: [], interrupt: [] };
    const counters = { device: 0, reads: 0, probes: 0, uploads: 0, subscriptions: 0 };
    const conversations = new ConversationRegistry({ store });
    const hub = new ToolBridgeHub({ invocationLedgerFile, batchMs: 1, waitMs: 600_000 });
    const hold = () => {
      const index = held.length;
      const result = hub.hold(jam, {
        handler: "bash", params: { command: "echo sample" }, invocationId: "demo-" + index,
        respond: value => replies.push([index, value.result?.stdout]),
      });
      assert.ok(result.held);
      held.push(result);
    };
    const app = makeApp(calls, id => {
      if (!original) return;
      jam = id;
      t.after(() => hub.unregister(id));
      for (let i = 0; i < count; i++) hold();
    });
    app.getJam = async () => {
      counters.reads++;
      if (status instanceof Error) throw status;
      return { id: jam, status };
    };
    const device = { async ensure() { counters.device++; return { id: "device_1" }; } };
    const realtime = { async *stream({ onSubscribed, signal }) {
      counters.subscriptions++;
      onSubscribed?.();
      if (original && counters.subscriptions <= rounds) {
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return;
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    } };
    const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations, device });
    chat.options.logger = { event(name) { if (name === "reuse_probe") counters.probes++; } };
    const turn = (input, run = {}, tools = CLIENT_TOOLS) => collect(chat.stream(session,
      { model: "m", messages: input, tools },
      { conversation, clientWorkDir, ...run }));
    const attempt = async (input, run = {}) => {
      try {
        await turn(input, { responseId: "unexpected", uploadFiles: async () => { counters.uploads++; return []; }, ...run });
        return "accepted";
      } catch (error) {
        return error.status === 409 && error.kind === "invalid_request" && error.retryable === false
          && /工具可能已执行.*检查文件或进程状态.*避免重复操作/u.test(error.message)
          ? "unconfirmed" : error.status;
      }
    };
    return { turn, attempt, conversations, calls, counters, hub, chat, hold };
  }
  const a = host({ original: true });
  const [first] = await a.turn(messages, { responseId: "first" }, initialTools);
  assert.equal(first.type, "tool");
  assert.deepEqual(first.calls.map(c => c.id), held.map(h => h.callId));
  if (!checkpoint) {
    for (const savedEntry of saved?.entries ?? []) delete savedEntry.toolRecovery;
    delete a.conversations.getResponse("first").toolRecovery;
  }
  const batch = calls => [{ role: "assistant", content: "", toolCalls: calls },
    ...calls.map(c => ({ role: "tool", toolCallId: c.id, content: "ok" }))];
  return { a, host, messages, batch, first, replies, held, jam, invocationLedgerFile, snapshot: () => store.loadAll()[0] };
}

for (const cleared of [false, true]) {
  test("内置工具熔断：匹配回填" + (cleared ? "清空" : "省略") + "工具表，提示以原桥当前声明为准", async t => {
    const conversation = { sessionId: "guard-return" };
    const f = await heldReplay(t, { conversation, initialTools: [...CLIENT_TOOLS, ...WEB_TOOLS] });
    f.a.hub.register("other", { clientTools: parseClientTools(cleared ? WEB_TOOLS : CLIENT_TOOLS) });
    f.a.chat.options.realtime.stream = async function* ({ onSubscribed }) {
      onSubscribed();
      for (const name of webNotifications) yield { type: "native_tool", name };
    };
    const events = await collect(f.a.chat.stream(session, {
      model: "m", messages: [...f.messages, ...f.batch(f.first.calls)], ...cleared ? { tools: [] } : {},
    }, { conversation }));
    assert.deepEqual(events.map(e => e.type), ["error"]);
    const message = publicErrorMessage(events[0].error);
    assert.match(message, cleared ? /客户端未声明同名工具/u : /客户端已声明同名工具.+capy_bridge_call/u);
    assert.deepEqual(f.replies, [[0, "ok"]]);
    assert.equal(f.a.calls.send.length, 0);
    assert.equal(f.a.calls.interrupt.length, 1);
    assert.equal(f.a.hub.callSerial, 1);
  });
}

const guardClock = { role: "user", content: "<system-reminder>Time sampled while preparing turn 5, step 2</system-reminder>" };
const guardQuestion = { role: "user", content: "请核实当前进度" };

// 先完成两轮，令后续取消、并行工具交付和重载都从非空回退点开始。
async function rewindHost(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "capy-rewind-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const store = new FileConversationStore({ dir });
  const replies = [];
  const user = content => ({ role: "user", content });
  const answer = { role: "assistant", content: "ok" };
  function host(pid) {
    const registry = new ConversationRegistry({ store, pid, isOwnerExited: () => false });
    const hub = new ToolBridgeHub({ batchMs: 1 });
    t.after(() => {
      for (const id of hub.contexts.keys()) {
        hub.closeSession(id);
        hub.unregister(id);
      }
    });
    const calls = { create: [], send: [], interrupt: [] };
    const app = makeApp(calls);
    app.getJam = async () => ({ status: "idle" });
    const realtime = {
      async *stream({ jamId, onSubscribed, signal }) {
        onSubscribed?.();
        if (state.mode === "cancel") {
          yield { type: "error", error: new CapyError("upstream_error", "请求已取消", { status: 499 }) };
          return;
        }
        if (state.mode === "hold") {
          for (let i = 0; i < 3; i++) {
            const held = hub.hold(jamId, {
              invocationId: "parallel-" + i, handler: "read", params: { path: "local-" + i + ".txt" },
              respond: envelope => replies.push([i, envelope.result?.content]),
            });
            assert.ok(held.held);
          }
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
          return;
        }
        if (state.mode === "disconnect") return;
        state.textOnly = hub.contextOf(jamId)?.recoveryTextOnly;
        yield { type: "delta", text: "ok" };
        yield { type: "done" };
      },
    };
    const chat = makeChat({ app, realtime, conversations: registry, toolBridge: hub, nativeBridgePrimary: true });
    let nextId = 0;
    chat.options.ids.ulid = () => "jam-" + pid + "-" + nextId++;
    const turn = (messages, responseId) => collect(chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS },
      { modelId: "m", conversation: { sessionId: "rewind" }, responseId }));
    const state = { turn, registry, calls, mode: "normal" };
    return state;
  }
  const first = host(101);
  const start = [{ role: "system", content: "sys" }, user("one")];
  const second = [...start, answer, user("two")];
  assert.equal((await first.turn(start, "one")).at(-1).type, "done");
  assert.equal((await first.turn(second, "two")).at(-1).type, "done");
  const entry = first.registry.getResponse("two");
  assert.deepEqual(entry.rewindPoints.map(point => point.count), [2]);
  const third = [...second, answer, user("read demo files")];
  const fork = [...second, answer, user("another question")];
  return { first, entry, third, fork, replies, reload: () => host(202) };
}

test("回退分支：连续 499 不改前缀和回退点，成功后同长度改问另建分支", async t => {
  const { first, entry, third, fork } = await rewindHost(t);
  const snapshot = () => structuredClone([entry.rewindPoints, entry.sentCount, entry.prefixHash, entry.replyHash, entry.msgDigests]);
  const before = snapshot();
  first.mode = "cancel";
  for (let i = 0; i < 3; i++) {
    const result = (await first.turn(third, "cancel-" + i)).at(-1);
    assert.equal(result.type, "error");
    assert.equal(result.error.status, 499);
    assert.equal(entry.busy, false);
    assert.equal(entry.needsProbe, true);
    assert.deepEqual(snapshot(), before);
    assert.equal(first.registry.getResponse("cancel-" + i), undefined);
  }
  first.mode = "normal";
  assert.equal((await first.turn(third, "retry")).at(-1).type, "done");
  assert.equal(entry.prefixHash, hashMessages(third));
  assert.deepEqual(entry.rewindPoints.map(point => point.count), [2, 4]);
  const advanced = snapshot();
  assert.equal((await first.turn(fork, "fork")).at(-1).type, "done");
  assert.equal(first.calls.create.length, 2);
  assert.equal(first.registry.entries.size, 2);
  assert.notEqual(first.registry.getResponse("fork").jamId, entry.jamId);
  assert.deepEqual(snapshot(), advanced);
});

for (const restart of [false, true]) {
  test("并行工具：" + (restart ? "换代只隔离恢复新问题" : "整批结算后断流清空回退点，重载不重放"), async t => {
    const { first, third, fork, entry, replies, reload } = await rewindHost(t);
    first.mode = "hold";
    const delivery = (await first.turn(third, "batch")).at(-1);
    assert.equal(delivery.type, "tool");
    assert.equal(delivery.calls.length, 3);
    assert.equal(first.registry.getResponse("batch"), entry);
    assert.ok(entry.heldTool && entry.rewindPoints.length > 0);
    const returned = [...third, { role: "assistant", content: "", toolCalls: delivery.calls },
      ...delivery.calls.map((call, i) => ({ role: "tool", toolCallId: call.id, content: "OLD_RETURN_" + i }))];
    if (restart) {
      first.registry.markHeldToolsDisposed();
      const next = reload();
      const prior = next.registry.getResponse("batch");
      assert.ok(next.registry.isHostRestartedHeld(prior));
      await assert.rejects(next.turn(returned, "bare"), toolConflict);
      const result = await next.turn([...returned, guardQuestion], "fresh");
      assert.equal(result.at(-1).type, "done");
      assert.equal(next.textOnly, true);
      assert.deepEqual(replies, []);
      assert.equal(next.calls.create.length, 1);
      assert.equal(next.calls.send.length, 0);
      assert.match(next.calls.create[0].input.message, /请核实当前进度/);
      assert.doesNotMatch(next.calls.create[0].input.message, /OLD_RETURN_|local-\d\.txt|parallel-\d/);
      assert.notEqual(next.registry.getResponse("fresh").jamId, prior.jamId);
    } else {
      first.mode = "disconnect";
      assert.equal((await first.turn(returned, "lost")).at(-1).type, "error");
      assert.deepEqual(replies, [0, 1, 2].map(i => [i, "OLD_RETURN_" + i]));
      assert.equal(entry.busy, false);
      assert.equal(first.registry.getResponse("lost"), undefined);
      const next = reload();
      for (const row of [entry, next.registry.getResponse("batch")]) {
        assert.equal(row.rewindPoints, undefined);
        assert.equal(row.toolRecovery.interrupted.attempted, false);
      }
      await assert.rejects(next.turn(fork, "fork"), toolConflict);
      assert.equal(next.calls.create.length + next.calls.send.length, 0);
    }
  });
}

// 完整工具回填进入原桥后，订阅在第六个通知处结束。保留真实的文件落盘和重读边界。
async function interruptedReplay(t, { size = 236, restart = true, status = "idle", failInterrupt = false,
  count = 1, partial = false, checkpoint = true, clock = true, failure = "guard" } = {}) {
  const f = await heldReplay(t, { size, disk: true, clientWorkDir: "F:/project/demo", count, checkpoint,
    prepareHistory(messages) {
      if (clock) messages.splice(1, 0, guardClock);
      if (size > 4) messages[4] = { role: "user", content: [
        { type: "text", text: "原图" }, { type: "image_url", url: "data:image/png;base64,QQ==" },
      ] };
    },
  });
  const { app, realtime } = f.a.chat.options;
  const original = realtime.stream;
  const input = [...f.messages, ...f.batch(f.first.calls)];
  input.at(-1).content = "private-result";
  if (partial) input.pop();
  if (failInterrupt) app.interruptJam = async () => {
    f.a.calls.interrupt.push(f.jam);
    throw new Error("offline");
  };
  realtime.stream = async function* ({ onSubscribed }) {
    onSubscribed();
    if (failure === "close") return;
    for (const name of webNotifications) yield { type: "native_tool", name };
  };
  const failed = await f.a.turn(input, { responseId: "failed" });
  assert.deepEqual(failed.map(e => e.type), ["error"]);
  assert.match(failed[0].error.message, failure === "close" ? /实时流/ : /累计 6 次/);
  assert.equal(f.a.calls.interrupt.length, 1);
  assert.equal(f.replies.length, count);
  assert.equal(f.a.calls.send.length, 0);
  assert.equal(f.a.conversations.getResponse("failed"), undefined);
  realtime.stream = original;
  const active = restart ? f.host({ status }) : f.a;
  if (!restart) app.getJam = async () => { active.counters.reads++; return { id: f.jam, status, ask: null }; };
  const entry = active.conversations.getResponse("first");
  assert.equal(entry.sentCount, f.messages.length);
  assert.equal(entry.needsProbe, true);
  assert.equal(entry.heldTool, false);
  assert.equal(entry.msgDigests === undefined, restart);
  const log = t.mock.method(active.chat.options.logger, "event");
  return { ...f, active, entry, input, log };
}

for (const restart of [false, true]) {
  for (const mode of ["239/237", "无答复", "系统移位", "新增提醒", "图片卸载", "并行", "断流", "中断未确认"]) {
    test(`熔断后续聊：${restart ? "重载" : "原桥"} ${mode} 只发送新问题，答复后可再读一次`, async t => {
      const f = await interruptedReplay(t, {
        restart, size: ["239/237", "图片卸载"].includes(mode) ? 236 : 2, count: mode === "并行" ? 2 : 1,
        failInterrupt: mode === "中断未确认", failure: mode === "断流" ? "close" : "guard",
      });
      const { active, entry } = f;
      const { calls, counters, turn, conversations, hub, chat } = active;
      const next = structuredClone(f.input);
      if (mode === "239/237") {
        // 假设少一个系统项和一条独立提醒，带回空的 assistant 占位。只模拟计数，不推断实机内容。
        next.splice(0, 2);
        next.push({ role: "assistant", content: "" });
        assert.equal(entry.sentCount, 237);
        assert.equal(next.length + 1, 239);
      }
      if (mode === "系统移位") next.splice(2, 0, { role: "developer", content: "context" });
      if (mode === "新增提醒") next.splice(2, 0, { ...guardClock });
      if (mode === "图片卸载") next[4].content[1] = { type: "text", text: "[image omitted to fit request image limits; preview]" };
      next.push(guardQuestion);
      const uploads = [];
      const answer = await turn(next, { responseId: "answer", uploadFiles: async (start, end, indexes) => {
        uploads.push(...indexes);
        return [];
      } });
      assert.equal(answer.at(-1).type, "done");
      assert.match(answer.map(e => e.text).join(""), /ok/);
      assert.deepEqual(uploads, [next.length - 1]);
      assert.equal(calls.send.length, 1);
      assert.equal(calls.send[0].jamId, f.jam);
      assert.match(calls.send[0].input.text, /不要重复执行[\s\S]*请核实当前进度/);
      assert.doesNotMatch(calls.send[0].input.text, /sample-|private-result|echo sample|Time sampled/);
      assert.equal(counters.reads, 1);
      assert.equal(entry.sentCount, next.length);
      assert.equal(entry.prefixHash, hashMessages(next));
      assert.equal(entry.rotationHistoryComplete, false);
      assert.equal(conversations.getResponse("answer"), entry);
      assert.equal(conversations.getResponse("first"), entry);
      assert.doesNotMatch(JSON.stringify(f.snapshot()), /private-result|sample-|请核实当前进度|msgDigests/);
      const replay = f.host({ status: "idle" });
      for (let i = 0; i < 6; i++) await assert.rejects(replay.turn(next),
        mode === "239/237" ? { status: 400, message: /相同输入/ } : toolConflict);
      assert.equal(replay.calls.send.length + replay.calls.create.length + replay.counters.reads, 0);
      const follow = [...next, { role: "assistant", content: answer.map(e => e.text).join("") }, { role: "user", content: "读取示例" }];
      let reads = 0;
      const send = chat.options.app.sendMessage;
      chat.options.app.sendMessage = async (...args) => {
        const result = await send(...args);
        assert.ok(hub.hold(f.jam, { handler: "read", params: { path: "example" }, invocationId: "after-guard",
          respond() { reads++; } }).held);
        return result;
      };
      const offers = (await turn(follow)).filter(e => e.type === "tool");
      assert.equal(offers.length, 1);
      const [offered] = offers;
      assert.deepEqual(offered.calls.map(c => c.name), ["read"]);
      const done = await turn([...follow, ...f.batch(offered.calls)]);
      assert.equal(done.at(-1).type, "done");
      assert.deepEqual([reads, f.replies.length, calls.send.length], [1, f.first.calls.length, 2]);
      assert.deepEqual([calls.create.length, calls.interrupt.length], restart ? [0, 0] : [1, 1]);
      assert.equal(hub.hasPending(f.jam), false);
      const lease = await conversations.acquire(entry.key);
      assert.equal(lease.busy, false);
      lease.release();
    });
  }
}

for (const restart of [true, false]) {
  test(`熔断后续聊：${restart ? "重载" : "原桥"} 重试、篡改、回退或目录变化均保留原映射`, async t => {
    const f = await interruptedReplay(t, { restart, size: 8 });
    const { active, entry, log } = f;
    const before = structuredClone(f.snapshot());
    const amend = (index, patch) => f.input.with(index, { ...f.input.at(index), ...patch });
    const changedCalls = structuredClone(f.input);
    changedCalls.at(-2).toolCalls[0].arguments = "{}";
    const echo = { role: "assistant", content: "" };
    const attempts = [
      [f.input, "no_question"],
      [[...f.input, echo], "no_question"],
      [[...f.input, guardClock], "no_question"],
      [[...f.input, { role: "user", content: "MNEMON RUNTIME MEMORY SNAPSHOT\nUSER.md (user profile) …" }], "no_question"],
      [[...changedCalls, guardQuestion], "history_mismatch"],
      [[...amend(-1, { content: "private-changed" }), guardQuestion], "history_mismatch"],
      [[...amend(-1, { isError: true }), guardQuestion], "history_mismatch"],
      [[...amend(2, { content: "private-change" }), echo, guardQuestion], "history_mismatch", {}, 2],
      [[...amend(1, { content: guardClock.content + " private-change" }), echo, guardQuestion], "history_mismatch"],
      [[...amend(1, { content: [{ type: "text", text: guardClock.content }, { type: "image_url" }] }), guardQuestion], "history_mismatch"],
      [[...f.input.slice(0, 4), guardQuestion], "history_mismatch"],
      [[...f.input, { role: "assistant", content: "alternative" }, guardQuestion], "unexpected_tail"],
      [[...f.input, ...f.batch(f.first.calls), guardQuestion], "unexpected_tail"],
      [[...f.input, echo, guardQuestion], "root_mismatch", { clientWorkDir: "F:/project/other" }],
      [[guardQuestion], "history_mismatch", { reuseEntry: entry, deltaInput: true }],
    ];
    for (const [messages, reason, run, index] of attempts) {
      await assert.rejects(active.turn(messages, { ...run, responseId: "unexpected" }), toolConflict);
      const [event, data] = log.mock.calls.at(-1).arguments;
      assert.equal(event, "history_resume_blocked");
      assert.equal(data.reason, reason);
      assert.equal(data.checkpoint, true);
      assert.equal(data.rewindPoints, 0);
      if (index && !restart) assert.deepEqual([data.mismatchRole, data.mismatchIndex], ["user", index]);
      if (restart) assert.equal(data.mismatchIndex, undefined);
      assert.doesNotMatch(JSON.stringify(data), /private|sample|jam_|project|[0-9a-f]{32}/);
      assert.equal(entry.busy, false);
    }
    assert.deepEqual(f.snapshot(), before);
    assert.equal(active.calls.send.length + active.counters.reads, 0);
    assert.equal(active.conversations.getResponse("unexpected"), undefined);
    assert.equal(active.conversations.getResponse("first"), entry);
    assert.equal(f.replies.length, 1);
    assert.equal((await active.turn([...f.input, guardQuestion])).at(-1).type, "done");
  });
}

for (const state of ["running", "waiting", "unknown", "missing", "pending", "reserved", "late", "cancelled"]) {
  test("熔断后续聊：只读检查 " + state + " 不能抢占、重建或重放", async t => {
    const f = await interruptedReplay(t, { failInterrupt: true });
    const { active, entry } = f;
    const { chat, hub, calls, counters } = active;
    const controller = new AbortController();
    const before = structuredClone(f.snapshot());
    let reservation;
    const reserve = () => {
      reservation = hub.invocations.begin(f.jam, { invocationId: "pending-guard", handler: "read", params: {} }).entry;
      assert.ok(reservation);
    };
    if (state === "pending") t.mock.method(hub, "hasPending", () => true);
    if (state === "reserved") reserve();
    chat.options.app.getJam = async () => {
      counters.reads++;
      if (state === "missing") throw new CapyError("upstream_error", "missing", { status: 404 });
      return { id: f.jam, status: ["late", "cancelled"].includes(state) ? "idle" : state, ask: null };
    };
    await assert.rejects(active.turn([...f.input, guardQuestion], {
      signal: controller.signal,
      uploadFiles: async () => {
        if (state === "late") reserve();
        if (state === "cancelled") controller.abort();
        return [];
      },
    }), state === "cancelled" ? { name: "AbortError" } : { status: 503 });
    assert.equal(counters.reads, ["pending", "reserved"].includes(state) ? 0 : state === "running" ? 3 : 1);
    assert.deepEqual(calls, { create: [], send: [], interrupt: [] });
    assert.deepEqual(f.snapshot(), before);
    assert.equal(entry.busy, false);
    assert.equal(f.replies.length, 1);
    if (reservation) hub.invocations.release(reservation);
  });
}

test("熔断后续聊：并行只回一项时没有整批证据，不略过结果或重发", async t => {
  const f = await interruptedReplay(t, { count: 2, partial: true });
  assert.equal(f.entry.toolRecovery.interrupted, undefined);
  await assert.rejects(f.active.turn([...f.input, guardQuestion]), toolConflict);
  assert.equal(f.log.mock.calls.at(-1).arguments[1].reason, "missing_checkpoint");
  assert.equal(f.active.calls.send.length + f.active.counters.reads, 0);
});

test("熔断后续聊：缺少结算摘要的旧记录和损坏记录均不根据条数猜测", async t => {
  const f = await interruptedReplay(t);
  const { store } = f.active.conversations;
  const snapshot = f.snapshot();
  for (const interrupted of [undefined, { count: 1, hash: "bad", attempted: false }]) {
    const old = structuredClone(snapshot);
    old.entries[0].toolRecovery.interrupted = interrupted;
    t.mock.method(store, "loadAll", () => [old]);
    const fresh = f.host({ status: "idle" });
    const log = t.mock.method(fresh.chat.options.logger, "event");
    await assert.rejects(fresh.turn([...f.input, guardQuestion]), toolConflict);
    assert.equal(log.mock.calls.at(-1).arguments[1].reason, "missing_checkpoint");
    assert.deepEqual(fresh.calls, { create: [], send: [], interrupt: [] });
    assert.equal(fresh.counters.reads, 0);
  }
});

test("熔断后续聊：首次投递前占位，另一实例和发送不明后的重载均不重投", async t => {
  const f = await interruptedReplay(t);
  const next = [...f.input, guardQuestion];
  const rival = f.host({ status: "idle" });
  const failure = new CapyError("upstream_timeout", "timeout");
  const send = t.mock.method(f.active.chat.options.app, "sendMessage", async (...args) => {
    assert.deepEqual(args[6], { retry: false });
    assert.equal(f.active.hub.contextOf(f.jam).recoveryTextOnly, true);
    assert.equal(f.snapshot().entries[0].toolRecovery.interrupted.attempted, true);
    await assert.rejects(rival.turn(next), { status: 400 });
    throw failure;
  });
  await assert.rejects(f.active.turn(next), error => error === failure);
  const fresh = f.host({ status: "idle" });
  for (let i = 0; i < 6; i++) await assert.rejects(fresh.turn(next), toolConflict);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(fresh.calls.send.length + fresh.calls.create.length + fresh.counters.reads + rival.calls.send.length, 0);
  assert.equal(f.entry.busy, false);
  assert.equal(f.replies.length, 1);
});

test("熔断后续聊：快照占位失败时未发送，修复写入后原引用可带全量历史恢复", async t => {
  const f = await interruptedReplay(t);
  const { active, entry } = f;
  const store = active.conversations.store;
  const write = t.mock.method(store, "commit", () => { throw new Error("snapshot conflict"); });
  const run = { reuseEntry: entry, deltaInput: true, responseId: "follow" };
  const next = [...f.input, guardQuestion];
  await assert.rejects(active.turn(next, run), toolConflict);
  assert.equal(active.calls.send.length, 0);
  assert.equal(entry.toolRecovery.interrupted.attempted, false);
  assert.equal(entry.busy, false);
  write.mock.restore();
  assert.equal((await active.turn(next, run)).at(-1).type, "done");
  assert.equal(entry.sentCount, next.length);
  assert.equal(active.conversations.getResponse("follow"), entry);
  assert.equal(active.calls.send.length, 1);
});

test("熔断后续聊：已投递但答复快照提交失败时只报失败，保留原引用和占位", async t => {
  const f = await interruptedReplay(t);
  const { active, entry } = f;
  const store = active.conversations.store;
  const commit = store.commit.bind(store);
  t.mock.method(store, "commit", (...args) => {
    if (active.calls.send.length) throw new Error("write failed");
    return commit(...args);
  });
  const next = [...f.input, guardQuestion];
  const events = await active.turn(next, { responseId: "unbound" });
  assert.equal(events.at(-1).type, "error");
  assert.doesNotMatch(events.map(e => e.text).join(""), /对话已恢复/);
  assert.equal(events.some(e => e.type === "done"), false);
  assert.equal(active.conversations.getResponse("unbound"), undefined);
  assert.equal(active.conversations.getResponse("first"), entry);
  assert.equal(entry.sentCount, f.messages.length);
  assert.equal(entry.toolRecovery.interrupted.attempted, true);
  assert.equal(entry.busy, false);
  await assert.rejects(active.turn(next), toolConflict);
  const fresh = f.host({ status: "idle" });
  await assert.rejects(fresh.turn(next), toolConflict);
  assert.equal(active.calls.send.length + fresh.calls.send.length, 1);
  assert.equal(active.calls.interrupt.length, 0);
});

test("熔断后续聊：无交付摘要的旧记录按 239/237 回放只报告可核对的失配原因", async t => {
  const f = await interruptedReplay(t, { checkpoint: false });
  const next = [...f.input.slice(2), { role: "assistant", content: "" }, guardQuestion];
  assert.equal(next.length, 239);
  await assert.rejects(f.active.turn(next), toolConflict);
  assert.deepEqual(f.log.mock.calls.at(-1).arguments, ["history_resume_blocked", {
    reason: "memory_reply", messages: 239, sentCount: 237, rewindPoints: 0, checkpoint: false,
  }]);
  assert.equal(f.active.counters.reads + f.active.calls.send.length + f.active.calls.create.length, 0);
});

test("熔断后续聊：无结算证据时不能把空答复前的旧工具结果当普通增量", async t => {
  const f = await interruptedReplay(t, { checkpoint: false });
  const next = [...f.input, { role: "assistant", content: "" }, guardQuestion];
  await assert.rejects(f.active.turn(next), toolConflict);
  assert.equal(f.active.counters.reads + f.active.calls.send.length + f.active.calls.create.length, 0);
});

test("熔断后续聊：恢复成功后，引用及会话增量重复携带空答复与整段历史都不再投递", async t => {
  const f = await interruptedReplay(t);
  const next = [...f.input, { role: "assistant", content: "" }, guardQuestion];
  const b = f.active;
  assert.equal((await b.turn(next, { responseId: "answer" })).at(-1).type, "done");
  for (const reuseEntry of [f.entry, undefined]) {
    await assert.rejects(b.turn(next, { reuseEntry, deltaInput: true }), { status: 400, message: /相同的恢复输入/ });
    assert.equal(b.calls.send.length, 1);
  }
  assert.equal(b.conversations.getResponse("answer"), f.entry);
});

test("熔断后续聊：原桥交接时旧错误生成器延迟关闭不会打断已恢复的下一轮", async t => {
  const f = await heldReplay(t, { disk: true });
  const { app, realtime } = f.a.chat.options;
  const normal = realtime.stream;
  realtime.stream = async function* ({ onSubscribed }) {
    onSubscribed();
    for (const name of webNotifications) yield { type: "native_tool", name };
  };
  const messages = [...f.messages, ...f.batch(f.first.calls)];
  const flow = f.a.chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS }, { conversation: { sessionId: "reload" } });
  assert.equal((await flow.next()).value.type, "error");
  const entry = f.a.conversations.getResponse("first");
  assert.equal(entry.busy, false);
  assert.equal(f.snapshot().entries[0].toolRecovery.interrupted.attempted, false);
  app.getJam = async () => ({ id: f.jam, status: "failed" });
  realtime.stream = normal;
  const next = [...messages, guardQuestion];
  assert.equal((await f.a.turn(next)).at(-1).type, "done");
  await flow.return();
  assert.equal(f.a.calls.interrupt.length, 1);
  assert.equal(entry.prefixHash, hashMessages(next));
  assert.equal(f.replies.length, 1);
});

async function assertUntouched(host, entry) {
  assert.deepEqual(host.counters, { device: 0, reads: 0, probes: 0, uploads: 0, subscriptions: 0 });
  assert.deepEqual(host.calls, { create: [], send: [], interrupt: [] });
  assert.equal(host.conversations.getResponse("unexpected"), undefined);
  assert.equal(host.conversations.getResponse("first"), entry);
  assert.equal(host.hub.hasPending(entry.jamId), false);
  const lease = await host.conversations.acquire(entry.key, { waitMs: 0 });
  assert.equal(lease.busy, false);
  assert.equal(lease.entry, entry);
  lease.release();
}

test("交付下一批后重试上一批回填，提示仍在等待新结果且不重复结算", async t => {
  const f = await heldReplay(t, { rounds: 2 });
  const { hub, turn, calls, counters } = f.a;
  const history = [...f.messages, ...f.batch(f.first.calls)];
  f.a.hold();
  const [next] = await turn(history, { responseId: "next" });
  assert.equal(next.type, "tool");
  const before = structuredClone(counters);
  for (const input of [history, [{ role: "system", content: "context" }, ...history]]) {
    await assert.rejects(turn(input), error => {
      assert.equal(error.status, 409);
      assert.equal(error.retryable, false);
      assert.match(error.message, /重复提交.*仍在等待下一批工具结果/);
      assert.doesNotMatch(error.message, /超时|重载|call_/);
      return true;
    });
  }
  assert.deepEqual(counters, before);
  assert.deepEqual(f.replies, [[0, "ok"]]);
  assert.deepEqual(hub.pendingFor(f.jam).map(p => p.callId), [next.calls[0].id]);
  const output = await turn([...history, ...f.batch(next.calls)]);
  assert.deepEqual(output.map(e => e.type), ["delta", "done"]);
  assert.deepEqual(f.replies, [[0, "ok"], [1, "ok"]]);
  assert.deepEqual([calls.create.length, calls.send.length, calls.interrupt.length], [1, 0, 0]);
});

for (const size of [318, 2]) {
  test("宿主切换 " + size + " 条起始历史，旧新快照各重复六次，原桥仍只结算一次", async t => {
    const f = await heldReplay(t, { size, count: 2, rounds: 2 });
    const b = f.host();
    const middle = [...f.messages, ...f.batch(f.first.calls)];
    // 模拟第二次结算触发下一条原生调用。
    const settle = f.a.hub.settle.bind(f.a.hub);
    t.mock.method(f.a.hub, "settle", (...args) => {
      const ok = settle(...args);
      if (f.replies.length === 2) f.a.hold();
      return ok;
    });
    const [third] = await f.a.turn(middle, { responseId: "third" });
    assert.equal(third.type, "tool");
    assert.deepEqual(third.calls.map(c => c.id), [f.held[2].callId]);
    const c = f.host();
    const input = [...middle, ...f.batch(third.calls)];
    const snapshot = f.snapshot();
    assert.equal(input.length, size + 5);
    const results = [];
    for (const [target, sent] of [[b, size], [c, size + 3]]) {
      const entry = target.conversations.getResponse("first");
      assert.equal(entry.sentCount, sent);
      const outcomes = [];
      for (let i = 0; i < 6; i++) outcomes.push(await target.attempt(input));
      results.push([sent, outcomes, target.counters.probes, target.counters.reads]);
    }
    assert.deepEqual(f.snapshot(), snapshot);
    assert.equal(f.replies.length, 2);
    const output = await f.a.turn(input, { uploadFiles: async () => assert.fail("unexpected upload") });
    assert.deepEqual(output.map(e => e.type), ["delta", "done"]);
    assert.deepEqual(f.replies, [[0, "ok"], [1, "ok"], [2, "ok"]]);
    assert.equal(f.a.hub.settle.mock.callCount(), 3);
    assert.equal(f.a.hub.hasPending(f.jam), false);
    assert.equal(f.a.conversations.getResponse("third").busy, false);
    assert.deepEqual([f.a.calls.create.length, f.a.calls.send.length, f.a.calls.interrupt.length, f.a.counters.reads], [1, 0, 0, 0]);
    assert.deepEqual(results, [size, size + 3].map(sent => [sent, Array(6).fill("unconfirmed"), 0, 0]));
    await assertUntouched(b, b.conversations.getResponse("first"));
    await assertUntouched(c, c.conversations.getResponse("third"));
  });
}

for (const scenario of ["idle", "failed", "missing", "reference", "conversation", "derived", "shift", "duplicate", "mismatch", "unknown"]) {
  test("失联回填保留快照和引用 " + scenario, async t => {
    const conversation = scenario === "derived" ? { clientFingerprint: "weak" }
      : scenario === "conversation" ? { conversationId: "delta" } : { sessionId: "strong" };
    const f = await heldReplay(t, { conversation });
    const status = scenario === "missing" ? new CapyError("not_found", "missing") : scenario === "failed" ? "failed" : "idle";
    const b = f.host({ status });
    const entry = b.conversations.getResponse("first");
    const before = f.snapshot();
    const batch = f.batch(f.first.calls);
    let messages = [...f.messages, ...batch];
    const run = {};
    if (scenario === "reference" || scenario === "conversation") {
      run.deltaInput = true;
      messages = [batch[1]];
      if (scenario === "reference") run.reuseEntry = entry;
    }
    if (scenario === "shift") messages.unshift({ role: "developer", content: "context" });
    if (scenario === "unknown") run.conversation = { sessionId: "new" };
    if (scenario === "mismatch") messages[1] = { role: "user", content: "changed" };
    if (scenario === "duplicate") {
      await f.a.turn(messages);
      const repeated = f.host({ status });
      const latest = repeated.conversations.getResponse("first");
      assert.equal(latest.sentCount, messages.length);
      assert.equal(await repeated.attempt(messages), "unconfirmed");
      await assertUntouched(repeated, latest);
      return;
    }
    assert.equal(await b.attempt(messages, run), "unconfirmed");
    assert.deepEqual(f.snapshot(), before);
    await assertUntouched(b, entry);
    assert.equal(f.a.hub.hasPending(f.jam), true);
    assert.equal(f.replies.length, 0);
  });
}

for (const scenario of ["wrong-card", "earlier-batch", "duplicate-id", "mixed", "queued", "no-card", "past-reference"]) {
  test("歧义回填不结算也不清理其他待办 " + scenario, async t => {
    const f = await heldReplay(t);
    const [card, result] = f.batch(f.first.calls);
    const other = { ...card, toolCalls: [{ ...card.toolCalls[0], id: "other" }] };
    const run = {};
    let delta = [card, result];
    if (scenario === "wrong-card") delta = [other, result];
    if (scenario === "earlier-batch") delta.push(other, { ...result, toolCallId: "other" });
    if (scenario === "duplicate-id") delta.push(result);
    if (scenario === "mixed") delta.push({ ...result, toolCallId: "other" });
    if (scenario === "no-card") delta = [result];
    if (scenario === "queued") {
      f.a.hold();
      delta = f.batch([{ ...card.toolCalls[0], id: f.held[1].callId }]);
    }
    if (scenario === "past-reference") {
      run.reuseEntry = f.a.conversations.getResponse("first");
      run.deltaInput = true;
      delta = [card, result, { role: "assistant", content: "old" }, { role: "user", content: "new" }];
    }
    const before = f.snapshot();
    const outcome = await f.a.attempt([...f.messages, ...delta], run);
    assert.ok(outcome === "unconfirmed" || (scenario === "past-reference" && outcome === 503));
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.replies.length, 0);
    assert.equal(f.a.hub.pendingFor(f.jam).length, f.held.length);
    assert.equal(f.a.conversations.getResponse("first").busy, false);
    assert.equal(f.a.calls.send.length + f.a.calls.interrupt.length + f.a.counters.uploads, 0);
  });
}

for (const mode of ["reference", "conversation", "parallel"]) {
  test("原桥仅按本轮已交付的编号结算 " + mode, async t => {
    const conversation = { conversationId: "delta" };
    const f = await heldReplay(t, { conversation, count: 2 });
    const [card, first, second] = f.batch(f.first.calls);
    const run = { deltaInput: true };
    if (mode === "reference") run.reuseEntry = f.a.conversations.getResponse("first");
    // Responses 将同批 function_call 解成连续的多条 assistant。
    const input = mode === "parallel" ? [
      ...card.toolCalls.map(call => ({ role: "assistant", toolCalls: [call] })), second, first,
    ] : [first, second];
    const output = await f.a.turn(input, run, []);
    assert.deepEqual(output.map(e => e.type), ["delta", "done"]);
    assert.deepEqual(f.replies.map(([i]) => i).sort(), [0, 1]);
    assert.equal(f.a.counters.reads + f.a.calls.send.length + f.a.calls.interrupt.length, 0);
  });
}

test("原桥区分缺少工具调用、编号重复和编号不匹配，不回显调用编号或结果正文", async t => {
  const f = await heldReplay(t);
  const [card, result] = f.batch(f.first.calls);
  result.content = "private-output";
  for (const [delta, reason] of [
    [[result], /缺少.*工具调用/],
    [[card, result, result], /调用编号.*重复/],
    [[card, { ...result, toolCallId: "other-id" }], /编号.*不匹配/],
  ]) {
    await assert.rejects(f.a.turn([...f.messages, ...delta]), error => {
      assert.equal(error.status, 409);
      assert.equal(error.retryable, false);
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /private-output|other-id|已超时|重载/u);
      assert.ok(!error.message.includes(result.toolCallId));
      return true;
    });
  }
  assert.equal(f.replies.length, 0);
  assert.equal(f.a.hub.pendingFor(f.jam).length, 1);
});

test("并行回填漏掉已交付的一项时，提示先核实结果，不断言未执行或要求重发", async t => {
  const f = await heldReplay(t, { count: 2 });
  const [card, first, second] = f.batch(f.first.calls);
  const replies = [];
  f.a.hub.waitForInvocation("demo-1", value => replies.push(value));
  const output = await f.a.turn([...f.messages, card, first]);
  assert.deepEqual(output.map(e => e.type), ["delta", "done"]);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].result.isError, true);
  assert.match(replies[0].result.message, /缺少.*工具可能已执行.*检查文件或进程状态/u);
  assert.doesNotMatch(replies[0].result.message, /没有被调用方执行|重新发起|已超时/u);
  assert.equal(f.a.hub.settle(f.jam, second.toolCallId, { content: "late" }), false);
  assert.equal(f.a.calls.send.length + f.a.calls.interrupt.length, 0);
});

test("同批包含超时和仍挂起的工具时拒绝整批，只报告能确认的超时，不结算其他调用", async t => {
  const f = await heldReplay(t, { count: 2 });
  const [card, first, second] = f.batch(f.first.calls);
  const hub = f.a.hub;
  const early = hub.findByCallId(first.toolCallId);
  const later = hub.findByCallId(second.toolCallId);
  early.createdAt = later.createdAt - 5000;
  hub.now = () => early.createdAt + hub.waitMs + 1;
  hub.sweepToolTimeouts(f.jam);
  await assert.rejects(f.a.turn([...f.messages, card, second, first]),
    { status: 409, retryable: false, message: /超时.*600 秒.*避免重复操作/u });
  assert.equal(hub.findByCallId(second.toolCallId), later);
  assert.equal(f.replies.length, 1);
  assert.equal(f.a.calls.send.length + f.a.calls.interrupt.length, 0);
  const output = await f.a.turn([...f.messages, card, second]);
  assert.deepEqual(output.map(e => e.type), ["delta", "done"]);
  assert.deepEqual(f.replies.map(([index]) => index), [0, 1]);
});

for (const point of ["ensure", "subscribed", "preflight"]) {
  test("持锁期间原待办失效不得误报结算或清空并行调用 " + point, async t => {
    const f = await heldReplay(t, { count: 2 });
    const [card, first, second] = f.batch(f.first.calls);
    const entry = f.a.conversations.getResponse("first");
    const before = f.snapshot();
    const cancel = () => f.a.hub.fail(f.jam, first.toolCallId, "cancelled");
    const messages = [...f.messages, card, first, second];
    const run = { responseId: "cancelled" };
    if (point === "ensure") {
      f.a.chat.options.device.ensure = async () => { cancel(); return { id: "device_1" }; };
    } else if (point === "subscribed") {
      f.a.chat.options.realtime.stream = async function* ({ onSubscribed }) {
        cancel();
        onSubscribed();
        yield { type: "delta", text: "unexpected" };
        yield { type: "done" };
      };
    }
    const invoke = async () => {
      if (point !== "preflight") return f.a.turn(messages, run);
      const events = await f.a.chat.openAttachmentStream(session, { model: "m", messages, tools: CLIENT_TOOLS }, {
        ...run, conversation: { sessionId: "reload" }, uploadFiles: async () => assert.fail("unexpected upload"),
      });
      cancel();
      return collect(events);
    };
    await assert.rejects(invoke(), { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/ });
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.a.conversations.getResponse("first"), entry);
    assert.equal(entry.busy, false);
    assert.equal(f.a.hub.findByCallId(second.toolCallId)?.jamId, f.jam);
    assert.equal(f.replies.length, 1);
    assert.equal(f.a.calls.send.length + f.a.calls.interrupt.length + f.a.counters.reads, 0);
  });
}

test("独立进程读取旧快照和同一防重表，不接管在途调用", async t => {
  const f = await heldReplay(t);
  const input = [...f.messages, ...f.batch(f.first.calls)];
  const before = f.snapshot();
  const child = `
    import { readFileSync } from "node:fs";
    import { ChatUseCase } from "./src/capy/application/chat.mjs";
    import { ConversationRegistry } from "./src/capy/application/conversation.mjs";
    import { ToolBridgeHub } from "./src/capy/application/tool-bridge.mjs";
    const { doc, messages, invocationLedgerFile } = JSON.parse(readFileSync(0, "utf8"));
    const counts = { device: 0, reads: 0, writes: 0, changes: 0, rejected: 0 };
    const store = { loadAll: () => [doc], save() { counts.writes++; }, remove() { counts.writes++; } };
    const conversations = new ConversationRegistry({ store });
    const entry = conversations.getResponse("first");
    const toolBridge = new ToolBridgeHub({ invocationLedgerFile });
    const prior = toolBridge.invocations.lookup("demo-0", { jamId: entry.jamId }).entry;
    counts.digestOnly = Boolean(prior?.ledgerKey && prior.settled && !prior.callId);
    const change = () => { counts.changes++; };
    const chat = new ChatUseCase({
      conversations, toolBridge, realtime: {}, clock: { now: Date.now },
      device: { async ensure() { counts.device++; return { id: "device_1" }; } },
      app: { getJam() { counts.reads++; }, createJam: change, sendMessage: change, interruptJam: change },
    });
    chat.sessionJwt = async () => {};
    for (let i = 0; i < 6; i++) {
      try {
        await Array.fromAsync(chat.stream({ uid: "user_1", orgId: "org_1" }, { model: "m", messages },
          { conversation: { sessionId: "reload" } }));
      } catch (error) {
        if (error.status === 409 && error.retryable === false && /工具可能已执行/u.test(error.message)) counts.rejected++;
      }
    }
    const lease = await conversations.acquire(entry.key);
    const retained = !lease.busy && lease.entry === entry && entry.heldTool;
    lease.release();
    process.stdout.write(JSON.stringify({ ...counts, retained }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", child], {
    cwd: new URL("../", import.meta.url), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 10_000,
    input: JSON.stringify({ doc: before, messages: input, invocationLedgerFile: f.invocationLedgerFile }),
  });
  assert.deepEqual(JSON.parse(out), { device: 0, reads: 0, writes: 0, changes: 0, rejected: 6, retained: true, digestOnly: true });
  assert.equal(f.a.hub.findByInvocationId("demo-0", { jamId: f.jam })?.callId, f.first.calls[0].id);
  assert.equal((await f.a.turn(input)).at(-1).type, "done");
  assert.deepEqual(f.replies, [[0, "ok"]]);
});

for (const mode of ["reference", "conversation"]) {
  test("完整回填允许系统消息移位并只处理已验证的增量 " + mode, async t => {
    const conversation = { conversationId: "delta" };
    const f = await heldReplay(t, { conversation });
    const run = { deltaInput: true };
    if (mode === "reference") run.reuseEntry = f.a.conversations.getResponse("first");
    const input = [{ role: "developer", content: "moved" }, ...f.messages, ...f.batch(f.first.calls)];
    const output = await f.a.turn(input, run);
    assert.deepEqual(output.map(event => event.type), ["delta", "done"]);
    assert.deepEqual(f.replies, [[0, "ok"]]);
    assert.equal(f.a.calls.send.length + f.a.counters.reads, 0);
  });
}

test("回填不能越过仍由别的请求持有的会话锁", async t => {
  const f = await heldReplay(t);
  const registry = f.a.conversations;
  const entry = registry.getResponse("first");
  const lock = await registry.acquire(entry.key);
  t.after(lock.release);
  const acquire = registry.acquire.bind(registry);
  t.mock.method(registry, "acquire", key => acquire(key, { waitMs: 0 }));
  const input = [...f.messages, ...f.batch(f.first.calls)];
  for (const run of [{}, { reuseEntry: entry, deltaInput: true }]) {
    await assert.rejects(f.a.turn(input, run), { status: 503, message: /本地会话已有请求/ });
    assert.equal(lock.isCurrent(), true);
  }
  assert.equal(f.a.counters.reads, 0);
  assert.equal(f.replies.length, 0);
  lock.release();
  assert.equal((await f.a.turn(input)).at(-1).type, "done");
  assert.equal(f.replies.length, 1);
});

test("上一响应尚未关闭时，第二次订阅不丢失，旧响应退出不关闭新订阅", async t => {
  const f = await heldReplay(t, { count: 2, rounds: 2 });
  const register = f.a.hub.settle.bind(f.a.hub);
  t.mock.method(f.a.hub, "settle", (...args) => {
    const ok = register(...args);
    if (f.replies.length === 2) f.a.hold();
    return ok;
  });
  const previous = [...f.messages, ...f.batch(f.first.calls)];
  const stream = f.a.chat.stream(session, { model: "m", messages: previous, tools: CLIENT_TOOLS },
    { conversation: { sessionId: "reload" } });
  const { value } = await stream.next();
  assert.equal(value.type, "tool");
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.a.chat.options.realtime.stream = async function* ({ onSubscribed }) {
    onSubscribed();
    started.resolve();
    await finish.promise;
    yield { type: "delta", text: "ok" };
    yield { type: "done" };
  };
  const output = f.a.turn([...previous, ...f.batch(value.calls)]);
  await started.promise;
  const current = f.a.hub.sessionOf(f.jam);
  await stream.return();
  assert.equal(f.a.hub.sessionOf(f.jam), current);
  finish.resolve();
  assert.deepEqual((await output).map(e => e.type), ["delta", "done"]);
  assert.equal(f.replies.length, 3);
});

test("订阅交接：正文结束后立即追问，旧生成器晚退出不影响新工具", async t => {
  const f = await heldReplay(t);
  const { chat, hub } = f.a;
  const history = [...f.messages, ...f.batch(f.first.calls)];
  const old = chat.stream(session, { model: "m", messages: history, tools: CLIENT_TOOLS },
    { conversation: { sessionId: "reload" } });
  t.after(() => old.return());
  assert.equal((await old.next()).value.type, "delta");
  assert.equal((await old.next()).value.type, "done");
  const previous = hub.sessionOf(f.jam);
  const send = chat.options.app.sendMessage;
  chat.options.app.sendMessage = async (...args) => {
    const sent = await send(...args);
    f.a.hold();
    return sent;
  };
  const next = [...history, { role: "assistant", content: "ok" }, { role: "user", content: "再检查一次" }];
  const events = await f.a.turn(next);
  await old.return();
  assert.ok(previous === null);
  assert.deepEqual(events.map(e => e.type), ["delta", "tool"]);
  const tool = events.at(-1);
  assert.equal(hub.pendingFor(f.jam).length, 1);
  assert.equal(f.replies.length, 1);
  chat.options.app.sendMessage = send;
  assert.equal((await f.a.turn([...next, ...f.batch(tool.calls)])).at(-1).type, "done");
  assert.equal(f.replies.length, 2);
});

test("订阅交接：取消后的中断返回前不能让下一轮取得原线程", async t => {
  const f = await heldReplay(t);
  const { chat, conversations, hub } = f.a;
  const entry = conversations.getResponse("first");
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  chat.options.app.interruptJam = async () => { started.resolve(); await finish.promise; };
  const messages = [...f.messages, ...f.batch(f.first.calls)];
  const old = chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS },
    { conversation: { sessionId: "reload" } });
  assert.equal((await old.next()).value.type, "delta");
  const closing = old.return();
  await started.promise;
  const during = await conversations.acquire(entry.key);
  if (!during.busy) during.release();
  finish.resolve();
  await closing;
  assert.equal(during.busy, true);
  assert.equal(hub.sessionOf(f.jam), null);
  const after = await conversations.acquire(entry.key);
  assert.ok(after.isCurrent());
  after.release();
});

for (const mode of ["abort", "timeout", "closed", "rate-limit", "connection-error"]) {
  test("订阅交接：回填未获得订阅确认时保留整批待办 " + mode, async t => {
    const f = await heldReplay(t, { count: 2 });
    const { chat, calls, hub } = f.a;
    const input = [...f.messages, ...f.batch(f.first.calls)];
    const before = f.snapshot();
    const controller = new AbortController();
    const original = chat.options.realtime.stream;
    const refused = new CapyError("rate_limited", "limited", { retryAfterMs: 3200 });
    const log = t.mock.method(chat.options.logger, "event");
    const started = Promise.withResolvers();
    chat.options.realtime.stream = async function* ({ signal }) {
      started.resolve();
      if (mode === "rate-limit") { yield { type: "error", error: refused }; return; }
      if (mode === "connection-error") throw new Error("offline");
      if (mode === "closed") return;
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    };
    const wait = JamSession.prototype.waitSubscribed;
    const short = t.mock.method(JamSession.prototype, "waitSubscribed", function () {
      return wait.call(this, mode === "abort" ? 1000 : 20);
    });
    const timer = setTimeout(() => controller.abort(), 1500);
    t.after(() => clearTimeout(timer));
    const result = f.a.turn(input, { signal: controller.signal });
    await started.promise;
    if (mode === "abort") controller.abort();
    await assert.rejects(result, mode === "abort" ? { name: "AbortError" }
      : mode === "rate-limit" ? error => error === refused : { status: 503 });
    clearTimeout(timer);
    short.mock.restore();
    assert.equal(f.replies.length, 0);
    assert.equal(calls.send.length + calls.interrupt.length, 0);
    assert.equal(hub.sessionOf(f.jam), null);
    assert.equal(hub.pendingFor(f.jam).length, 2);
    assert.equal(f.a.conversations.getResponse("first").busy, false);
    assert.deepEqual(f.snapshot(), before);
    const failures = log.mock.calls.filter(c => c.arguments[0] === "bridge_subscription_failed");
    if (mode === "abort") assert.equal(failures.length, 0);
    else {
      const reason = { timeout: "ack_timeout", closed: "stream_ended", "rate-limit": "upstream_error",
        "connection-error": "connection_error" }[mode];
      assert.equal(failures.length, 1);
      const { elapsedMs, request, ...fields } = failures[0].arguments[1];
      assert.ok(Number.isInteger(elapsedMs) && elapsedMs >= 0);
      assert.ok(Number.isInteger(request));
      assert.deepEqual(fields, { reason, count: 2 });
    }
    chat.options.realtime.stream = original;
    assert.equal((await f.a.turn(input)).at(-1).type, "done");
    assert.deepEqual(f.replies, [[0, "ok"], [1, "ok"]]);
  });
}

test("订阅交接：慢握手在同一连接确认后才结算，不额外重发结果", async t => {
  const f = await heldReplay(t);
  const { chat, hub, calls } = f.a;
  const started = Promise.withResolvers();
  const ack = Promise.withResolvers();
  let subscriptions = 0;
  chat.options.realtime = {
    connectTimeoutMs: 12_000,
    async *stream({ onOpen, onSubscribed }) {
      subscriptions++;
      started.resolve(onOpen);
      await ack.promise;
      onSubscribed();
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = f.a.turn([...f.messages, ...f.batch(f.first.calls)]);
  const outcome = result.catch(error => error.status);
  const opened = await started.promise;
  t.mock.timers.tick(6500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hub.pendingFor(f.jam).length, 1);
  assert.equal(f.replies.length, 0);
  opened?.();
  ack.resolve();
  const output = await outcome;
  assert.ok(Array.isArray(output));
  assert.equal(output.at(-1).type, "done");
  assert.equal(subscriptions, 1);
  assert.deepEqual(f.replies, [[0, "ok"]]);
  assert.equal(calls.send.length + calls.interrupt.length, 0);
});

test("订阅交接：上一订阅只消费第一批时，排在后面的工具在下一轮交付", async t => {
  const f = await heldReplay(t);
  const { hub } = f.a;
  const context = hub.contextOf(f.jam);
  for (let i = 0; i < 2; i++) {
    f.a.hold();
    hub.emitHeld(context, { type: "held_tool", calls: hub.flushHeld(f.jam) });
  }
  let history = f.messages;
  let tool = f.first;
  for (let i = 0; i < 3; i++) {
    assert.equal(tool.type, "tool");
    assert.deepEqual(tool.calls.map(call => call.id), [f.held[i].callId]);
    history = [...history, ...f.batch(tool.calls)];
    const events = await f.a.turn(history);
    if (i === 2) assert.equal(events.at(-1).type, "done");
    tool = events[0];
  }
  assert.deepEqual(f.replies, [[0, "ok"], [1, "ok"], [2, "ok"]]);
  assert.equal(hub.hasPending(f.jam), false);
});

test("订阅交接：客户端暂停读取正文期间到达的工具必须先于结束事件交付", async t => {
  const f = await heldReplay(t);
  const { chat, hub } = f.a;
  const messages = [...f.messages, ...f.batch(f.first.calls)];
  const stream = chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS },
    { conversation: { sessionId: "reload" } });
  assert.equal((await stream.next()).value.type, "delta");
  const current = hub.sessionOf(f.jam);
  await current.pump;
  assert.equal(current.queue.closed, true);
  f.a.hold();
  const context = hub.contextOf(f.jam);
  hub.emitHeld(context, { type: "held_tool", calls: hub.flushHeld(f.jam) });
  const { value } = await stream.next();
  await stream.return();
  assert.equal(value.type, "tool");
  assert.deepEqual(value.calls.map(call => call.id), [f.held[1].callId]);
  assert.equal(f.replies.length, 1);
  const next = await f.a.turn([...messages, ...f.batch(value.calls)]);
  assert.deepEqual(next.map(event => event.type), ["delta", "done"]);
  assert.equal(f.replies.length, 2);
});

test("订阅交接：订阅失败前排队的工具只能在下一次有效回填后交付一次", async t => {
  const f = await heldReplay(t);
  const { chat, hub } = f.a;
  const messages = [...f.messages, ...f.batch(f.first.calls)];
  f.a.hold();
  const context = hub.contextOf(f.jam);
  hub.emitHeld(context, { type: "held_tool", calls: hub.flushHeld(f.jam) });
  const original = chat.options.realtime.stream;
  chat.options.realtime.stream = async function* () {};
  for (let i = 0; i < 3; i++) {
    await assert.rejects(f.a.turn(messages), { status: 503 });
    assert.equal(f.replies.length, 0);
    assert.equal(context.pendingEvents.length, 1);
  }
  chat.options.realtime.stream = original;
  const next = await f.a.turn(messages);
  assert.deepEqual(next.map(event => event.type), ["tool"]);
  assert.deepEqual(next[0].calls.map(call => call.id), [f.held[1].callId]);
  const done = await f.a.turn([...messages, ...f.batch(next[0].calls)]);
  assert.deepEqual(done.map(event => event.type), ["delta", "done"]);
  assert.deepEqual(f.replies, [[0, "ok"], [1, "ok"]]);
});

test("失联后只重复旧回填与答复，没有新问题时不交给空闲线程", async t => {
  const f = await heldReplay(t);
  const b = f.host({ status: "idle" });
  const entry = b.conversations.getResponse("first");
  const input = [...f.messages, ...f.batch(f.first.calls), { role: "assistant", content: "past" }];
  assert.equal(await b.attempt(input), "unconfirmed");
  await assertUntouched(b, entry);
});

async function timeoutReplay(t, options, beforeTimeout) {
  const f = await heldReplay(t, options);
  const { hub, chat, conversations } = f.a;
  const last = hub.findByCallId(f.held.at(-1).callId);
  beforeTimeout?.(f);
  hub.now = () => last.createdAt + 600_001;
  hub.sweepToolTimeouts(f.jam);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hub.hasPending(f.jam), false);
  chat.options.app.getJam = async () => {
    f.a.counters.reads++;
    return { id: f.jam, status: "idle", ask: null };
  };
  const entry = conversations.getResponse("first");
  const question = { role: "user", content: "检查后继续" };
  const late = [...f.messages, ...f.batch(f.first.calls)];
  late.at(-1).content = "private-output";
  return { ...f, late, entry, question, input: [...late, question] };
}

test("同一桥实例确认超时后，98→100→101 只在原线程发送新增问题", async t => {
  const f = await timeoutReplay(t, { size: 98 });
  const { late, input, entry } = f;
  assert.equal(late.length, 100);
  for (let i = 0; i < 6; i++) assert.equal(await f.a.attempt(late), "unconfirmed");
  assert.equal(f.a.counters.reads + f.a.counters.uploads, 0);
  assert.equal(input.length, 101);
  const output = await f.a.turn(input, { responseId: "after-timeout" });

  assert.deepEqual(output.map(event => event.type), ["delta", "done"]);
  assert.equal(f.a.calls.create.length, 1);
  assert.equal(f.a.calls.send.length, 1);
  assert.equal(f.a.calls.send[0].jamId, f.jam);
  assert.match(f.a.calls.send[0].input.text, /上一次工具调用已达到本地等待上限.*核实文件或进程状态/u);
  assert.match(f.a.calls.send[0].input.text, /检查后继续/u);
  assert.doesNotMatch(f.a.calls.send[0].input.text, /sample|echo|private-output/u);
  assert.equal(entry.sentCount, 101);
  assert.equal(entry.heldTool, false);
  assert.equal(f.a.conversations.getResponse("after-timeout"), entry);
  for (let i = 0; i < 6; i++) await assert.rejects(f.a.turn(input), toolConflict);
  assert.equal(f.a.calls.send.length, 1);
  assert.equal(f.a.counters.reads, 1);
  assert.equal(f.a.calls.interrupt.length, 1);
  const next = [...input, { role: "assistant", content: "ok" }, { role: "user", content: "下一步" }];
  assert.equal((await f.a.turn(next)).at(-1).type, "done");
  assert.equal(f.a.calls.send[1].input.text, "下一步");
  assert.equal(entry.busy, false);
  assert.equal(f.a.hub.hasPending(f.jam), false);
  assert.equal(f.replies.length, 1, "旧超时只结算一次，迟到结果不能再次结算");
});

test("超时回填带有歧义历史改写时仍拒绝，不跳过未核对的前缀", async t => {
  const f = await timeoutReplay(t, { size: 98, checkpoint: false });
  const input = [...f.late, ...Array(3).fill({ role: "developer", content: "context" }), f.question];
  input[1] = { ...input[1], content: "changed-history" };
  assert.equal(input.length, 104);
  await assert.rejects(f.a.turn(input), { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/ });
  assert.equal(f.a.counters.probes, 0);
  assert.equal(f.a.calls.send.length, 0);
  assert.equal(f.a.calls.create.length, 1);
  assert.equal(f.a.hub.hasPending(f.jam), false);
});

test("工具历史失配：重载后 98→104→106 连续追问保留映射，指明分支和引用办法", async t => {
  const f = await timeoutReplay(t, { size: 98, checkpoint: false });
  const before = f.snapshot();
  const b = f.host({ status: "idle" });
  const entry = b.conversations.getResponse("first");
  assert.equal(entry.sentCount, 98);
  assert.equal(entry.msgDigests, undefined, "重载后没有逐条摘要");
  const settle = t.mock.method(b.hub, "settle");
  const log = t.mock.method(b.chat.options.logger, "event");
  // 仅模拟前缀冲突和两轮长度，不假定实机改了哪条消息。
  const input = [...f.late, ...Array(2).fill({ role: "developer", content: "context" })];
  input[1] = { role: "user", content: "changed-history" };
  for (const question of ["继续", "private-question"]) {
    input.push({ role: "developer", content: "context" }, { role: "user", content: question });
    await assert.rejects(b.turn(input, {
      responseId: "unexpected",
      uploadFiles: async () => { b.counters.uploads++; return []; },
    }), error => {
      assert.equal(error.kind, "invalid_request");
      assert.equal(error.status, 409);
      assert.equal(error.retryable, false);
      assert.match(error.message, /前文.*原会话.*不符.*工具结果/u);
      assert.match(error.message, /重复.*继续.*无法/u);
      assert.match(error.message, /故障前.*完整答复.*在新对话中分支.*引用原对话.*目标/u);
      assert.match(error.message, /工具可能已执行.*检查文件或进程状态.*避免重复操作/u);
      assert.doesNotMatch(error.message, /用新消息说明|超时|重载|changed-history|private-|echo sample/u);
      assert.ok(!error.message.includes(f.first.calls[0].id));
      return true;
    });
    await assertUntouched(b, entry);
    assert.deepEqual(f.snapshot(), before);
  }
  const invalid = log.mock.calls.filter(c => c.arguments[0] === "reuse_invalid")
    .map(({ arguments: [, fields] }) => [fields.reason, fields.messages, fields.sentCount]);
  assert.deepEqual(invalid, [["prefix_changed", 104, 98], ["prefix_changed", 106, 98]]);
  assert.equal(settle.mock.callCount(), 0);
  assert.equal(f.replies.length, 1);
});

test("工具历史失配：尾部有新问题时创建独立线程，旧回填不重交付且可继续追问", async t => {
  const f = await timeoutReplay(t, { size: 98, checkpoint: true });
  const b = f.host({ status: "idle" });
  const original = b.conversations.getResponse("first");
  b.chat.options.ids.ulid = () => "01J0000000000000000000999";
  const oldReplies = f.replies.length;
  const input = [...f.late, { role: "developer", content: "context" }, { role: "user", content: "请说明现在可以安全做什么" }];
  input[1] = { role: "user", content: "changed-history" };

  const first = await b.turn(input, { responseId: "recovered-1" });
  assert.deepEqual(first.map(event => event.type), ["delta", "delta", "done"]);
  assert.match(first[1].text, /可能已生效.*核实/);
  assert.equal(b.calls.create.length, 1);
  assert.equal(b.calls.send.length, 0);
  assert.equal(f.replies.length, oldReplies, "旧工具结果不能在新线程中再次结算");
  assert.equal(b.hub.hasPending(original.jamId), false);
  const recovered = b.conversations.getResponse("recovered-1");
  assert.ok(recovered);
  assert.notEqual(recovered.jamId, original.jamId);
  assert.equal(b.conversations.getResponse("first"), original);
  assert.doesNotMatch(b.calls.create[0].input.message, /private-output|TOOL-CALLS|demo-0/u);

  const next = [...input, { role: "assistant", content: first.map(e => e.text).join("") }, { role: "user", content: "下一步" }];
  const second = await b.turn(next, { responseId: "recovered-2" });
  assert.deepEqual(second.map(event => event.type), ["delta", "done"]);
  assert.equal(b.calls.create.length, 1);
  assert.equal(b.calls.send.length, 1);
  assert.equal(b.calls.send[0].jamId, recovered.jamId);
  assert.equal(b.calls.send[0].input.text, "下一步");
  assert.equal(b.conversations.getResponse("recovered-2"), recovered);
});

function conflictingInput(f, twice = false) {
  const input = [...f.late, ...Array(3).fill({ role: "developer", content: "context" }), { role: "user", content: "继续" }];
  input[3] = { role: "user", content: "updated-history" };
  if (twice) input.push({ role: "developer", content: "context" }, { role: "user", content: "继续" });
  return input;
}

function recoveryHost(f, status = "idle") {
  const b = f.host({ status });
  let n = 100;
  b.chat.options.ids.ulid = () => "candidate-" + n++;
  return b;
}

for (const size of [104, 106]) {
  test("工具历史失配：98→" + size + " 文本恢复只创建一次，重载后能再问同样的问题并回填新工具", async t => {
    const f = await timeoutReplay(t, { size: 98, disk: true });
    const input = conflictingInput(f, size === 106);
    assert.equal(input.length, size);
    const b = recoveryHost(f);
    const first = await b.turn(input, { responseId: "new" });
    assert.deepEqual(first.map(e => e.type), ["delta", "delta", "done"]);
    const fresh = recoveryHost(f);
    const entry = fresh.conversations.getResponse("new");
    assert.equal(entry.sentCount, size);
    assert.equal(entry.rotationHistoryComplete, false);
    assert.equal(fresh.conversations.getResponse("first").jamId, f.jam);
    for (let i = 0; i < 6; i++) await assert.rejects(fresh.turn(input), toolConflict);
    await assert.rejects(fresh.turn(conflictingInput(f, true)), toolConflict);
    assert.equal(b.calls.create.length, 1);
    assert.equal(b.counters.probes, 1);
    assert.equal(fresh.calls.create.length + fresh.calls.send.length + fresh.counters.probes, 0);
    const again = [...input, { role: "assistant", content: first.map(e => e.text).join("") }, { role: "user", content: "继续" }];
    await assert.rejects(fresh.turn(again, { clientWorkDir: "F:/project/other" }), { status: 400, message: /当前工作目录与恢复时不符/ });
    const results = [];
    const send = fresh.chat.options.app.sendMessage;
    fresh.chat.options.app.sendMessage = async (...args) => {
      const result = await send(...args);
      assert.ok(fresh.hub.hold(entry.jamId, { invocationId: "new-read", handler: "read", params: { path: "example" },
        respond: value => results.push(value) }).held);
      return result;
    };
    fresh.chat.options.app.getJam = async () => ({ id: entry.jamId, status: "idle" });
    const answer = await fresh.turn(again);
    const tool = answer.find(e => e.type === "tool");
    assert.equal(tool.calls.length, 1);
    const last = await fresh.turn([...again, ...f.batch(tool.calls)]);
    assert.equal(last.at(-1).type, "done");
    assert.equal(results.length, 1);
    assert.equal(f.replies.length, 1);
    assert.equal(fresh.calls.send.length, 1);
    assert.equal(fresh.calls.send[0].jamId, entry.jamId);
    assert.equal(fresh.calls.send[0].input.text, "继续");
    assert.equal(fresh.calls.create.length + fresh.calls.interrupt.length, 0);
  });
}

function insertedClockInput(f) {
  const clock = { role: "user", content: "<system-reminder>\nTime sampled while preparing turn 2, step 1\n</system-reminder>" };
  const input = [...f.late, ...Array(3).fill({ role: "developer", content: "context" }), f.question];
  input.splice(77, 0, clock);
  assert.equal(input.length, 105);
  return input;
}

test("工具历史失配：98→105 旧快照仅多出独立时间提醒，核实原前缀后恢复并续聊", async t => {
  const f = await timeoutReplay(t, { size: 98, checkpoint: false });
  const input = insertedClockInput(f);
  const b = recoveryHost(f);
  const original = b.conversations.getResponse("first");
  b.conversations.now = () => original.lastUsed + 3_600_000;
  const uploads = [];
  const out = await b.turn(input, { responseId: "fresh", uploadFiles: async (_start, _end, indexes) => {
    uploads.push(...indexes);
    return [];
  } });
  assert.equal(out.at(-1).type, "done");
  assert.equal(b.counters.reads, 1);
  assert.equal(b.calls.create.length, 1);
  assert.equal(b.calls.send.length, 0);
  assert.equal(b.calls.interrupt.length, 0);
  assert.equal(f.replies.length, 1);
  assert.doesNotMatch(b.calls.create[0].input.message, /Time sampled|private-output|echo sample/);
  assert.ok(uploads.includes(98) && uploads.includes(104) && !uploads.includes(77));
  const branch = b.conversations.getResponse("fresh");
  assert.equal(branch.sentCount, 105);
  assert.equal(b.conversations.getResponse("first"), original);
  const reply = out.filter(e => e.type === "delta").map(e => e.text).join("");
  const next = await b.turn([...input, { role: "assistant", content: reply }, { role: "user", content: "下一步" }]);
  assert.equal(next.at(-1).type, "done");
  assert.equal(b.calls.send.length, 1);
  assert.equal(b.calls.send[0].jamId, branch.jamId);
  assert.equal(b.calls.send[0].input.text, "下一步");
});

test("工具历史失配：98→105 不跳过新增问题、夹带正文的提醒或其他历史改写", async t => {
  const f = await timeoutReplay(t, { size: 98, checkpoint: false });
  const b = recoveryHost(f);
  const original = b.conversations.getResponse("first");
  b.conversations.now = () => original.lastUsed + 3_600_000;
  const log = t.mock.method(b.chat.options.logger, "event");
  for (const mode of ["question", "suffix", "embedded", "other", "attachment"]) {
    const input = insertedClockInput(f);
    if (mode === "question") input[77].content = "private-question";
    if (mode === "suffix") input[77].content += "\nprivate-question";
    if (mode === "embedded") input[77].content = input[77].content.replace("step 1", "step 1: private-question");
    if (mode === "other") input[3] = { role: "user", content: "private-change" };
    if (mode === "attachment") input[77].content = [{ type: "text", text: input[77].content }, { type: "image_url" }];
    await assert.rejects(b.turn(input), toolConflict);
    await assertUntouched(b, original);
  }
  const blocked = log.mock.calls.filter(c => c.arguments[0] === "bridge_recovery_blocked");
  assert.equal(blocked.length, 5);
  for (const c of blocked) assert.deepEqual(c.arguments[1], {
    reason: "history_count", legacy: true, messages: 105, sentCount: 98, priorCount: 97, prefixCount: 98,
  });
});

test("工具历史失配：旧快照拒绝点按类别记录，不含调用、正文、路径或摘要", async t => {
  const f = await timeoutReplay(t, { size: 98, checkpoint: false });
  const b = recoveryHost(f);
  const original = b.conversations.getResponse("first");
  const log = t.mock.method(b.chat.options.logger, "event");
  for (const reason of ["legacy_wait", "legacy_reply", "legacy_first", "legacy_tail", "legacy_root", "already_attempted"]) {
    const input = structuredClone(conflictingInput(f));
    b.conversations.now = () => original.lastUsed + (reason === "legacy_wait" ? 100 : 3_600_000);
    if (reason === "legacy_reply") input[98].toolCalls[0].arguments = "{}";
    if (reason === "legacy_first") input[1].content = "private-first";
    if (reason === "legacy_tail") input[97].content = "private-tail";
    if (reason === "already_attempted") original.recoveryAttempt = true;
    await assert.rejects(b.turn(input, reason === "legacy_root" ? { clientWorkDir: "F:/project/other" } : {}), toolConflict);
    await assertUntouched(b, original);
    assert.deepEqual(log.mock.calls.at(-1).arguments, ["bridge_recovery_blocked", {
      reason, legacy: true, messages: 104, sentCount: 98,
    }]);
  }
});

test("工具历史失配：多出时间提醒仍须核实原桥超时、目录和批次", async t => {
  const f = await timeoutReplay(t, { size: 98 });
  const b = recoveryHost(f);
  const original = b.conversations.getResponse("first");
  const log = t.mock.method(b.chat.options.logger, "event");
  for (const reason of ["timeout_unconfirmed", "root_mismatch", "batch_mismatch"]) {
    const input = structuredClone(insertedClockInput(f));
    original.toolRecovery.timedOut = reason !== "timeout_unconfirmed";
    if (reason === "batch_mismatch") input[99].toolCalls[0].id = input[100].toolCallId = "other";
    const run = reason === "root_mismatch" ? { clientWorkDir: "F:/project/other" } : {};
    await assert.rejects(b.turn(input, run), toolConflict);
    await assertUntouched(b, original);
    assert.deepEqual(log.mock.calls.at(-1).arguments, ["bridge_recovery_blocked", {
      reason, legacy: false, messages: 105, sentCount: 98,
    }]);
  }
  assert.equal((await b.turn(insertedClockInput(f))).at(-1).type, "done");
  assert.equal(b.calls.create.length, 1);
});

test("宿主换代失联：未超时 held 工具带具体新问题走隔离文字恢复，不重放旧工具且后续可正常续聊", async t => {
  for (const mode of ["disposed", "dead-pid"]) {
    const f = await heldReplay(t, { size: 98, disk: true });
    const batch = f.batch(f.first.calls);
    batch.at(-1).content = "private-host-restart-output";
    const bare = [...f.messages, ...batch];
    const recoveredInput = [...bare, { role: "user", content: "请先核实刚才命令状态，再继续下一步" }];

    // 旧宿主仍存活且未 dispose 时，新实例绝不抢走未完成的调用。
    const bOverlap = recoveryHost(f, "idle");
    assert.equal(bOverlap.conversations.isHostRestartedHeld(bOverlap.conversations.getResponse("first")), false);
    await assert.rejects(bOverlap.turn(recoveredInput), toolConflict);
    await assertUntouched(bOverlap, bOverlap.conversations.getResponse("first"));

    // 模拟前代宿主退出：优雅重载走 dispose 标记，强杀/崩溃则原 ownerPid 已退出（ESRCH）。
    if (mode === "disposed") {
      f.a.conversations.markHeldToolsDisposed();
    } else {
      const deadEntry = f.a.conversations.getResponse("first");
      deadEntry.ownerPid = process.pid + 100_000;
      f.a.conversations.persistAccount(deadEntry.accountKey);
    }
    const loadRestarted = (status) => {
      const h = recoveryHost(f, status);
      if (mode === "dead-pid") h.conversations.isOwnerExited = pid => pid === process.pid + 100_000;
      return h;
    };

    // 旧线程尚未停止时只读探测返回 503，不建新线程也不改快照。
    const bRunning = loadRestarted("running");
    const originalRunning = bRunning.conversations.getResponse("first");
    assert.equal(originalRunning.heldTool, true);
    assert.equal(originalRunning.toolRecovery.timedOut, false);
    assert.equal(bRunning.conversations.isHostRestartedHeld(originalRunning), true);
    await assert.rejects(bRunning.turn(recoveredInput), { status: 503, message: /远端会话仍在运行/ });
    assert.equal(bRunning.calls.create.length, 0);
    assert.equal(bRunning.counters.probes, 1);
    assert.ok(bRunning.counters.reads >= 1);
    assert.equal(originalRunning.recoveryAttempt, undefined);

    // 未带新问题的旧回填仍被 400 拒绝，绝不重放。
    const b = loadRestarted("idle");
    const original = b.conversations.getResponse("first");
    assert.equal(await b.attempt(bare), "unconfirmed");
    await assertUntouched(b, original);

    // 原线程确认 idle 且用户追加具体新问题：首轮纯文字隔离恢复，排除未确认工具批次并持久化 recoveryAttempt。
    const first = await b.turn(recoveredInput, { responseId: "host-recovered-1" });
    assert.deepEqual(first.map(e => e.type), ["delta", "delta", "done"]);
    assert.match(first[1].text, /可能已生效.*核实/);
    assert.equal(b.calls.create.length, 1);
    assert.equal(b.calls.send.length, 0);
    assert.equal(b.counters.reads, 1);
    assert.equal(f.replies.length, 0, "宿主换代恢复绝不重放旧工具结果");
    assert.doesNotMatch(b.calls.create[0].input.message, /private-host-restart-output|TOOL-CALLS|demo-0/u);
    const branch = b.conversations.getResponse("host-recovered-1");
    assert.ok(branch && branch.jamId !== original.jamId);
    assert.ok(original.recoveryAttempt);

    // 再次换代后重复提交同一恢复输入会被持久化 recoveryAttempt 拦截，不二次创建。
    const c = loadRestarted("idle");
    await assert.rejects(c.turn(recoveredInput), toolConflict);
    assert.equal(c.calls.create.length + c.calls.send.length + c.counters.reads, 0);

    // 第 N+2 轮正常追问与新工具回填在新分支上完全恢复正常。
    const reply = first.filter(e => e.type === "delta").map(e => e.text).join("");
    const next = [...recoveredInput, { role: "assistant", content: reply }, { role: "user", content: "核实完了，继续读取文件" }];
    const toolResults = [];
    const origSend = c.chat.options.app.sendMessage;
    c.chat.options.app.sendMessage = async (...args) => {
      const out = await origSend(...args);
      assert.ok(c.hub.hold(branch.jamId, {
        invocationId: "after-host-restart-read", handler: "read", params: { path: "example" },
        respond: value => toolResults.push(value),
      }).held);
      return out;
    };
    c.chat.options.app.getJam = async () => ({ id: branch.jamId, status: "idle" });
    const turn2 = await c.turn(next);
    const toolEv = turn2.find(e => e.type === "tool");
    assert.ok(toolEv && toolEv.calls.length === 1);
    const turn2Done = await c.turn([...next, ...f.batch(toolEv.calls)]);
    assert.equal(turn2Done.at(-1).type, "done");
    assert.equal(toolResults.length, 1);
    assert.equal(f.replies.length, 0);
    assert.equal(c.calls.send.length, 1);
    assert.equal(c.calls.send[0].jamId, branch.jamId);
    assert.equal(c.calls.send[0].input.text, "核实完了，继续读取文件");
  }
});

test("工具历史失配：旧快照核实完整助手回声、首条和末轮，目录无依据或缺前文时拒绝", async t => {
  const f = await timeoutReplay(t, { size: 98, checkpoint: false });
  const b = recoveryHost(f);
  const input = conflictingInput(f);
  const original = b.conversations.getResponse("first");
  b.conversations.now = () => original.lastUsed + 3_600_000;
  await assert.rejects(b.turn(input, { clientWorkDir: "F:/project/other" }), toolConflict);
  await assert.rejects(b.turn(input.slice(2)), toolConflict);
  const changed = structuredClone(input);
  changed[98].toolCalls[0].arguments = "{}";
  await assert.rejects(b.turn(changed), toolConflict);
  assert.equal(b.counters.probes, 0);
  assert.equal((await b.turn(input)).at(-1).type, "done");
  assert.equal(b.calls.create.length, 1);
  assert.equal(b.calls.send.length, 0);
});

test("工具历史失配：旧快照只能从可验证的用户内容中核实工作目录", async t => {
  const firstQuestion = 'Current working directory: "F:/project/demo".';
  const f = await timeoutReplay(t, { size: 98, checkpoint: false, clientWorkDir: "F:/project/demo", firstQuestion });
  const b = recoveryHost(f);
  const input = conflictingInput(f);
  const entry = b.conversations.getResponse("first");
  b.conversations.now = () => entry.lastUsed + 3_600_000;
  input[99] = { ...input[99], content: 'Current working directory: "F:/project/other".' };
  const run = { verifiedRoot: messages => {
    assert.deepEqual(messages.map(m => m.content), [firstQuestion, "sample-97"]);
    return "F:/project/demo";
  } };
  await assert.rejects(b.turn(input, { ...run, clientWorkDir: "F:/project/other" }), toolConflict);
  assert.equal(b.counters.probes, 0);
  assert.equal((await b.turn(input, run)).at(-1).type, "done");
  assert.equal(b.calls.create.length, 1);
  assert.doesNotMatch(b.calls.create[0].input.message, /project\/other/);
});

test("工具历史失配：旧快照遇到防重表在途记录，即使等待时间已过也不能分支", async t => {
  const f = await heldReplay(t, { size: 98, checkpoint: false });
  const input = conflictingInput({ late: [...f.messages, ...f.batch(f.first.calls)] });
  const b = recoveryHost(f);
  const entry = b.conversations.getResponse("first");
  b.conversations.now = () => entry.lastUsed + 600_001;
  await assert.rejects(b.turn(input), toolConflict);
  await assertUntouched(b, entry);
  assert.equal(f.a.hub.hasPending(f.jam), true);
});

test("工具历史失配：核对目录、批次及旧桥超时终态，禁止跨实例抢走未完成的调用", async t => {
  const f = await heldReplay(t, { size: 98, count: 2, clientWorkDir: "F:/project/demo" });
  const input = [...f.messages, ...f.batch(f.first.calls), { role: "user", content: "新问题" }];
  input[3] = { role: "user", content: "changed" };
  const b = recoveryHost(f);
  await assert.rejects(b.turn(input), toolConflict);
  assert.equal(b.counters.probes, 0);
  assert.equal(f.a.hub.pendingFor(f.jam).length, 2);
  f.a.hub.handleTimeout(f.jam);
  await new Promise(resolve => setImmediate(resolve));
  const c = recoveryHost(f);
  await assert.rejects(c.turn(input, { clientWorkDir: "F:/project/other" }), toolConflict);
  await assert.rejects(c.turn(input.slice(0, -1)), toolConflict);
  await assert.rejects(c.turn([...input.slice(0, -2), input.at(-1)]), toolConflict);
  await assert.rejects(c.turn([...input.slice(0, -1), { role: "user", content: "<system-reminder>Time sampled while preparing turn 3, step 1" }]), toolConflict);
  assert.equal(c.counters.probes, 0);
  assert.equal((await c.turn(input)).at(-1).type, "done");
  assert.equal(c.calls.create.length, 1);
  assert.equal(f.replies.length, 2);
});

test("工具历史失配：首轮禁止工具，保留前轮已确认的工具上下文及用户附件，隔离故障批次", async t => {
  const f = await timeoutReplay(t, { size: 98 });
  const b = recoveryHost(f);
  const input = conflictingInput(f);
  input[4] = { role: "assistant", content: "", toolCalls: [{ id: "previous", name: "read", arguments: "{}" }] };
  input[5] = { role: "tool", toolCallId: "previous", content: "earlier-result" };
  input.splice(100, 0, { role: "user", content: [
    { type: "text", text: "Attached image(s) from tool result:" }, { type: "image_url", url: "data:image/png;base64,QQ==" },
  ] });
  const create = b.chat.options.app.createJam;
  b.chat.options.app.createJam = async (...args) => {
    const thread = await create(...args);
    const ctx = b.hub.contextOf(thread.id);
    assert.equal(ctx.toolChoice, "none");
    assert.deepEqual(ctx.clientTools, []);
    const blocked = b.hub.hold(thread.id, { invocationId: "blocked", handler: "bash", params: { command: "echo ignored" } });
    assert.ok(blocked.refusal);
    assert.equal(b.hub.hasPending(thread.id), false);
    return thread;
  };
  const ids = [1, 99, 100, 104];
  const answer = await b.turn(input, { uploadFiles: async (start, end, indexes) =>
    ids.filter(i => i >= start && indexes?.has(i)).map(i => ({ fileId: String(i) })) });
  assert.equal(answer.at(-1).type, "done");
  const { message, files } = b.calls.create[0].input;
  assert.deepEqual(files.map(file => file.fileId), ["1", "104"]);
  assert.match(message, /earlier-result/);
  assert.match(message, /未确认/);
  assert.doesNotMatch(message, /private-output|echo sample|Attached image/);
  assert.equal(message.split("继续").length, 2);
});

for (const status of ["running", "waiting", "unknown", "offline", new CapyError("rate_limited", "slow")]) {
  test("工具历史失配：只读探测阻止不安全恢复 " + (status.kind ?? status), async t => {
    const f = await timeoutReplay(t, { size: 98 });
    const b = recoveryHost(f, status);
    await assert.rejects(b.turn(conflictingInput(f)), { status: status.status ?? 503 });
    assert.equal(b.counters.probes, 1);
    assert.ok(b.counters.reads <= 3);
    assert.equal(b.calls.create.length + b.calls.send.length + b.calls.interrupt.length, 0);
    assert.equal(b.conversations.getResponse("first").busy, false);
  });
}

test("工具历史失配：上传期间取消或出现新的隧道预留，清理后同一追问可以恢复", async t => {
  const f = await timeoutReplay(t, { size: 98, disk: true });
  const b = recoveryHost(f);
  const input = conflictingInput(f);
  const control = new AbortController();
  const before = f.snapshot();
  await assert.rejects(b.turn(input, { signal: control.signal, uploadFiles: async () => {
    control.abort();
    return [];
  } }), { name: "AbortError" });
  let claim;
  await assert.rejects(b.turn(input, { uploadFiles: async () => {
    claim = b.hub.invocations.begin(f.jam, { invocationId: "later", handler: "read", params: {} });
    return [];
  } }), { status: 503 });
  b.hub.invocations.release(claim.entry);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(b.calls.create.length + b.calls.interrupt.length, 0);
  const next = recoveryHost(f);
  assert.equal((await next.turn(input)).at(-1).type, "done");
  assert.equal(next.calls.create.length, 1);
});

test("工具历史失配：响应引用带增量不补猜历史，新引用能正常续聊", async t => {
  const f = await timeoutReplay(t, { size: 98, disk: true });
  const b = recoveryHost(f);
  const old = b.conversations.getResponse("first");
  await assert.rejects(b.turn([f.late.at(-1), f.question], { deltaInput: true, reuseEntry: old }), toolConflict);
  const input = conflictingInput(f);
  const answer = await b.turn(input, { responseId: "new-response" });
  assert.equal(answer.at(-1).type, "done");
  const fresh = recoveryHost(f);
  const entry = fresh.conversations.getResponse("new-response");
  assert.ok(entry && entry.jamId !== old.jamId);
  await assert.rejects(fresh.turn(input, { deltaInput: true, reuseEntry: entry }), { status: 400, message: /相同的恢复输入/ });
  fresh.chat.options.app.getJam = async () => ({ id: entry.jamId, status: "idle" });
  assert.equal((await fresh.turn([f.question], { deltaInput: true, reuseEntry: entry })).at(-1).type, "done");
  assert.equal(fresh.calls.send.length, 1);
  assert.equal(fresh.calls.send[0].jamId, entry.jamId);
  assert.equal(fresh.conversations.getResponse("first").jamId, old.jamId);
});

test("工具历史失配：同一快照两个实例同时恢复，创建期间及绑定后都不重复投递", async t => {
  const f = await timeoutReplay(t, { size: 98, disk: true });
  const a = recoveryHost(f), b = recoveryHost(f);
  const input = conflictingInput(f);
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const create = a.chat.options.app.createJam;
  a.chat.options.app.createJam = async (...args) => {
    entered.resolve();
    await finish.promise;
    return create(...args);
  };
  const pending = a.turn(input, { responseId: "candidate" });
  await entered.promise;
  try {
    await assert.rejects(b.turn(input), { status: 400 });
    await assert.rejects(recoveryHost(f).turn(conflictingInput(f, true)), toolConflict);
  } finally {
    finish.resolve();
    await pending;
  }
  assert.equal(a.calls.create.length + b.calls.create.length, 1);
  assert.equal(b.calls.send.length, 0);
  assert.equal(recoveryHost(f).conversations.getResponse("first").jamId, f.jam);
  assert.doesNotMatch(JSON.stringify(f.snapshot()), /updated-history|private-output|echo sample|继续/);
});

for (const mode of ["create", "before", "after", "abort", "commit"]) {
  test("工具历史失配：投递结果不明或绑定失败时保留旧引用，重载不重建 " + mode, async t => {
    const f = await timeoutReplay(t, { size: 98, disk: true });
    const b = recoveryHost(f);
    const input = conflictingInput(f);
    const control = new AbortController();
    const create = b.chat.options.app.createJam;
    b.chat.options.app.createJam = async (...args) => {
      const thread = await create(...args);
      if (mode === "create") throw new CapyError("upstream_timeout", "timeout");
      if (mode === "abort") control.abort();
      if (mode === "commit") b.conversations.store.commit = () => { throw new Error("save failed"); };
      return thread;
    };
    if (["before", "after"].includes(mode)) b.chat.options.realtime.stream = async function* ({ onSubscribed }) {
      onSubscribed();
      if (mode === "after") yield { type: "delta", text: "part" };
      yield { type: "error", error: new CapyError("upstream_unavailable", "closed") };
    };
    const events = [];
    try {
      for await (const event of b.chat.stream(session, { model: "m", messages: input, tools: CLIENT_TOOLS },
        { conversation: { sessionId: "reload" }, responseId: "failed", signal: control.signal })) events.push(event.type);
    } catch (error) {
      assert.match(error.name + error.message, /AbortError|timeout|保存/);
      events.push("error");
    }
    assert.deepEqual(events, mode === "after" || mode === "commit" ? ["delta", "error"] : ["error"]);
    assert.equal(b.calls.create.length, 1);
    assert.equal(b.conversations.getResponse("first").busy, false);
    const fresh = recoveryHost(f);
    assert.equal(fresh.conversations.getResponse("first").jamId, f.jam);
    assert.equal(fresh.conversations.getResponse("failed"), undefined);
    assert.ok(fresh.conversations.isRecoveryJam(b.calls.create[0].input.jamId));
    await assert.rejects(fresh.turn(input), toolConflict);
    assert.equal(fresh.calls.create.length + fresh.calls.send.length, 0);
    assert.ok(!b.calls.interrupt.includes(f.jam));
  });
}

test("线程切换：恢复候选创建期间出现同号引用，保留原引用和占位", async t => {
  const f = await timeoutReplay(t, { size: 98, disk: true });
  const b = recoveryHost(f);
  const input = conflictingInput(f);
  const original = b.conversations.getResponse("first");
  const create = b.chat.options.app.createJam;
  const failed = [];
  b.chat.options.onJamRecoveryFailed = (source, candidate) => failed.push([source, candidate]);
  b.chat.options.app.createJam = async (...args) => {
    const thread = await create(...args);
    b.conversations.bindResponse("late", original);
    return thread;
  };
  const result = await b.turn(input, { responseId: "late" });
  assert.deepEqual(result.map(e => e.type), ["delta", "error"]);
  assert.equal(b.conversations.getResponse("late"), original);
  assert.equal(original.busy, false);
  const candidate = b.calls.create[0].input.jamId;
  assert.deepEqual(failed, [[f.jam, candidate]]);
  const fresh = recoveryHost(f);
  assert.equal(fresh.conversations.getResponse("late").jamId, f.jam);
  assert.equal(fresh.conversations.isRecoveryJam(candidate), true);
  assert.equal(fresh.conversations.hasJam(candidate), false);
  await assert.rejects(fresh.turn(input), toolConflict);
  assert.equal(fresh.calls.create.length + fresh.calls.send.length, 0);
  assert.ok(!b.calls.interrupt.includes(f.jam));
});

test("工具历史失配：系统消息移位、增量或归属不符不误报前文冲突", async t => {
  const f = await heldReplay(t);
  const b = f.host({ status: "idle" });
  const entry = b.conversations.getResponse("first");
  const batch = f.batch(f.first.calls);
  const question = { role: "user", content: "继续" };
  for (const [input, run] of [
    [[{ role: "developer", content: "context" }, ...f.messages, ...batch, question], {}],
    [[batch[1], question], { reuseEntry: entry, deltaInput: true }],
    [[{ role: "user", content: "changed" }, ...batch, question], { conversationKey: entry.key, modelId: "other" }],
  ]) {
    await assert.rejects(b.turn(input, run), error => {
      assert.equal(error.status, 409);
      assert.match(error.message, /工具可能已执行/u);
      assert.doesNotMatch(error.message, /前文.*不符|在新对话中分支/u);
      return true;
    });
  }
  await assertUntouched(b, entry);
});

test("工具历史失配：挂起调用优先，恢复原前文后仍可正常结算", async t => {
  const f = await heldReplay(t);
  const input = [...f.messages, ...f.batch(f.first.calls)];
  const changed = [...input, { role: "user", content: "继续" }];
  changed[1] = { role: "user", content: "changed-history" };
  await assert.rejects(f.a.turn(changed), { status: 503, message: /待回填/u });
  assert.equal(f.a.hub.hasPending(f.jam), true);
  assert.equal(f.replies.length, 0);
  assert.equal((await f.a.turn(input)).at(-1).type, "done");
  assert.deepEqual(f.replies, [[0, "ok"]]);
  assert.equal(f.a.calls.send.length, 0);
});

for (const mode of ["subset", "reference", "wrong-id", "directory", "scope", "model", "expired", "snapshot", "reloaded"]) {
  test("超时续聊缺少完整归属时零投递 " + mode, async t => {
    const f = await timeoutReplay(t, { count: 2 });
    const target = mode === "reloaded" ? f.host({ status: "idle" }) : f.a;
    const before = f.snapshot();
    const run = {};
    let input = f.input;
    if (mode === "subset") input = [...f.messages, ...f.batch(f.first.calls.slice(0, 1)), f.question];
    if (mode === "reference") {
      input = [f.late.at(-1), f.question];
      Object.assign(run, { deltaInput: true, reuseEntry: f.entry });
    }
    if (mode === "wrong-id") input[input.length - 2] = { ...f.late.at(-1), toolCallId: "other" };
    if (mode === "directory") run.clientWorkDir = "F:/project/other";
    if (mode === "scope") run.conversation = { sessionId: "other" };
    if (mode === "model") run.modelId = "other";
    if (mode === "expired") target.hub.invocations.now = () => Date.now() + target.hub.invocations.ttl + 1;
    if (mode === "snapshot") input = [...f.late, { role: "user", content: "<system-reminder>Time sampled while preparing turn 2, step 1" }];
    await assert.rejects(target.turn(input, run), toolConflict);
    assert.equal(target.counters.probes + target.calls.send.length, 0);
    assert.equal(target.calls.create.length, target === f.a ? 1 : 0);
    assert.equal(f.replies.length, 2);
    assert.equal(target.conversations.getResponse("first").busy, false);
    assert.deepEqual(f.snapshot(), before);
  });
}

for (const mode of ["waiting", "busy", "running", "unknown", "missing", "reference-missing", "send-missing", "cancel", "expired-on-upload"]) {
  test("超时续聊只读探测并保留原映射 " + mode, async t => {
    const f = await timeoutReplay(t);
    const { chat, calls, counters, conversations, hub } = f.a;
    const before = f.snapshot();
    const run = { uploadFiles: async () => { counters.uploads++; return []; } };
    const missing = new CapyError("not_found", "missing");
    let attempts = 0;
    if (mode === "waiting") chat.options.app.getJam = async () => ({ id: f.jam, status: "waiting", ask: null });
    if (mode === "running" || mode === "unknown") chat.options.app.getJam = async () => ({ id: f.jam, status: mode });
    if (mode === "busy") {
      Object.assign(run, { deltaInput: true, reuseEntry: f.entry });
      chat.threadState = async () => "busy";
    }
    if (mode === "reference-missing") Object.assign(run, { deltaInput: true, reuseEntry: f.entry });
    if (mode === "missing" || mode === "reference-missing") chat.options.app.getJam = async () => { throw missing; };
    if (mode === "send-missing") chat.options.app.sendMessage = async () => { attempts++; throw missing; };
    if (mode === "cancel") {
      const controller = new AbortController();
      run.signal = controller.signal;
      chat.options.app.getJam = async () => { controller.abort(); return { id: f.jam, status: "idle" }; };
    }
    if (mode === "expired-on-upload") run.uploadFiles = async () => {
      counters.uploads++;
      hub.invocations.now = () => Date.now() + hub.invocations.ttl + 1;
      return [];
    };
    await assert.rejects(f.a.turn(f.input, run), mode === "cancel" ? { name: "AbortError" }
      : ["waiting", "busy", "running", "unknown"].includes(mode) ? { status: 503 } : toolConflict);
    assert.equal(attempts, mode === "send-missing" ? 1 : 0);
    assert.equal(counters.uploads, ["send-missing", "expired-on-upload"].includes(mode) ? 1 : 0);
    assert.equal(calls.create.length, 1);
    assert.equal(calls.send.length, 0);
    assert.equal(calls.interrupt.length, 1);
    assert.equal(conversations.getResponse("first"), f.entry);
    assert.deepEqual(f.snapshot(), before);
    const lease = await conversations.acquire(f.entry.key);
    assert.ok(lease.isCurrent());
    lease.release();
  });
}

test("超时续聊后新工具照常交付和结算，旧批次不可借用新交付", async t => {
  const f = await timeoutReplay(t, { count: 2, rounds: 2 });
  const { chat, hub, calls } = f.a;
  const send = chat.options.app.sendMessage;
  chat.options.app.sendMessage = async (...args) => {
    const reply = await send(...args);
    f.a.hold();
    return reply;
  };
  const [next] = await f.a.turn(f.input);
  assert.equal(next.type, "tool");
  assert.equal(next.calls.length, 1);
  assert.equal(next.calls[0].id, f.held[2].callId);
  assert.equal(f.entry.sentCount, f.input.length);
  assert.equal(f.entry.heldTool, true);
  await assert.rejects(f.a.turn(f.input), toolConflict);
  const again = [...f.input, ...f.batch(f.first.calls), f.question];
  await assert.rejects(f.a.turn(again), toolConflict);
  assert.equal(hub.pendingFor(f.jam).length, 1);
  const output = await f.a.turn([...f.input, ...f.batch(next.calls)]);
  assert.deepEqual(output.map(event => event.type), ["delta", "done"]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.interrupt.length, 1);
  assert.deepEqual(f.replies.map(([i]) => i), [0, 1, 2]);
  assert.equal(f.entry.heldTool, false);
});

for (const mode of ["derived", "conversation", "conversation-full", "reference"]) {
  test("超时续聊保留问题和附件原始下标 " + mode, async t => {
    const conversation = mode === "derived" ? { clientFingerprint: "weak" } : { conversationId: "delta" };
    const f = await timeoutReplay(t, { conversation, count: 2 });
    const delta = mode === "conversation";
    const run = { deltaInput: mode !== "derived" };
    if (mode === "reference") run.reuseEntry = f.entry;
    f.a.chat.options.app.getJam = async () => ({ id: f.jam, status: "failed" });
    const echo = { role: "user", content: [
      { type: "text", text: "Attached image(s) from tool result:" },
      { type: "image_url", url: "data:image/png;base64,QQ==" },
    ] };
    const history = delta ? f.late.slice(-2) : [{ role: "system", content: "shift" }, ...f.late];
    const input = [...history, echo, f.question, { role: "developer", content: "snapshot" },
      { role: "user", content: "说明现状" }, echo];
    const first = history.length + 1;
    const file = { fileId: "new-file" };
    if (mode === "derived") {
      run.fileEntries = [{ messageIndex: -1, file: {} }, { messageIndex: first - 1, file: {} },
        { messageIndex: first, file }, { messageIndex: first + 3, file: {} }];
    } else {
      run.uploadFiles = async (start, end, indexes) => {
        assert.equal(start, first);
        assert.deepEqual([...indexes], [first, first + 2]);
        f.a.counters.uploads++;
        return [file];
      };
    }
    const output = await f.a.turn(input, run);
    assert.equal(output.at(-1).type, "done");
    assert.equal(f.a.calls.create.length, 1);
    assert.equal(f.a.calls.send.length, 1);
    assert.equal(f.a.counters.uploads, mode === "derived" ? 0 : 1);
    const sent = f.a.calls.send[0].input;
    assert.match(sent.text, /检查后继续\n\n说明现状/u);
    assert.doesNotMatch(sent.text, /sample|private-output|snapshot|Attached image/u);
    assert.deepEqual(sent.files, [file]);
    if (!delta) assert.equal(f.entry.sentCount, input.length);
    assert.equal(f.entry.busy, false);
    if (mode === "conversation-full" || mode === "reference") {
      const next = [...input, { role: "assistant", content: "ok" }, { role: "user", content: "下一个问题" }];
      await f.a.turn(next, { deltaInput: true, reuseEntry: run.reuseEntry });
      assert.equal(f.a.calls.send.length, 2);
      assert.match(f.a.calls.send[1].input.text, /下一个问题/u);
      assert.doesNotMatch(f.a.calls.send[1].input.text, /sample|private-output|检查后继续|说明现状/u);
    }
  });
}

test("超时续聊不抢在上一次中断之前探测和发送", async t => {
  const interrupt = Promise.withResolvers();
  const f = await timeoutReplay(t, {}, ({ a }) => {
    a.chat.interruptJamForTimeout = () => interrupt.promise;
  });
  await assert.rejects(f.a.turn(f.input), { status: 503 });
  assert.equal(f.a.counters.probes + f.a.calls.send.length, 0);
  assert.equal(f.entry.busy, false);
  interrupt.resolve();
  await interrupt.promise;
  assert.equal((await f.a.turn(f.input)).at(-1).type, "done");
  assert.equal(f.a.calls.send.length, 1);
});

test("超时续聊不跳过已取消的并行调用，即使没有其他待办", async t => {
  const f = await timeoutReplay(t, { count: 2 }, ({ a, jam, held }) => {
    a.hub.fail(jam, held[0].callId, "cancelled");
  });
  assert.equal(f.replies.length, 2);
  await assert.rejects(f.a.turn(f.input), toolConflict);
  assert.equal(f.a.counters.probes + f.a.calls.send.length, 0);
  assert.equal(f.entry.busy, false);
  assert.equal(f.replies.length, 2);
});

test("超时续聊拒绝跨账号、陈旧引用和旧快照，拒绝后仍可使用原引用", async t => {
  const f = await timeoutReplay(t);
  const { chat, conversations, calls, counters } = f.a;
  const request = { model: "m", messages: f.input, tools: CLIENT_TOOLS };
  const run = { conversation: { sessionId: "reload" } };
  await assert.rejects(collect(chat.stream({ ...session, uid: "other" }, request, run)), toolConflict);
  conversations.bindResponse("older", f.entry);
  await assert.rejects(collect(chat.stream(session, { ...request, previousResponseId: "older" },
    { reuseEntry: f.entry, deltaInput: true })), toolConflict);
  const match = t.mock.method(conversations, "matchesDisk", () => false);
  await assert.rejects(f.a.turn(f.input), { status: 400, message: /本机快照不一致/ });
  match.mock.restore();
  assert.equal(counters.probes + calls.send.length, 0);
  assert.equal(calls.create.length, 1);
  assert.equal(f.entry.busy, false);
  assert.equal((await f.a.turn(f.input)).at(-1).type, "done");
});

test("超时续聊在投递前检查隧道预留调用，未发送时允许稍后继续", async t => {
  const f = await timeoutReplay(t);
  const { hub, calls } = f.a;
  let reservation;
  await assert.rejects(f.a.turn(f.input, { uploadFiles: async () => {
    reservation = hub.invocations.begin(f.jam, { invocationId: "reserved", handler: "read", params: {} }).entry;
    return [];
  } }), toolConflict);
  assert.equal(f.entry.busy, false);
  assert.equal(calls.send.length, 0);
  assert.equal(hub.invocations.pending.get(reservation.key), reservation);
  hub.invocations.release(reservation);
  assert.equal((await f.a.turn(f.input)).at(-1).type, "done");
  assert.equal(calls.send.length, 1);
});

test("超时续聊发送结果不明时六次重试不再投递，保留引用", async t => {
  const f = await timeoutReplay(t);
  const { chat, conversations, calls, counters } = f.a;
  const failure = new CapyError("upstream_timeout", "timeout");
  const send = t.mock.method(chat.options.app, "sendMessage", async () => { throw failure; });
  await assert.rejects(f.a.turn(f.input), error => error === failure);
  for (let i = 0; i < 6; i++) await assert.rejects(f.a.turn(f.input), toolConflict);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(counters.probes, 1);
  assert.equal(calls.create.length, 1);
  assert.equal(f.replies.length, 1);
  assert.equal(conversations.getResponse("first"), f.entry);
  assert.equal(f.entry.busy, false);
});

test("重复提交以合成图片结尾的已结算结果仍提示先核实执行状态", async t => {
  const f = await heldReplay(t);
  const input = [...f.messages, ...f.batch(f.first.calls), { role: "user", content: [
    { type: "text", text: "Attached image(s) from tool result:" },
    { type: "image_url", url: "data:image/png;base64,QQ==" },
  ] }];
  await f.a.turn(input);
  const b = f.host({ status: "idle" });
  const entry = b.conversations.getResponse("first");
  assert.equal(await b.attempt(input), "unconfirmed");
  await assertUntouched(b, entry);
  assert.deepEqual(f.replies, [[0, "ok"]]);
});

test("明确关闭原生桥时保留旧信封的工具结果路径", async t => {
  const f = await heldReplay(t);
  const b = f.host({ status: "idle" });
  b.chat.options.nativeBridgePrimary = false;
  const input = [{ role: "user", content: "legacy" }, ...f.batch([{ id: "legacy", name: "read", arguments: "{}" }])];
  input.at(-1).content = "legacy-result";
  const output = await b.turn(input, { conversation: { sessionId: "legacy" } });
  assert.deepEqual(output.map(event => event.type), ["delta", "done"]);
  assert.equal(b.calls.create.length, 1);
  assert.match(b.calls.create[0].input.message, /legacy-result/);
  assert.equal(f.a.hub.hasPending(f.jam), true);
});

test("纯历史中的旧回填不会拦截普通问题或触发重复结算", async t => {
  const f = await heldReplay(t);
  const history = [...f.messages, ...f.batch(f.first.calls)];
  await f.a.turn(history);
  const b = f.host({ status: "idle" });
  const output = await b.turn([...history, { role: "assistant", content: "ok" }, { role: "user", content: "continue" }]);
  assert.equal(output.at(-1).type, "done");
  assert.equal(b.calls.send.length, 1);
  assert.equal(b.calls.send[0].input.text, "continue");
  assert.equal(f.replies.length, 1);
});

for (const state of ["running", "waiting", "unknown", "rate_limited", "session_expired", "region_unsupported"]) {
  test("失联后普通新问题保留原状态分类 " + state, async t => {
    const f = await heldReplay(t);
    const status = state.includes("_") ? new CapyError(state, "denied") : state;
    const b = f.host({ status });
    const entry = b.conversations.getResponse("first");
    const input = [...f.messages, { role: "user", content: "new" }];
    await assert.rejects(b.turn(input), error => status instanceof Error ? error === status : error.status === 503);
    assert.equal(b.counters.reads, state === "running" ? 3 : state === "session_expired" ? 2 : 1);
    assert.equal(b.counters.probes, 1);
    assert.equal(b.conversations.getResponse("first"), entry);
    assert.equal(entry.busy, false);
    assert.deepEqual(b.calls, { create: [], send: [], interrupt: [] });
  });
}

test("主轨：重载后失联回填不能触发自愈，普通问题仍保留原 busy 恢复路径", async t => {
  const calls1 = { create: [], send: [], interrupt: [] };
  const hub1 = new ToolBridgeHub({ batchMs: 5, waitMs: 5000 });
  const conversations = new ConversationRegistry();
  const realtime1 = { async* stream({ onSubscribed }) { onSubscribed?.(); await new Promise(() => {}); } };
  const app1 = makeApp(calls1, (jamId) => {
    hub1.hold(jamId, { handler: "bash", params: { command: "Get-Date" }, invocationId: "inv_heal", respond: () => {} });
  });
  const chat1 = makeChat({ app: app1, realtime: realtime1, toolBridge: hub1, nativeBridgePrimary: true, conversations });
  const conversation = { sessionId: "s-heal" };
  const first = await collect(chat1.stream(session, { model: "m", messages: [{ role: "user", content: "现在几点" }], tools: CLIENT_TOOLS }, { modelId: "m", conversation }));
  const toolEvent = first.find((e) => e.type === "tool");
  assert.ok(toolEvent);
  const oldJam = calls1.create[0].input.jamId;
  t.after(() => hub1.unregister(oldJam));
  // 模拟插件重载：新的 ChatUseCase + 新的空 ToolBridgeHub（旧 pending 已不在内存），持久化映射仍在。
  const calls2 = { create: [], send: [], interrupt: [] };
  const hub2 = new ToolBridgeHub({ batchMs: 5, waitMs: 5000 });
  const realtime2 = { async* stream({ onSubscribed }) { onSubscribed?.(); yield { type: "delta", text: "恢复后回答" }; yield { type: "done" }; } };
  const chat2 = makeChat({ app: makeApp(calls2), realtime: realtime2, toolBridge: hub2, nativeBridgePrimary: true, conversations });
  chat2.threadState = async () => "busy";
  const messages = [
    { role: "user", content: "现在几点" },
    { role: "assistant", content: "", toolCalls: toolEvent.calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })) },
    { role: "tool", toolCallId: toolEvent.calls[0].id, content: "2026-12-26 19:00:00" },
  ];
  const turn = input => collect(chat2.stream(session, { model: "m", messages: input, tools: CLIENT_TOOLS }, { modelId: "m", conversation }));
  await assert.rejects(turn(messages), { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/ });
  assert.deepEqual(calls2, { create: [], send: [], interrupt: [] });
  assert.equal(hub1.hasPending(oldJam), true);
  const second = await turn([messages[0], { role: "user", content: "继续" }]);
  assert.equal(calls2.create.length, 1, "自愈后应新建线程继续，而不是反复 503");
  assert.ok(second.some((e) => e.type === "delta" && e.text.includes("恢复后回答")));
});

test("宿主切换组合：旧回填先拒绝，显式增量追问才自愈且保留旧桥待办", async t => {
  const f = await heldReplay(t, { size: 2, rounds: 2 });
  const middle = [...f.messages, ...f.batch(f.first.calls)];
  const settle = f.a.hub.settle.bind(f.a.hub);
  t.mock.method(f.a.hub, "settle", (...args) => {
    const accepted = settle(...args);
    if (f.replies.length === 1) f.a.hold();
    return accepted;
  });
  const [queued] = await f.a.turn(middle, { responseId: "settled" });
  assert.equal(queued.type, "tool");
  assert.equal(f.a.hub.pendingFor(f.jam).length, 1);

  const b = f.host({ status: "running" });
  b.chat.threadState = async () => "busy";
  const oldReturn = f.batch(f.first.calls);
  await assert.rejects(b.turn([...f.messages, ...oldReturn]), { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/ });
  assert.deepEqual(b.calls, { create: [], send: [], interrupt: [] });
  assert.equal(f.a.hub.pendingFor(f.jam).length, 1);

  const entry = b.conversations.getResponse("first");
  const continued = await b.turn([{ role: "user", content: "继续" }], {
    reuseEntry: entry,
    deltaInput: true,
    responseId: "continued",
  });
  assert.ok(continued.some(event => event.type === "delta"));
  assert.equal(b.calls.create.length, 1);
  assert.equal(b.hub.hasPending(f.jam), false);
  assert.equal(f.a.hub.pendingFor(f.jam).length, 1);
  assert.equal(b.conversations.getResponse("continued")?.jamId, b.calls.create[0].input.jamId);
});

test("前缀哈希忽略图片载荷与 DSH 图片卸载占位文本，但保留文本与工具结果", () => {
  const base = [
    { role: "user", content: "看图" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_image", arguments: "{}" }] },
    { role: "tool", toolCallId: "c1", content: "Read image s_ch7.jpg" },
    { role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, { type: "image_url", url: "data:image/jpeg;base64,AAAA" }] },
  ];
  const offloaded = structuredClone(base);
  offloaded[3].content = [
    { type: "text", text: "Attached image(s) from tool result:" },
    { type: "text", text: "[image omitted to fit request image limits; image img_1.]" },
  ];
  const resized = structuredClone(base);
  resized[3].content = [
    { type: "text", text: "Attached image(s) from tool result:" },
    { type: "text", text: "Image img_1; request preview 1000x500px. normalized copy at C:/x.jpg" },
    { type: "image_url", url: "data:image/jpeg;base64,BBBB" },
  ];
  assert.equal(hashMessages(base), hashMessages(offloaded), "卸载旧图不应让前缀失效");
  assert.equal(hashMessages(base), hashMessages(resized), "降采样/换 base64 不应让前缀失效");
  const changed = structuredClone(base);
  changed[2].content = "Read image another.jpg";
  assert.notEqual(hashMessages(base), hashMessages(changed), "工具结果文本变化必须让前缀失效");
});

for (const imageLast of [true, false]) {
  test("并行回填末项为" + (imageLast ? "图片" : "非零退出码") + "，追问和附件作为原线程独立消息送达", { timeout: 5000 }, async t => {
    const calls = { create: [], send: [], interrupt: [] };
    const hub = new ToolBridgeHub({ batchMs: 1 });
    const conversations = new ConversationRegistry();
    const conversation = { sessionId: "parallel-follow-up" };
    const replies = [];
    const app = makeApp(calls, jamId => {
      t.after(() => hub.cancel(jamId));
      for (const [handler, params] of [["bash", { command: "test" }], ["read", { path: "sample.png" }]]) {
        hub.hold(jamId, { handler, params, invocationId: handler, respond: value => replies.push(value.result) });
      }
    });
    const sent = Promise.withResolvers();
    const send = app.sendMessage;
    app.sendMessage = async (...args) => {
      assert.equal(replies.length, 2);
      assert.equal(args[6].retry, false);
      const receipt = await send(...args);
      sent.resolve();
      return receipt;
    };
    let subscriptions = 0;
    const realtime = { async *stream({ onSubscribed, signal }) {
      onSubscribed();
      if (++subscriptions === 1) {
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return;
      }
      await sent.promise;
      yield { type: "delta", text: "answer to both questions" };
      yield { type: "done" };
    } };
    const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations });
    const start = [{ role: "user", content: "initial task" }];
    const [offer] = await collect(chat.stream(session, { model: "m", messages: start, tools: CLIENT_TOOLS },
      { conversation, responseId: "before" }));
    const entry = conversations.getResponse("before");
    const revision = entry.revision;
    const bash = { role: "tool", toolCallId: offer.calls[0].id, content: "failed\n[exit code: 2]" };
    const image = { role: "tool", toolCallId: offer.calls[1].id, content: [
      { type: "image_url", url: "data:image/png;base64,QUJD" },
    ] };
    const messages = [
      ...start, { role: "assistant", content: "", toolCalls: offer.calls }, ...imageLast ? [bash, image] : [image, bash],
      { role: "user", source: { kind: "tool-jobs" }, content: "background" },
      { role: "user", content: "first question" },
      { role: "user", content: "<environment_context><cwd>demo</cwd></environment_context>" },
      { role: "user", content: [{ type: "text", text: "second question" }, { type: "text", text: "[附件: notes.txt]" }] },
    ];
    const file = { fileId: "question-file", mediaType: "text/plain" };
    const uploads = [];
    const run = { conversation, responseId: "after", uploadFiles: async (start, end, indexes) => {
      uploads.push([start, end, [...indexes]]);
      return [file];
    } };
    const events = await collect(chat.stream(session, { model: "m", messages, responseDirective: "reply briefly" }, run));
    assert.deepEqual(events, [{ type: "delta", text: "answer to both questions" }, { type: "done" }]);
    assert.deepEqual(uploads, [[5, undefined, [5, 7]]]);
    assert.equal(calls.create.length, 1);
    assert.equal(calls.send.length, 1);
    const { jamId, input } = calls.send[0];
    assert.equal(jamId, entry.jamId);
    assert.equal(input.text, "first question\n\nsecond question\n[附件: notes.txt]\n\nreply briefly");
    assert.equal(input.delivery, "steer");
    assert.deepEqual(input.files, [file]);
    assert.deepEqual(replies.map(r => r.kind), imageLast ? ["bash", "media"] : ["media", "bash"]);
    const failed = replies.find(r => r.kind === "bash");
    assert.equal(failed.exitCode, 2);
    assert.equal(failed.isError, true);
    assert.equal(failed.stdout, bash.content);
    assert.equal(replies.find(r => r.kind === "media").bytes, "QUJD");
    assert.doesNotMatch(JSON.stringify(replies), /question|background|environment_context/);
    assert.equal(entry.revision, revision + 1);
    assert.equal(entry.sentCount, messages.length);
    assert.equal(entry.prefixHash, hashMessages(messages));
    assert.equal(conversations.isCurrentResponse("before", entry, conversation), false);
    assert.equal(conversations.isCurrentResponse("after", entry, conversation), true);
    assert.equal(entry.heldTool, false);
    assert.equal(hub.hasPending(jamId), false);
    assert.deepEqual(calls.interrupt, []);
  });
}

test("带追问的回填完成后原线程缺失，不重建或重放工具结果", async t => {
  const f = await heldReplay(t);
  const failure = new CapyError("upstream_error", "missing", { status: 404 });
  let sends = 0;
  f.a.chat.options.app.sendMessage = async () => { sends++; throw failure; };
  const messages = [...f.messages, ...f.batch(f.first.calls), { role: "user", content: "next question" }];
  await assert.rejects(f.a.turn(messages, { responseId: "failed" }), error => error === failure);
  assert.equal(sends, 1);
  assert.equal(f.a.calls.create.length, 1);
  assert.equal(f.a.conversations.getResponse("failed"), undefined);
  assert.deepEqual(f.replies, [[0, "ok"]]);
  assert.equal(f.a.hub.hasPending(f.jam), false);
});

test("结果异步写回期间旧流已经 done，追问重新订阅同一线程且不接收旧答复", async t => {
  const f = await heldReplay(t);
  const { hub, chat, calls } = f.a;
  const pending = hub.findByCallId(f.first.calls[0].id);
  const respond = pending.respond;
  pending.respond = async value => {
    await new Promise(setImmediate);
    return respond(value);
  };
  const subscribed = [];
  chat.options.realtime.stream = async function* ({ jamId, onSubscribed }) {
    subscribed.push(jamId);
    onSubscribed();
    yield { type: "delta", text: calls.send.length ? "new reply" : "old reply" };
    yield { type: "done" };
  };
  const messages = [...f.messages, ...f.batch(f.first.calls), { role: "user", content: "new question" }];
  const events = await f.a.turn(messages, { responseId: "answer" });
  assert.deepEqual(events, [{ type: "delta", text: "new reply" }, { type: "done" }]);
  assert.deepEqual(subscribed, [f.jam, f.jam]);
  assert.deepEqual(f.replies, [[0, "ok"]]);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].input.delivery, "queue");
  assert.equal(calls.send[0].input.text, "new question");
  assert.equal(calls.create.length, 1);
  assert.equal(hub.sessionOf(f.jam), null);
});

test("增量工具回填的追问沿用原引用，附件准备失败保留待办，成功后不吞迟到调用", async t => {
  const conversation = { sessionId: "incremental-follow-up" };
  const f = await heldReplay(t, { conversation });
  const { hub, chat, conversations, calls } = f.a;
  const entry = conversations.getResponse("first");
  const result = f.batch(f.first.calls)[1];
  const request = { model: "m", previousResponseId: "first", messages: [result, { role: "user", content: "explain" }] };
  const run = { conversation, reuseEntry: entry, responseId: "next", deltaInput: true };
  const failed = new Error("upload failed");
  await assert.rejects(collect(chat.stream(session, request, { ...run, uploadFiles: async () => { throw failed; } })),
    error => error === failed);
  assert.deepEqual(f.replies, []);
  assert.equal(calls.send.length, 0);
  assert.equal(entry.toolRecovery.state, "offered");
  assert.ok(hub.findByCallId(result.toolCallId));

  f.a.hold();
  const events = await collect(chat.stream(session, request, { ...run }));
  assert.deepEqual(f.replies, [[0, "ok"]]);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].input.text, "explain");
  assert.equal(events.at(-1).type, "tool");
  assert.equal(events.at(-1).calls[0].id, f.held[1].callId);
  assert.equal(conversations.isCurrentResponse("next", entry, conversation), true);
  assert.equal(conversations.isCurrentResponse("first", entry, conversation), false);
  assert.equal(hub.settle(f.jam, f.held[1].callId, { content: "late" }), true);
  assert.deepEqual(f.replies, [[0, "ok"], [1, "late"]]);
});

test("续轮只清理已交付却未执行的 pending，后到的并行调用继续交付而不是被 fail", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 5000 });
  const conversations = new ConversationRegistry();
  let jamId = "";
  const app = makeApp(calls, (id) => {
    jamId = id;
    hub.hold(id, { handler: "bash", params: { command: "echo A" }, invocationId: "invA", respond: () => {} });
  });
  const realtime1 = { async* stream({ onSubscribed }) { onSubscribed?.(); await new Promise(() => {}); } };
  const chat = makeChat({ app, realtime: realtime1, toolBridge: hub, nativeBridgePrimary: true, conversations });
  const conversation = { sessionId: "s-late-call" };
  const first = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "开始" }], tools: CLIENT_TOOLS }, { modelId: "m", conversation }));
  const toolA = first.find((e) => e.type === "tool");
  assert.ok(toolA);
  // Capy 在第一个调用交付给客户端之后才发出第二个调用（间隔超过 batchMs）。
  const responsesB = [];
  const heldB = hub.hold(jamId, { handler: "bash", params: { command: "echo B" }, invocationId: "invB", respond: (envelope) => responsesB.push(envelope) });
  assert.equal(heldB.held, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const messages = [
    { role: "user", content: "开始" },
    { role: "assistant", content: "", toolCalls: toolA.calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })) },
    { role: "tool", toolCallId: toolA.calls[0].id, content: "A" },
  ];
  const second = await collect(chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS }, { modelId: "m", conversation }));
  const toolB = second.find((e) => e.type === "tool");
  assert.ok(toolB, "后到的并行调用应作为新的 tool 事件交付给 DSH");
  assert.equal(toolB.calls[0].id, heldB.callId);
  assert.equal(responsesB.length, 0, "未交付的调用不应被当成未执行而 fail");
  assert.equal(hub.hasPending(jamId), true);
  hub.settle(jamId, heldB.callId, { content: "B" });
  assert.equal(responsesB.length, 1);
});

test("附件预处理不会上传 read_image 的合成图片消息，保留 data URL 供工具桥回传", async () => {
  const messages = [
    { role: "tool", toolCallId: "c1", content: "text" },
    { role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, { type: "image_url", url: "data:image/png;base64,QUJD" }] },
  ];
  const prepared = await collectAttachments(messages, { directFetch: async () => { throw new Error("should not fetch"); } });
  assert.equal(prepared.attachments.length, 0);
  assert.equal(prepared.messages[1].content[1].url, "data:image/png;base64,QUJD");
});

for (const mode of ["清空", "禁止", "同名参数更换", "工作目录更换", "保持声明"]) {
  test("已排队的并行调用交付前复核声明：" + mode, async (t) => {
    const calls = { create: [], send: [], interrupt: [] };
    const hub = new ToolBridgeHub({ batchMs: 2 });
    const replies = [];
    let subscriptions = 0;
    const realtime = { async* stream({ onSubscribed }) {
      onSubscribed?.();
      if (++subscriptions === 1) await new Promise(() => {});
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    } };
    const app = makeApp(calls, (id) => {
      t.after(() => hub.unregister(id));
      hub.hold(id, { handler: "bash", params: { command: "echo first" }, respond: (env) => replies.push(env.result) });
    });
    const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry() });
    const messages = [{ role: "user", content: "demo" }];
    const run = { conversationKey: "one", clientWorkDir: path.resolve("first") };
    const first = await collect(chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS }, { ...run }));
    const [call] = first.find((event) => event.type === "tool").calls;
    const jam = calls.create[0].input.jamId;
    const late = hub.hold(jam, { handler: "bash", params: { command: "echo late" }, respond: (env) => replies.push(env.result) });
    assert.ok(late.callId);
    if (mode !== "禁止") hub.emitHeld(hub.contextOf(jam), { type: "held_tool", calls: hub.flushHeld(jam) });
    const next = {
      model: "m", messages: [...messages, { role: "assistant", toolCalls: [call] }, { role: "tool", toolCallId: call.id, content: "done" }],
      tools: structuredClone(CLIENT_TOOLS),
    };
    if (mode === "清空") next.tools = [];
    if (mode === "禁止") next.toolChoice = "none";
    if (mode === "同名参数更换") next.tools[2].function.parameters.required.push("extra");
    if (mode === "工作目录更换") run.clientWorkDir = path.resolve("second");
    const events = await collect(chat.stream(session, next, { ...run }));
    assert.equal(replies[0].stdout, "done");
    if (mode === "保持声明") {
      assert.equal(events.find((event) => event.type === "tool").calls[0].id, late.callId);
      assert.equal(replies.length, 1);
      assert.equal(hub.settle(jam, late.callId, { content: "late" }), true);
    } else {
      assert.deepEqual(events.map((event) => event.type), ["delta", "done"]);
      assert.equal(replies[1].isError, true);
      assert.match(replies[1].message, /声明/);
    }
    assert.equal(hub.hasPending(jam), false);
    assert.equal(calls.send.length, 0);
  });
}

test("挂起工具未匹配到回填时，普通无工具消息不能带着旧上下文发送", async (t) => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 2 });
  let held;
  const app = makeApp(calls, (jamId) => {
    t.after(() => hub.unregister(jamId));
    held = hub.hold(jamId, { handler: "bash", params: { command: "echo demo" } });
  });
  app.getJam = async () => ({ status: "idle" });
  const realtime = { async* stream() { yield { type: "delta", text: "ok" }; yield { type: "done" }; } };
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry() });
  const messages = [{ role: "user", content: "demo" }];
  await collect(chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS }, { conversationKey: "one" }));
  const jam = calls.create[0].input.jamId;
  const next = { model: "m", messages: [...messages, { role: "user", content: "next" }] };
  await assert.rejects(collect(chat.stream(session, next, { conversationKey: "one" })), /待回填/);
  assert.equal(calls.send.length, 0);
  assert.equal(calls.interrupt.length, 0);
  assert.equal(hub.settle(jam, held.callId, { content: "ok" }), true);
});

test("回退分支：新线程首条工具只交付给分支，原响应引用仍能独立使用", async t => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 1 });
  const replies = [];
  const app = makeApp(calls, jamId => {
    t.after(() => hub.unregister(jamId));
    if (calls.create.length === 2)
      hub.hold(jamId, { handler: "read", params: { path: "note.txt" }, respond: result => replies.push(result) });
  });
  app.getJam = async () => ({ status: "idle" });
  let streams = 0;
  const realtime = { async* stream({ onSubscribed }) {
    onSubscribed?.();
    if (++streams === 3) await new Promise(() => {});
    yield { type: "delta", text: "ok" };
    yield { type: "done" };
  } };
  const conversations = new ConversationRegistry();
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations });
  const turn = (messages, responseId, extra) => collect(chat.stream(session,
    { model: "m", messages, tools: CLIENT_TOOLS }, { conversationKey: "branch", responseId, ...extra }));
  const base = [{ role: "user", content: "start" }, { role: "assistant", content: "ok" }];
  const edited = [...base, { role: "user", content: "revised" }];
  await turn(base.slice(0, 1), "first");
  await turn([...base, { role: "user", content: "prior" }], "prior");
  const original = conversations.getResponse("prior");
  const [delivery] = await turn(edited, "branch");
  const [call] = delivery.calls;
  const branch = conversations.getResponse("branch");
  assert.equal(branch.heldTool, true);
  assert.equal(original.heldTool, false);
  const returned = [...edited, { role: "assistant", content: "", toolCalls: [call] },
    { role: "tool", toolCallId: call.id, content: "done-once" }];
  await assert.rejects(turn(returned, "wrong", { reuseEntry: original, deltaInput: true }), toolConflict);
  assert.equal(replies.length, 0);
  assert.equal((await turn(returned, "accepted")).at(-1).type, "done");
  assert.equal(conversations.getResponse("accepted"), branch);
  assert.equal(replies.length, 1);
  assert.equal(hub.hasPending(branch.jamId), false);
  await turn([{ role: "user", content: "old-more" }], "more", { reuseEntry: original, deltaInput: true });
  assert.equal(conversations.getResponse("more"), original);
  assert.deepEqual(calls.send.map(c => c.jamId), [original.jamId, original.jamId]);
  assert.equal(calls.create.length, 2);
  assert.equal(calls.interrupt.length, 0);
});

test("续聊对账：改写历史不得抢走挂起工具，恢复原文并移位系统消息后可回填图片", async t => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 2 });
  const results = [];
  const app = makeApp(calls, jamId => {
    t.after(() => hub.unregister(jamId));
    hub.hold(jamId, { handler: "read", params: { path: "sample.png" }, respond: value => results.push(value) });
  });
  let subscriptions = 0;
  const realtime = { async* stream({ onSubscribed }) {
    onSubscribed?.();
    if (++subscriptions === 1) await new Promise(() => {});
    yield { type: "delta", text: "ok" };
    yield { type: "done" };
  } };
  const conversations = new ConversationRegistry();
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations });
  const turn = (messages, responseId) => collect(chat.stream(session,
    { model: "m", messages, tools: CLIENT_TOOLS }, { conversationKey: "picture", responseId }));
  const original = { role: "user", content: "question" };
  const first = await turn([original], "base");
  const [call] = first.find(event => event.type === "tool").calls;
  const entry = conversations.getResponse("base");
  const reply = [
    { role: "assistant", toolCalls: [call] },
    { role: "tool", toolCallId: call.id, content: "image" },
    { role: "user", content: [
      { type: "text", text: "Attached image(s) from tool result:" },
      { type: "image_url", url: "data:image/png;base64,QUJD" },
    ] },
  ];
  await assert.rejects(turn([{ ...original, content: "edited" }, ...reply], "bad"), { status: 503 });
  assert.equal(conversations.getResponse("bad"), undefined);
  assert.equal(entry.busy, false);
  assert.equal(entry.heldTool, true);
  assert.equal(hub.hasPending(entry.jamId), true);
  assert.equal(results.length, 0);
  const result = await turn([{ role: "developer", content: "moved" }, original, ...reply], "ok");
  assert.deepEqual(result.map(event => event.type), ["delta", "done"]);
  assert.equal(conversations.getResponse("ok"), entry);
  assert.equal(hub.hasPending(entry.jamId), false);
  assert.equal(entry.busy, false);
  assert.deepEqual(results.map(item => item.result.kind), ["media"]);
  assert.equal(results[0].result.bytes, "QUJD");
  assert.deepEqual([calls.create.length, calls.send.length, calls.interrupt.length], [1, 0, 0]);
});

test("派生隔离：工具回填不能跨目录或指纹，省略目录和工具时可凭原调用继续", async (t) => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 2 });
  const root = path.resolve("demo", "original");
  const delivered = [];
  const app = makeApp(calls, jamId => {
    t.after(() => hub.unregister(jamId));
    hub.hold(jamId, { handler: "read", params: { path: "example.txt" },
      respond: () => delivered.push(hub.contextOf(jamId).clientRoot) });
  });
  let subscribed = false;
  const realtime = { async* stream({ onSubscribed }) {
    onSubscribed?.();
    if (!subscribed) { subscribed = true; await new Promise(() => {}); }
    yield { type: "delta", text: "ok" };
    yield { type: "done" };
  } };
  const conversations = new ConversationRegistry();
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations });
  const conversation = { clientFingerprint: "same-client" };
  const first = { role: "user", content: "demo" };
  const tools = [{ name: "read", parameters: { type: "object", properties: { path: { type: "string" } } } }];
  const output = await collect(chat.stream(session, { model: "m", messages: [first], tools }, { conversation, clientWorkDir: root }));
  const [call] = output.find(event => event.type === "tool").calls;
  const result = { role: "tool", toolCallId: call.id, content: "done" };
  const request = { model: "m", messages: [first, { role: "assistant", toolCalls: [call] }, result] };
  await assert.rejects(collect(chat.stream(session, request, { conversation, clientWorkDir: path.resolve("other") })), { status: 400 });
  await assert.rejects(collect(chat.stream(session, request, { conversation: { clientFingerprint: "other" } })), { status: 400 });
  assert.equal(delivered.length, 0);
  assert.equal(hub.hasPending(calls.create[0].input.jamId), true);
  const events = await collect(chat.stream(session, request, { conversation }));
  assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
  assert.deepEqual(delivered, [root]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 0);
  assert.equal(calls.interrupt.length, 0);
});

for (const [scenario, headers] of [
  ["无会话头、同一客户端的不同目录", [{ "user-agent": "same-demo" }, { "user-agent": "same-demo" }]],
  ["无会话头的不同客户端", [{ "user-agent": "demo-left" }, { "user-agent": "demo-right" }]],
  ["Codex 与 Cline 的通用会话头", ["codex", "cline"].map((client) => ({ "session-id": "shared", "user-agent": client + "-demo" }))],
  ["同客户端的两个子代理", ["left", "right"].map((id) => ({ "x-magpie-session": "shared", "x-magpie-subagent": id }))],
  ["OpenCode 父子会话", [{ "x-opencode-session-id": "lead" }, { "x-opencode-session-id": "child", "x-opencode-parent-session-id": "lead" }]],
  ["Claude Code 两个子代理", ["left", "right"].map((id) => ({ "x-claude-code-session-id": "shared", "x-claude-code-agent-id": id }))],
]) {
  test("协议模拟：" + scenario + "同首问、同名工具和同号调用反序回填不串用", async (t) => {
    const hub = new ToolBridgeHub({ batchMs: 2 });
    const calls = { create: [], send: [], interrupt: [] };
    const replies = new Map();
    const clients = headers.map((values, i) => {
      const key = i ? "file_path" : "path";
      const root = path.resolve("demo", "client-" + i);
      const conversation = _internal.conversationOf("", { headers: values }, "/chat/completions");
      const tools = [{ name: "read", parameters: { type: "object", properties: { [key]: { type: "string" } }, required: [key] } }, { name: "only_" + i }];
      return { key, root, conversation, tools, index: i };
    });
    const app = makeApp(calls, (jam) => {
      t.after(() => hub.unregister(jam));
      const client = clients.find((c) => c.root === hub.contextOf(jam).clientRoot);
      client.jam = jam;
      assert.deepEqual(hub.clientToolsForJam(jam).tools.map((tool) => tool.name), ["read", "only_" + client.index]);
      const pending = hub.hold(jam, {
        handler: "read", invocationId: "shared-call", params: { path: "note.md" },
        respond: (env) => replies.set(jam, env.result),
      });
      assert.ok(pending.callId);
    });
    const subscribed = new Set();
    const realtime = { async* stream({ onSubscribed, jamId }) {
      onSubscribed?.();
      if (!subscribed.has(jamId)) {
        subscribed.add(jamId);
        await new Promise(() => {});
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    } };
    const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true, conversations: new ConversationRegistry() });
    const ask = { role: "user", content: "same question" };
    const turn = (client, messages) => collect(chat.stream(session,
      { model: "m", messages, tools: client.tools },
      { conversation: client.conversation, clientWorkDir: client.root }));
    await Promise.all(clients.map(async (client) => {
      const events = await turn(client, [ask]);
      const [call] = events.find((event) => event.type === "tool").calls;
      assert.equal(call.name, "read");
      assert.deepEqual(JSON.parse(call.arguments), { [client.key]: path.join(client.root, "note.md") });
      client.call = call;
    }));
    assert.notEqual(clients[0].jam, clients[1].jam);
    assert.notEqual(clients[0].call.id, clients[1].call.id);
    for (const client of [...clients].reverse()) {
      const prompt = calls.create.find(({ input }) => input.jamId === client.jam).input.message;
      assert.ok(prompt.includes(client.root));
      assert.ok(!prompt.includes(clients[1 - client.index].root));
      assert.doesNotMatch(prompt, /only_[01]|"tool_calls"/);
      const output = parseChatRequest({ model: "m", messages: [{
        role: "tool", tool_call_id: client.call.id, content: "result-" + client.index, is_error: client.index === 1,
      }] }).messages[0];
      const events = await turn(client, [ask, { role: "assistant", toolCalls: [client.call] }, output]);
      assert.deepEqual(events.map((event) => event.type), ["delta", "done"]);
      assert.equal(replies.get(client.jam).content, output.content);
      assert.equal(replies.get(client.jam).isError, client.index === 1);
      assert.equal(hub.hasPending(client.jam), false);
    }
    assert.equal(calls.create.length, 2);
    assert.equal(calls.send.length, 0);
    assert.equal(calls.interrupt.length, 0);
  });
}

const extraToolsRequest = {
  model: "m", messages: [{ role: "user", content: "记录待办并查 GitHub 用户" }],
  tools: [
    ...CLIENT_TOOLS,
    { type: "function", function: { name: "todo_write", description: "Record todos", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "mcp__github__get_me", description: "Get GitHub user", parameters: { type: "object", properties: {} } } },
  ],
};

for (const cache of ["冷启动", "有落盘缓存", "其他 jam 已同步"]) {
  test("主轨：" + cache + "时 DSH 独有工具和 MCP 工具仅注册到当前桥，不注入 JSON 信封", async () => {
    const calls = { create: [], send: [], interrupt: [] };
    const hub = new ToolBridgeHub();
    if (cache === "有落盘缓存") hub.persistedClientTools = parseClientTools(CLIENT_TOOLS);
    if (cache === "其他 jam 已同步") {
      hub.register("other", { clientTools: parseClientTools([{ name: "other_only" }]) });
      hub.markToolsReported("other", ["other_only"]);
    }
    const app = makeApp(calls, (jamId) => {
      assert.deepEqual(hub.contextOf(jamId).clientTools, parseClientTools(extraToolsRequest.tools));
      assert.equal(hub.contextOf(jamId).reportedToolNames, null);
    });
    const realtime = { async* stream() { yield { type: "delta", text: "ok" }; yield { type: "done" }; } };
    const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true });
    const events = await collect(chat.stream(session, extraToolsRequest));
    assert.deepEqual(events.map((event) => event.type), ["delta", "done"]);
    assert.equal(calls.create.length, 1);
    assert.equal(calls.send.length, 0);
    const prompt = calls.create[0].input.message;
    assert.match(prompt, /记录待办并查 GitHub 用户/);
    assert.doesNotMatch(prompt, /"tool_calls"\s*:|可用工具：|JSON envelope|todo_write|mcp__github__get_me|other_only/);
  });
}

for (const disabled of ["NATIVE_TOOL_BRIDGE", "REALTIME"]) {
  test("兼容模式：显式关闭 " + disabled + " 保留完整工具表和 JSON 信封", async () => {
    const calls = { create: [], send: [], interrupt: [] };
    const realtime = { async* stream() { yield { type: "delta", text: "ok" }; yield { type: "done" }; } };
    const chat = makeChat({
      app: makeApp(calls), toolBridge: new ToolBridgeHub(),
      nativeBridgePrimary: disabled !== "NATIVE_TOOL_BRIDGE",
      realtime: disabled === "REALTIME" ? undefined : realtime,
    });
    chat.options.publicApi = { async* streamThread() {
      yield { event: "assistant", data: JSON.stringify({ callId: "reply", text: "ok" }) };
      yield { event: "done" };
    } };
    const events = await collect(chat.stream(session, extraToolsRequest));
    assert.equal(events.at(-1).type, "done");
    assert.equal(calls.create.length, 1);
    assert.equal(calls.send.length, 0);
    const prompt = calls.create[0].input.message;
    assert.match(prompt, /"tool_calls"\s*:/);
    assert.match(prompt, /todo_write/);
    assert.match(prompt, /mcp__github__get_me/);
  });
}

test("主轨 tool_choice：required 时提示词带强制指令；只回文本则以错误收尾而不是 done", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  const realtime = {
    async* stream() {
      yield { type: "delta", text: "只想聊天" };
      yield { type: "done" };
    },
  };
  const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }], tools: CLIENT_TOOLS, toolChoice: "required" }, { modelId: "m" }));
  const prompt = calls.create[0].input.message;
  assert.match(prompt, /tool_choice=required/);
  assert.doesNotMatch(prompt, /TOOL BRIDGE MODE/);
  const last = events[events.length - 1];
  assert.equal(last.type, "error");
  assert.match(last.error.message, /tool_choice=required/);
  assert.equal(events.some((e) => e.type === "done"), false);
});

test("主轨 tool_choice：指定工具名时提示词点名该工具；只回文本则报错", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  const realtime = {
    async* stream() {
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: CLIENT_TOOLS,
    toolChoice: { type: "function", function: { name: "pwsh" } },
  }, { modelId: "m" }));
  assert.match(calls.create[0].input.message, /"pwsh"/);
  const last = events[events.length - 1];
  assert.equal(last.type, "error");
  assert.match(last.error.message, /"pwsh"/);
});

test("主轨 tool_choice：required 下模型真的调用了桥接工具则正常产出 tool 事件", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  let held = null;
  const app = makeApp(calls, (jamId) => {
    held = hub.hold(jamId, { invocationId: "inv_req", handler: "bash", params: { command: "ls" } });
  });
  const realtime = {
    async* stream() {
      yield { type: "delta", text: "先看目录" };
      yield { type: "done" };
    },
  };
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }], tools: CLIENT_TOOLS, toolChoice: "required" }, { modelId: "m" }));
  assert.equal(held.held, true);
  assert.equal(events.some((e) => e.type === "tool"), true);
  assert.equal(events.some((e) => e.type === "error"), false);
});

test("主轨 tool_choice：指定工具名时 hold 拒绝其他工具", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  let held = null;
  const app = makeApp(calls, (jamId) => {
    held = hub.hold(jamId, { invocationId: "inv_wrong", handler: "bash", params: { command: "ls" } });
  });
  const realtime = {
    async* stream() {
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const chat = makeChat({ app, realtime, toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: CLIENT_TOOLS,
    toolChoice: { type: "function", function: { name: "edit" } },
  }, { modelId: "m" }));
  assert.equal(held.held, false);
  assert.match(held.refusal.message, /tool_choice 指定了 edit/);
  assert.equal(events.some((e) => e.type === "tool"), false);
  assert.equal(events[events.length - 1].type, "error");
});

test("主轨 tool_choice：none 时提示词禁止调用工具，正常文本回答不受影响", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  const realtime = {
    async* stream() {
      yield { type: "delta", text: "直接回答" };
      yield { type: "done" };
    },
  };
  const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }], tools: CLIENT_TOOLS, toolChoice: "none" }, { modelId: "m" }));
  assert.match(calls.create[0].input.message, /tool_choice=none/);
  assert.deepEqual(events.map((e) => e.type), ["delta", "done"]);
});

test("设备掉线且流静默：宽限期后主动中止并给出明确错误，不再无限挂起", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  let connected = true;
  const device = {
    async ensure() { return { id: "device_1" }; },
    async owns() { return true; },
    peek() { return { id: "device_1", name: "YZY-PRO", connected }; },
  };
  const realtime = {
    async* stream() {
      yield { type: "reasoning", text: "设备好像掉线了" };
      connected = false;
      // 之后云端既无事件也无 turn-end/run-end：模拟 Capy 把线程挂起等设备重连。
      await new Promise(() => {});
    },
  };
  const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub, nativeBridgePrimary: true, device, deviceOfflineGraceMs: 80 });
  const started = Date.now();
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }], tools: CLIENT_TOOLS }, { modelId: "m" }));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `应在宽限期后结束，而不是一直挂着（实际 ${elapsed}ms）`);
  const errorEvent = events.find((e) => e.type === "error");
  assert.ok(errorEvent, "应产出 error 事件");
  assert.match(errorEvent.error.message, /YZY-PRO/);
  assert.match(errorEvent.error.message, /已掉线/);
  assert.equal(events.some((e) => e.type === "done"), false);
  assert.equal(calls.interrupt.length, 1, "中止后应中断云端挂起的线程");
});

for (const reconnect of [true, false]) {
  test("设备静默宽限：默认 30 秒从确认离线起算，" + (reconnect ? "短暂恢复重新计时" : "连续离线才中止"), async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
    let connected = false;
    const device = { peek: () => ({ id: "device", connected }) };
    const chat = makeChat({ device });
    let result;
    const events = { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } };
    const watching = chat.watchDeviceStall(events, session).next().then(step => { result = step.value; });
    const tick = async () => {
      t.mock.timers.tick(5000);
      await new Promise(setImmediate);
    };
    await tick();
    if (reconnect) {
      for (let n = 0; n < 4; n++) await tick();
      connected = true;
      await tick();
      connected = false;
      await tick();
    }
    for (let n = 0; n < 5; n++) await tick();
    assert.equal(result, undefined);
    await tick();
    await watching;
    assert.equal(result.type, "error");
    assert.equal(result.error.status, 503);
    assert.match(result.error.message, /掉线/);
  });
}

test("设备在线且流只是慢：不会误判掉线", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  const device = {
    async ensure() { return { id: "device_1" }; },
    async owns() { return true; },
    peek() { return { id: "device_1", name: "YZY-PRO", connected: true }; },
  };
  const realtime = {
    async* stream() {
      await new Promise((resolve) => setTimeout(resolve, 200));
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub, nativeBridgePrimary: true, device, deviceOfflineGraceMs: 60 });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }], tools: CLIENT_TOOLS }, { modelId: "m" }));
  assert.equal(events.some((e) => e.type === "error"), false);
  assert.deepEqual(events.map((e) => e.type), ["delta", "done"]);
});

test("已排入实时队列的并行调用被取消后，交付时仅保留仍挂起的调用", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ waitMs: 2000 });
  let remaining;
  const app = makeApp(calls, (jamId) => {
    const submit = (invocationId) => hub.hold(jamId, { invocationId, handler: "bash", params: { command: "echo replay" } });
    const cancelled = submit("cancelled");
    remaining = submit("remaining");
    const batch = hub.flushHeld(jamId);
    assert.equal(batch.length, 2);
    hub.emitHeld(hub.contextOf(jamId), { type: "held_tool", calls: batch });
    hub.fail(jamId, cancelled.callId, "调用已取消");
  });
  const chat = makeChat({ app, realtime: idleRealtime(), toolBridge: hub, nativeBridgePrimary: true });
  const events = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "检查状态" }], tools: CLIENT_TOOLS }, { modelId: "m" }));
  const delivered = events.filter((event) => event.type === "tool").flatMap((event) => event.calls.map((call) => call.id));
  hub.unregister(calls.create[0].input.jamId);
  assert.deepEqual(delivered, [remaining.callId]);
});
