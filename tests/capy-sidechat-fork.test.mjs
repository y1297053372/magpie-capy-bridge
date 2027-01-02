import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { SqliteConversationStore } from "../src/capy/adapters/capy/sqlite-conversation-store.mjs";
import { createGatewayFetch } from "../src/capy/adapters/host/http-gateway.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry, hashMessages } from "../src/capy/application/conversation.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { latestToolReturn, verifyToolReturn } from "../src/capy/application/tool-recovery.mjs";
import { inspectSidechat, sidechatMessages } from "../src/capy/application/sidechat-fork.mjs";
import { buildTurnInput, classifyMessage } from "../src/capy/application/turn-projection.mjs";
import { parseChatRequest } from "../src/capy/protocol/openai.mjs";
import { parseResponsesRequest } from "../src/capy/protocol/responses.mjs";

const toolConflict = { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u };

const session = { orgId: "offline", uid: "worker" };
const conversation = { sessionId: "same-opening" };
const root = "F:/project/demo";
const user = content => ({ role: "user", content });
const answer = { role: "assistant", content: "ok" };
const tools = [{ type: "function", function: { name: "pwsh", parameters: { type: "object",
  properties: { description: { type: "string" }, command: { type: "string" } }, required: ["command"] } } }];
const memory = label => user("MNEMON RUNTIME MEMORY SNAPSHOT\n"
  + "Entry annotations default to importance=normal. Current instructions win. For old_text/oldText, use entry content only.\n\n"
  + "USER.md (user profile)\n" + label);
const ptc = user("<system-reminder>\nThis session has a fresh persistent PTC environment for `execute`. "
  + "Recreate variables and object handles before using them. Check files and completed external actions before repeating work. "
  + "The parent session has its own environment.\n</system-reminder>");
const clock = user("<system-reminder>\nTime sampled while preparing turn 4, step 1\n</system-reminder>");
const image = user([{ type: "text", text: "Attached image(s) from tool result:" },
  { type: "image_url", name: "secret-image", url: "data:image/png;base64,AA==" }]);
const question = user("侧边问题");
const templates = [
  "The history inherited by this branch records this tool call starting but does not include its result. The parent session may have completed it after the fork point.",
  "The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point.",
];
function placeholder({ id }, i) {
  return {
    role: "tool", toolCallId: id, id: "forked-tool-result-" + id + "-" + (30 + i), isError: true,
    error: i ? { code: "TOOL_NOT_STARTED", name: "ToolNotStartedError" }
      : { code: "TOOL_OUTCOME_UNKNOWN", name: "ToolOutcomeUnknownError" },
    content: [{ type: "text", text: templates[i] }],
  };
}
test("侧聊沿原始下标复用占位、图片和上下文事实，过滤历史后仍只投递新问题", () => {
  const call = { id: "one", name: "read", arguments: "{}" };
  const card = { role: "assistant", content: "", toolCalls: [call] };
  const result = placeholder(call, 0);
  const messages = [user("目标"), memory("old"), card, clock, result, image, question, answer, user("下一问")];
  const facts = buildTurnInput(messages);
  const fork = inspectSidechat(messages);
  assert.equal(fork.question, 6);
  assert.equal(fork.opening, false);
  assert.deepEqual(inspectSidechat(messages, facts.slice(1)), fork);
  const expected = sidechatMessages(messages, fork);
  assert.deepEqual(expected, [messages[0], question]);
  const guarded = messages.map((m, i) => [1, 3, 4, 5].includes(i)
    ? { ...m, get content() { assert.fail("重复读取侧聊上下文或工具占位"); } } : m);
  assert.deepEqual(inspectSidechat(guarded, facts), fork);
  const projected = sidechatMessages(guarded, fork, facts);
  assert.deepEqual(projected, expected);
  assert.equal(projected.at(-1), question);
  const repeated = [...messages, result];
  const repeatedFacts = buildTurnInput(repeated);
  assert.throws(() => inspectSidechat(repeated), toolConflict);
  assert.throws(() => inspectSidechat([...guarded, guarded[4]], repeatedFacts), toolConflict);
});

