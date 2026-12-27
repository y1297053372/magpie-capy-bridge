// 原生工具桥主轨回归：Capy 用自己的原生工具 -> 设备隧道 hold -> 映射为客户端工具 -> settle 回传。
import test from "node:test";
import assert from "node:assert/strict";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry, hashMessages } from "../src/capy/application/conversation.mjs";
import { collectAttachments } from "../src/capy/application/attachments.mjs";
import path from "node:path";
import { ToolBridgeHub, buildClientCall, matchClientTool, parseClientTools, wrapPosixForPowerShell, inferToolError, shapeClientResult } from "../src/capy/application/tool-bridge.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";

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
  const second = await collect(chat.stream(session, { model: "m", messages, tools: CLIENT_TOOLS }, { modelId: "m", conversation }));
  assert.equal(calls.create.length, 1, "第二次请求应复用同一 jam，而不是新建线程");
  assert.ok(calls.send.length === 0, "续轮不应重新 sendMessage");
  assert.ok(second.some((e) => e.type === "delta" && e.text.includes("最终答案")));
  assert.equal(hub.hasPending(jamA), false, "工具结果应已 settle 掉挂起调用");
});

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

test("主轨：重载后旧 jam 无 pending 且探测 busy 时自愈并新建线程，不再 503", async () => {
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
  const second = await collect(chat2.stream(session, { model: "m", messages, tools: CLIENT_TOOLS }, { modelId: "m", conversation }));
  assert.equal(calls2.create.length, 1, "自愈后应新建线程继续，而不是反复 503");
  assert.ok(second.some((e) => e.type === "delta" && e.text.includes("恢复后回答")));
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

test("主轨：DSH 独有工具与 MCP 工具都通过 JSON 信封回退提示暴露给 Capy 模型", async () => {
  const calls = { create: [], send: [], interrupt: [] };
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  const realtime = { async* stream() { yield { type: "delta", text: "ok" }; yield { type: "done" }; } };
  const chat = makeChat({ app: makeApp(calls), realtime, toolBridge: hub, nativeBridgePrimary: true });
  // 模拟 MCP 已注册：有持久化/最近客户端工具表时，不再注入 JSON 信封提示。
  hub.persistedClientTools = parseClientTools(CLIENT_TOOLS);
  const tools = [
    ...CLIENT_TOOLS,
    { type: "function", function: { name: "todo_write", description: "Record todos", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "mcp__github__get_me", description: "Get GitHub user", parameters: { type: "object", properties: {} } } },
  ];
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "记录待办并查 GitHub 用户" }], tools }, { modelId: "m" }));
  const prompt = calls.create[0].input.message;
  assert.doesNotMatch(prompt, /"tool_calls"\s*:/, "MCP 已注册时不应再输出 JSON 信封提示");
  assert.doesNotMatch(prompt, /可用工具：/, "MCP 已注册时不再列额外工具表");
  assert.match(prompt, /记录待办并查 GitHub 用户/);
  assert.doesNotMatch(prompt, /可用工具：read；/, "原生已桥接工具不应重复列进额外工具表");
});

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