function history() {
  return [
    { role: "system", content: "system" }, user("原始任务"), answer, user("获取信息"), answer, user("上下文"),
    clock, memory("old"), { role: "assistant", content: "", toolCalls: [{ id: "old", name: "read", arguments: "old-args" }] },
    { role: "tool", toolCallId: "old", content: "old-result" }, image, user("继续"),
    ...Array.from({ length: 5 }, (_, i) => [answer, user("step " + i)]).flat(),
  ];
}

function offline(title, check, Store = FileConversationStore) {
  test(title, { timeout: 15000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "capy-sidechat-"));
    const previous = process.env.MAGPIE_CAPY_STATE_DIR;
    process.env.MAGPIE_CAPY_STATE_DIR = dir;
    const stores = [];
    const hub = new ToolBridgeHub({ batchMs: 1, waitMs: 600_000 });
    try {
      const registry = () => {
        const store = new Store({ dir });
        stores.push(store);
        return new ConversationRegistry({ store });
      };
      const reg = registry();
      const trace = { creates: [], sends: [], replies: [], reads: [], interrupted: [], locks: [] };
      const acquire = reg.acquire.bind(reg);
      reg.acquire = (key, options) => { trace.locks.push(key); return acquire(key, options); };
      let serial = 0;
      const ids = { uuid: () => "demo-" + ++serial, ulid: () => "test-" + ++serial };
      const state = {};
      const wait = new Set();
      function hold(jamId, n) {
        wait.add(jamId);
        for (let i = 0; i < n; i++) {
          const result = hub.hold(jamId, {
            handler: "bash", params: { command: "echo private-command-" + i }, invocationId: "demo-" + ++serial,
            respond: value => trace.replies.push({ jamId, value }),
          });
          assert.ok(result.held);
        }
      }
      const app = {
        async createJam(_auth, _org, input) {
          trace.creates.push(input);
          if (trace.creates.length === 1) hold(input.jamId, 2);
          else await state.onCreate?.(input);
          return { id: state.wrongJam ?? input.jamId, primaryMachine: { kind: "device" }, ask: null };
        },
        async sendMessage(_auth, _org, id, input) {
          trace.sends.push([id, input]);
          if (state.nextTool) { state.nextTool = false; hold(id, 1); }
        },
        async getJam(_auth, _org, id) { trace.reads.push(id); return { id, status: "idle" }; },
        async getContextUsage() {},
        async interruptJam(_auth, _org, id) { trace.interrupted.push(id); },
      };
      const chat = new ChatUseCase({
        conversations: reg, toolBridge: hub, nativeBridgePrimary: true, toolsEnabled: true, ids, app, clock: Date,
        device: { async ensure() { return { id: "device" }; } },
        realtime: { async *stream({ jamId, signal, onSubscribed }) {
          onSubscribed?.();
          if (wait.delete(jamId)) {
            if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
            return;
          }
          yield { type: "delta", text: "ok" };
          yield { type: "done" };
        } },
      });
      chat.sessionJwt = async () => {};
      chat.withFreshJwt = async (_session, _signal, fn) => fn();
      async function turn(messages, extra = {}, params = {}, auth = session) {
        const run = { conversation, clientWorkDir: root, ...extra };
        const events = [];
        for await (const event of chat.stream(auth, { model: "m", messages, tools, ...params }, run)) {
          if (event.type === "error") throw event.error;
          events.push(event);
        }
        return { run, events, calls: events.find(e => e.type === "tool")?.calls };
      }
      async function seed() {
        const base = history();
        const { calls } = await turn(base, { responseId: "parent" });
        const parent = reg.getResponse("parent");
        assert.equal(calls.length, 2);
        const echo = { role: "assistant", content: "", toolCalls: calls };
        const results = calls.map(placeholder);
        const side = (q = question, keep = false) => [
          ...base.filter((_, i) => keep || i !== 7), echo, ...results, ptc, q, memory("new"), clock,
        ];
        const real = [...base, echo, ...calls.map(({ id }) => ({ role: "tool", toolCallId: id, content: "done" }))];
        const before = structuredClone(parent);
        const context = hub.contextOf(parent.jamId);
        const offered = context.offeredCallIds;
        const offer = chat.offersByEntry.get(parent);
        const pending = [...context.pending];
        const unchanged = () => {
          assert.deepEqual(parent, before);
          assert.equal(reg.getResponse("parent"), parent);
          assert.equal(chat.offersByEntry.get(parent), offer);
          assert.equal(hub.contextOf(parent.jamId), context);
          assert.equal(context.offeredCallIds, offered);
          assert.deepEqual([...offered], calls.map(c => c.id));
          assert.equal(context.pending.size, 2);
          for (const [id, p] of pending) {
            assert.equal(hub.findByCallId(id), p);
            assert.equal(context.pending.get(id), p);
            assert.ok(!p.settled);
          }
          assert.ok(!trace.interrupted.includes(parent.jamId));
          assert.ok(!trace.replies.some(r => r.jamId === parent.jamId));
          assert.ok(!trace.sends.some(([jam]) => jam === parent.jamId));
          assert.ok(!trace.reads.includes(parent.jamId));
          assert.equal(trace.locks.filter(k => k === parent.key).length, 1);
        };
        return { base, calls, echo, parent, results, side, real, unchanged };
      }
      await check({ reg, registry, hub, trace, chat, ids, app, state, turn, seed });
    } finally {
      for (const id of hub.contexts.keys()) { hub.closeSession(id); hub.unregister(id); }
      for (const store of stores) store.close?.();
      if (previous === undefined) delete process.env.MAGPIE_CAPY_STATE_DIR;
      else process.env.MAGPIE_CAPY_STATE_DIR = previous;
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}

for (const Store of [FileConversationStore, SqliteConversationStore]) {
  offline(Store.name + " 22→28，撤下第 7 条记忆，保留父桥并在重载后连续选中子支", async f => {
    const { parent, side, unchanged } = await f.seed();
    const messages = side();
    assert.equal(parent.sentCount, 22);
    assert.ok(parent.sentHistory.withoutMemory);
    assert.equal(messages.length, 28);
    assert.equal(classifyMessage(ptc), "turn_update");
    const { run } = await f.turn(messages, { responseId: "child" });
    assert.equal(run.historyKind, "sidechat");
    assert.equal(run.recoveryTextOnly, true);
    const child = f.reg.getResponse("child");
    assert.notEqual(child.key, parent.key);
    assert.notEqual(child.jamId, parent.jamId);
    assert.equal(child.sentCount, 28);
    assert.equal(child.prefixHash, hashMessages(messages));
    assert.equal(child.heldTool, false);
    assert.equal(child.toolRecovery, undefined);
    assert.equal(f.trace.creates.length, 2);
    assert.match(f.trace.creates[1].message, /侧边问题/u);
    assert.match(f.trace.creates[1].message, /原始任务/u);
    assert.match(f.trace.creates[1].message, /只用文字/u);
    assert.doesNotMatch(f.trace.creates[1].message, /old-args|old-result|private-command|history inherited|secret-image|TOOL-CALLS/u);
    unchanged();
    const next = [...messages, answer, user("追问")];
    await f.turn(next, { responseId: "next" });
    assert.equal(f.reg.getResponse("next"), child);
    const loaded = f.registry();
    f.chat.options.conversations = loaded;
    await f.turn([...next, answer, user("第三轮")], { responseId: "third" });
    assert.equal(loaded.getResponse("third").jamId, child.jamId);
    assert.equal(loaded.getResponse("parent").generation, parent.generation);
    assert.equal(loaded.getResponse("parent").heldTool, true);
    assert.deepEqual(f.trace.sends.map(([jam]) => jam), [child.jamId, child.jamId]);
    assert.doesNotMatch(f.trace.sends[1][1].text, /history inherited|private-command/u);
    unchanged();
  }, Store);
}

offline("保留旧记忆且未声明工具，首轮桥拒绝执行，旧附件和无下标附件不投递", async f => {
  const { side, unchanged } = await f.seed();
  const messages = side(question, true);
  const index = messages.indexOf(question);
  f.state.onCreate = input => {
    const context = f.hub.contextOf(input.jamId);
    assert.equal(context.recoveryTextOnly, true);
    assert.deepEqual(context.clientTools, []);
    assert.equal(context.toolChoice, "none");
    assert.deepEqual(input.files, [{ fileId: "allowed" }]);
  };
  await f.turn(messages, { fileEntries: [
    { messageIndex: 1, file: { fileId: "old" } }, { messageIndex: index, file: { fileId: "allowed" } },
    { messageIndex: -1, file: { fileId: "unknown" } }, { messageIndex: index + 1, file: { fileId: "snapshot" } },
  ] }, { tools: undefined });
  unchanged();
});

offline("独立窗口标识、系统项移动和结果之间的图片、时间提醒只上传新问题附件", async f => {
  const { side, unchanged } = await f.seed();
  const input = side();
  input.shift();
  input.splice(2, 0, { role: "developer", content: "changed" }, { role: "system", content: "new" });
  input.splice(input.findIndex(m => m.isError) + 1, 0, image, clock);
  let selection;
  const other = { conversation: { sessionId: "other" } };
  await f.turn(input, { ...other, responseId: "child", uploadFiles: async (start, end, indexes) => {
    selection = [start, end, ...indexes]; return [];
  } });
  assert.deepEqual(selection, [input.indexOf(question), undefined, input.indexOf(question)]);
  await f.turn([...input, answer, user("新一轮")], other);
  assert.equal(f.trace.sends[0][0], f.reg.getResponse("child").jamId);
  unchanged();
});

offline("子支首轮在途时，主线程正常回填整批并先结束，子支后续仍可选中", async f => {
  const { side, parent, real } = await f.seed();
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  f.state.onCreate = () => { started.resolve(); return resume.promise; };
  const child = f.turn(side(), { responseId: "side" });
  await Promise.race([started.promise, child]);
  try {
    assert.equal(parent.busy, false);
    assert.equal((await f.turn(real)).run.historyKind, "tool");
    assert.deepEqual(f.trace.sends, []);
    assert.equal(f.trace.replies.length, 2);
    assert.equal(parent.heldTool, false);
  } finally { resume.resolve(); }
  await child;
  await f.turn([...side(), answer, user("下一轮")]);
  assert.equal(f.trace.sends[0][0], f.reg.getResponse("side").jamId);
  assert.equal(f.reg.getResponse("parent"), parent);
});

offline("两支同时新建，各自独占子锁和响应引用，随后按各自问题复用", async f => {
  const { side, unchanged } = await f.seed();
  const both = Promise.withResolvers();
  f.state.onCreate = () => {
    if (f.trace.creates.length === 3) both.resolve();
    return both.promise;
  };
  const inputs = ["甲", "乙"].map(text => side(user(text)));
  await Promise.all(inputs.map((messages, i) => f.turn(messages, { responseId: "branch" + i })));
  const children = [0, 1].map(i => f.reg.getResponse("branch" + i));
  assert.notEqual(children[0].key, children[1].key);
  assert.notEqual(children[0].jamId, children[1].jamId);
  for (const [i, messages] of inputs.entries()) {
    await f.turn([...messages, answer, user("追问")]);
    assert.equal(f.trace.sends[i][0], children[i].jamId);
  }
  unchanged();
});

offline("子支第二轮重新声明工具，第三轮只结算子调用", async f => {
  const { side, unchanged } = await f.seed();
  const input = side();
  await f.turn(input, { responseId: "child" });
  const next = [...input, answer, user("执行独立操作")];
  f.state.nextTool = true;
  const { calls } = await f.turn(next);
  const child = f.reg.getResponse("child");
  assert.equal(child.heldTool, true);
  assert.equal(calls.length, 1);
  await f.turn([...next, { role: "assistant", toolCalls: calls, content: "" },
    { role: "tool", toolCallId: calls[0].id, content: "ok" }]);
  assert.equal(child.heldTool, false);
  assert.deepEqual(f.trace.replies.map(r => r.jamId), [child.jamId]);
  unchanged();
});

for (const responses of [false, true]) {
  const protocol = responses ? "Responses" : "Chat Completions";
  offline(protocol + " 网关端到端，仅凭正文识别继承模板，父响应不能用作侧边增量", async f => {
    const uploaded = [];
    const request = createGatewayFetch({
      getAuth: async () => ({ access: "fixture", refresh: {
        clientJwt: "fixture", sessionId: "offline", userId: session.uid, orgId: session.orgId,
      } }),
      loadCatalogFor: async () => ({ models: [{ id: "m", name: "demo" }] }),
      conversations: f.reg, chat: f.chat, app: f.app, ids: f.ids, clock: Date, toolsEnabled: true, logger: { event() {} },
      attachmentFetch: assert.fail, fetchImpl: assert.fail,
      async uploadAttachments(_session, files) {
        uploaded.push(files.map(file => file.name));
        return files.map(file => ({ file: { fileId: file.name } }));
      },
    });
    const route = responses ? "responses" : "chat/completions";
    const post = (messages, extra) => request("https://example.invalid/v1/" + route, {
      method: "POST", headers: { "x-magpie-session": "shared" },
      body: JSON.stringify({ model: "m", tools, ...responses ? { input: messages } : { messages }, ...extra }),
    });
    const withImage = (text, name) => user([{ type: "text", text },
      { type: "image_url", image_url: "data:image/png;base64,AA==", name }]);
    const input = [withImage("main", "inherited.png")];
    const original = await post(input);
    assert.equal(original.status, 200);
    const output = await original.json();
    const calls = responses ? output.output.filter(m => m.type === "function_call") : output.choices[0].message.tool_calls;
    assert.equal(calls.length, 2);
    const echo = responses ? calls : [{ role: "assistant", content: "", tool_calls: calls }];
    const results = calls.map((call, i) => responses
      ? { type: "function_call_output", call_id: call.call_id, output: templates[i] }
      : { role: "tool", tool_call_id: call.id, content: templates[i] });
    const branch = [...input, ...echo, ...results, withImage("question", "new.png")];
    assert.equal((await post(branch, { previous_response_id: output.id })).status, 409);
    if (responses) {
      assert.equal((await post(results, { previous_response_id: output.id })).status, 409);
      assert.equal((await post(branch, { conversation: "delta" })).status, 409);
    }
    const reply = await post(branch);
    assert.equal(reply.status, 200);
    assert.equal(f.trace.creates.length, 2);
    const parent = f.trace.creates[0].jamId;
    if (responses) {
      assert.equal(f.reg.getResponse(output.id).jamId, parent);
      assert.equal(f.reg.getResponse((await reply.json()).id).jamId, f.trace.creates[1].jamId);
    }
    assert.equal(f.hub.pendingFor(parent).length, 2);
    assert.deepEqual(f.trace.replies, []);
    assert.deepEqual(uploaded, [["inherited.png"], ["new.png"]]);
    assert.deepEqual(f.trace.creates[1].files, [{ fileId: "new.png" }]);
    assert.doesNotMatch(f.trace.creates[1].message, /history inherited|private-command|inherited\.png/u);
  });

  offline(protocol + " 只保留合成结果证据，正文被替换时可用 fork 编号与错误码核对", async f => {
    const { base, echo, results, unchanged } = await f.seed();
    const raw = results.map(m => ({
      role: "tool", tool_call_id: m.toolCallId, id: m.id, error: { ...m.error, other: "ignored" }, is_error: true, content: "",
    }));
    const parsed = responses
      ? parseResponsesRequest({ model: "m", input: raw.map(m => ({ ...m, type: "function_call_output", call_id: m.tool_call_id, output: "" })) })
      : parseChatRequest({ model: "m", messages: raw });
    assert.deepEqual(parsed.messages[0].error, results[0].error);
    assert.equal(parsed.messages[1].id, results[1].id);
    assert.equal(latestToolReturn([echo, ...parsed.messages]), null);
    await f.turn([...base, echo, ...parsed.messages, question]);
    unchanged();
  });
}

offline("真实工具错误正常回填，用户引用模板不会触发 fork", async f => {
  const { parent, real } = await f.seed();
  for (const m of real.slice(-2)) Object.assign(m, { content: "Error: process failed", isError: true });
  real.at(-1).content = 'const label = "TOOL_NOT_STARTED";\nconst text = "' + templates[0] + '";';
  real.push(user(templates[0]));
  assert.equal(inspectSidechat(real), undefined);
  assert.equal((await f.turn(real)).run.historyKind, "matched");
  assert.equal(f.trace.sends.length, 1);
  assert.equal(f.trace.sends[0][0], parent.jamId);
  assert.equal(f.trace.sends[0][1].text.split("\n\n")[0], templates[0]);
  assert.equal(f.trace.sends[0][1].text.split(templates[0]).length, 2);
  assert.equal(f.trace.replies.length, 2);
  assert.equal(parent.heldTool, false);
  assert.equal(f.trace.creates.length, 1);
});

for (const [label, change] of [
  ["缺失结果", (m, i) => m.splice(i, 1)],
  ["重复结果", (m, i) => { m[i + 1] = m[i]; }],
  ["错号", (m, i) => { m[i].toolCallId = "wrong"; }],
  ["混合真实结果", (m, i) => { m[i + 1] = { role: "tool", toolCallId: m[i + 1].toolCallId, content: "real" }; }],
  ["助手调用重复", (m, i) => { m[i - 1].toolCalls[1] = m[i - 1].toolCalls[0]; }],
  ["助手参数被改写", (m, i) => { m[i - 1].toolCalls[0].arguments = "{}"; }],
  ["擅改前文", m => { m[3].content = "changed"; }],
  ["纯快照", m => m.splice(m.length - 3, 1)],
  ["后台任务通知", m => { m[m.length - 3] = user("background job demo (pwsh: build) finished successfully. No new output."); }],
]) {
  offline(label + " 必须保留原桥与锁", async f => {
    const { side, unchanged } = await f.seed();
    for (const keep of [true, false]) {
      const messages = structuredClone(side(question, keep));
      change(messages, messages.findIndex(m => m.isError));
      await assert.rejects(f.turn(messages), toolConflict);
    }
    assert.equal(f.trace.creates.length, 1);
    unchanged();
  });
}

offline("跨目录、模型、账号、组织或既有其他会话时不借用父记录", async f => {
  const { side, unchanged } = await f.seed();
  const other = { conversation: { sessionId: "other" } };
  await f.turn([user("unrelated")], other);
  for (const args of [
    [{ clientWorkDir: root + "/other" }], [{ modelId: "other" }], [{}, {}, { ...session, uid: "other" }],
    [{}, {}, { ...session, orgId: "other" }], [other], [{ responseId: "parent" }], [{}, { toolChoice: "required" }],
  ]) await assert.rejects(f.turn(side(), ...args), toolConflict);
  assert.equal(f.trace.creates.length, 2);
  unchanged();
});

offline("跨 jam 的全局调用索引、缺失交付编号、损坏的核对点均不能建立分支", async f => {
  const { side, calls, parent, unchanged } = await f.seed();
  const p = f.hub.findByCallId(calls[0].id);
  const offered = f.hub.contextOf(parent.jamId).offeredCallIds;
  for (const [target, field, value] of [
    [p, "jamId", "other"], [parent, "replyHash", ""], [parent.toolRecovery, "sentCount", 99],
    [parent.toolRecovery, "batchHash", "invalid"], [parent.toolRecovery, "prefixHash", ""],
    [parent.sentHistory, "withoutMemory", ""], [parent, "toolRecovery", undefined],
  ]) {
    const saved = target[field];
    target[field] = value;
    try { await assert.rejects(f.turn(side()), toolConflict); }
    finally { target[field] = saved; }
  }
  offered.delete(calls[1].id);
  await assert.rejects(f.turn(side()), toolConflict);
  offered.add(calls[1].id);
  unchanged();
});

offline("拒绝截断、增量、无首问和父引用，合成结果不能通过交付复核", async f => {
  const { echo, results, side, parent, unchanged } = await f.seed();
  assert.equal(latestToolReturn([echo, ...results, question]), null);
  assert.throws(() => verifyToolReturn(f.hub, parent, {
    calls: echo.toolCalls.map(c => c.id), results, start: 0,
  }, false), toolConflict);
  for (const input of [results, [echo, ...results, question], [...results, question], side().slice(1, -4)])
    await assert.rejects(f.turn(input), toolConflict);
  for (const extra of [{ deltaInput: true }, { reuseEntry: parent }, { conversation: {} }])
    await assert.rejects(f.turn(side(), extra), toolConflict);
  await assert.rejects(f.turn(side(), {}, { previousResponseId: "parent" }), toolConflict);
  unchanged();
});

offline("仅共用错误码、崩溃修复消息或残缺模板只拒收，不结算也不建立分支", async f => {
  const { base, echo, results, unchanged } = await f.seed();
  for (const fields of [
    { error: { code: "TOOL_OUTCOME_UNKNOWN" } }, { error: { name: "ToolNotStartedError" } },
    { id: "interrupted-tool-result-test-1" }, { id: "forked-tool-result-wrong" },
    { content: "The history inherited by this branch records this tool call starting" },
    { content: ' {"error":{"code":"TOOL_OUTCOME_UNKNOWN"}}' },
    { content: "[TOOL_NOT_STARTED] " + templates[0] },
    { content: templates[0], isError: false },
    { content: "The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed." },
  ]) {
    const batch = results.map(({ toolCallId }) => ({ role: "tool", toolCallId, isError: true, content: "error", ...fields }));
    assert.equal(latestToolReturn(batch), null);
    await assert.rejects(f.turn([...base, echo, ...batch, question]), toolConflict);
  }
  unchanged();
});

offline("创建返回父 jam、子响应冲突和容量不足时保留父记录", async f => {
  const { side, parent, unchanged } = await f.seed();
  f.state.wrongJam = parent.jamId;
  await assert.rejects(f.turn(side()), { status: 503 });
  unchanged();
  f.state.wrongJam = undefined;
  const max = f.reg.max;
  f.reg.max = 1;
  await assert.rejects(f.turn(side()), toolConflict);
  assert.equal(f.reg.entries.size, 1);
  unchanged();
  f.reg.max = max;
  f.state.onCreate = () => { f.reg.bindResponse("taken", parent); };
  await assert.rejects(f.turn(side(), { responseId: "taken" }), { status: 503 });
  assert.equal(f.reg.getResponse("taken"), parent);
  assert.equal(f.reg.entries.size, 1);
  unchanged();
});

offline("子分支拒绝重复首轮及篡改历史，撤下首轮新记忆后仍命中原子线程", async f => {
  const { side, unchanged } = await f.seed();
  const input = side();
  await f.turn(input, { responseId: "child" });
  await assert.rejects(f.turn(input), toolConflict);
  await assert.rejects(f.turn([...input, { ...answer, content: "forged" }, user("追问")]), toolConflict);
  const altered = structuredClone(input);
  altered[3].content = "changed";
  await assert.rejects(f.turn([...altered, answer, user("追问")]), toolConflict);
  const moved = [...input.slice(0, -2), clock, answer, ptc, user("追问"), memory("updated")];
  await assert.rejects(f.turn(moved, { fileEntries: [
    { messageIndex: -1, file: { fileId: "unknown" } },
  ] }), { status: 400 });
  const { run } = await f.turn(moved, { responseId: "later", fileEntries: [
    { messageIndex: moved.length - 1, file: { fileId: "snapshot" } },
  ] });
  assert.equal(run.historyKind, "memory_shift");
  assert.equal(f.reg.getResponse("child"), f.reg.getResponse("later"));
  assert.equal(f.trace.sends[0][1].files, undefined);
  assert.equal(f.trace.creates.length, 2);
  unchanged();
});
