import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { SqliteConversationStore } from "../src/capy/adapters/capy/sqlite-conversation-store.mjs";
import { recoveryDecision, recoveryTextOnlyOf } from "../src/capy/adapters/capy/invocation-router.mjs";
import { createGatewayFetch } from "../src/capy/adapters/host/http-gateway.mjs";
import { estimateTokens } from "../src/capy/adapters/platform/token-estimate.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry } from "../src/capy/application/conversation.mjs";
import { NativeToolGuard } from "../src/capy/application/native-tool-guard.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { PROMPT_CHAR_LIMIT } from "../src/capy/domain/chat.mjs";

const user = content => ({ role: "user", content });
const answer = content => ({ role: "assistant", content });
const base = [user("original goal")];
const parent = { "x-magpie-session": "main" };
const agent = name => ({ ...parent, "x-claude-code-agent-id": name });
const spec = { name: "pwsh", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } };
const question = user("branch question");
const notice = { ...user("private automatic message"), source: { kind: "tool-jobs" } };
const memory = label => user("MNEMON RUNTIME MEMORY SNAPSHOT\n"
  + "Entry annotations default to importance=normal. Current instructions win. For old_text/oldText, use entry content only.\n\n"
  + "USER.md (user profile)\n" + label);
const refresh = user("<system-reminder>\nThe following information describes your current session:\n\nNEW_ENV\n</system-reminder>");
const updates = [notice, user("background job demo (pwsh: build) finished successfully. No new output."),
  user("<environment_context><cwd>demo</cwd></environment_context>"),
  user("MNEMON RUNTIME MEMORY SNAPSHOT\nUSER.md (user profile) …"),
  { ...user("private reset"), source: { kind: "ptc-mode" } }];
const file = (text, data) => user([{ type: "text", text }, { type: "input_file", filename: "notes.txt",
  ...data.startsWith("https:") ? { file_url: data } : { file_data: "data:text/plain;base64," + Buffer.from(data).toString("base64") } }]);

function offline(title, check, Store = FileConversationStore) {
  test(title, { timeout: 12000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "capy-matrix-"));
    const previous = process.env.MAGPIE_CAPY_STATE_DIR;
    process.env.MAGPIE_CAPY_STATE_DIR = dir;
    const stores = [];
    const hub = new ToolBridgeHub({ batchMs: 1, waitMs: 600_000 });
    try {
      function load() {
        const store = new Store({ dir });
        stores.push(store);
        return new ConversationRegistry({ store });
      }
      const registry = load(), locks = [], events = [], creates = [], sends = [], uploads = [], settled = [], interrupts = [];
      const acquire = registry.acquire.bind(registry);
      registry.acquire = (key, opts) => { locks.push(key); return acquire(key, opts); };
      const branches = [];
      const logger = { event(name, fields) {
        if (name === "fresh_branch_committed") branches.push(fields);
        if (["rq_ambiguity", "branch_isolated"].includes(name)) events.push([name, fields]);
      } };
      let serial = 0;
      const next = () => "fixture-" + ++serial;
      const ids = { uuid: next, ulid: next };
      const state = { holds: 0, downloads: 0 };
      const waiting = new Set();
      const nativeToolGuard = new NativeToolGuard(id => registry.isRecoveryJam(id));
      function hold(jamId) {
        if (state.holds) waiting.add(jamId);
        for (let i = 0; i < state.holds; i++) {
          assert.ok(hub.hold(jamId, { handler: "bash", invocationId: next(), params: { command: "echo private-operation" },
            respond: value => { settled.push([jamId, value.result]); state.onSettle?.(jamId); },
          }).held);
        }
        state.holds = 0;
      }
      const app = {
        async createJam(_auth, _org, input) {
          creates.push(input);
          hold(input.jamId);
          await state.onCreate?.(input);
          return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
        },
        async sendMessage(_auth, _org, jam, input) { sends.push([jam, input]); hold(jam); },
        async interruptJam(_auth, _org, jam) { interrupts.push(jam); },
        async getJam(_auth, _org, id) { return { id, status: "idle" }; },
        async getContextUsage() {},
      };
      const chat = new ChatUseCase({
        conversations: registry, toolBridge: hub, nativeToolGuard, nativeBridgePrimary: true, toolsEnabled: true,
        ids, app, clock: Date, logger, device: { async ensure() { return { id: "device" }; } },
        realtime: { async *stream({ jamId, signal, onSubscribed }) {
          onSubscribed?.();
          if (waiting.delete(jamId)) {
            if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
            return;
          }
          await state.onReply?.(jamId);
          if (state.reply) return yield* state.reply;
          yield { type: "delta", text: "verified answer" };
          yield { type: "done" };
        } },
      });
      chat.sessionJwt = async () => {};
      chat.withFreshJwt = async (_session, _signal, fn) => fn();
      const fetch = createGatewayFetch({
        getAuth: async () => ({ access: "fixture", refresh: {
          clientJwt: "fixture", sessionId: "offline", userId: "worker", orgId: "demo",
        } }),
        loadCatalogFor: async () => ({ models: [{ id: "m", name: "demo" }] }),
        conversations: registry, chat, app, ids, clock: Date, toolsEnabled: true, logger,
        async attachmentFetch() {
          state.downloads++;
          return state.downloads === 1 ? new Response("history", { headers: { "content-type": "text/plain" } })
            : new Response("", { status: 410 });
        },
        async uploadAttachments(_session, attachments) {
          uploads.push(attachments.map(a => [a.messageIndex, Buffer.from(a.bytes).toString()]));
          return attachments.map(a => ({ file: { fileId: a.name, mediaType: a.mediaType } }));
        },
      });
      function send(messages, headers, extra) {
        const responses = !state.chat;
        const route = responses ? "responses" : "chat/completions";
        const request = responses ? { input: messages, tools: [{ type: "function", ...spec }] }
          : { messages, tools: [{ type: "function", function: spec }] };
        return fetch("https://example.invalid/v1/" + route, {
          headers, method: "POST", body: JSON.stringify({ model: "m", ...request, ...extra }),
        });
      }
      async function post(messages, headers = parent, status = 200, extra = {}) {
        const responses = !state.chat;
        const reply = await send(messages, headers, extra);
        const body = await reply.json();
        assert.equal(reply.status, status, body.error?.message);
        if (status === 409) {
          assert.equal(reply.headers.get("x-should-retry"), "false");
          assert.equal(body.error.status, 409);
          assert.equal(body.error.retryable, false);
          assert.match(body.error.message, /工具可能已执行.*检查文件或进程状态.*避免重复操作/u);
        }
        if (status !== 200) return body;
        const output = responses ? body.output : [body.choices[0].message];
        const ids = responses ? output.filter(m => m.type === "function_call").map(m => m.call_id)
          : (output[0].tool_calls ?? []).map(m => m.id);
        const results = ids.map(id => responses
          ? { type: "function_call_output", call_id: id, output: "private-result" }
          : { role: "tool", tool_call_id: id, content: "private-result" });
        return { body, output, ids, results, history: [...messages, ...output, ...results] };
      }
      async function seed(headers = parent, input = base, count = 1) {
        state.holds = count;
        const response = await post(input, headers);
        assert.equal(response.ids.length, count);
        const entry = [...registry.entries.values()].find(e => hub.hasPending(e.jamId));
        const before = structuredClone(entry);
        const offer = chat.offersByEntry.get(entry);
        const bridge = hub.contextOf(entry.jamId);
        const pending = [...bridge.pending], offered = bridge.offeredCallIds;
        const ref = registry.responses.get(response.body.id);
        const acquired = locks.length, completed = settled.length;
        const unchanged = () => {
          assert.deepEqual(entry, before);
          assert.equal(registry.responses.get(response.body.id), ref);
          assert.equal(chat.offersByEntry.get(entry), offer);
          assert.equal(hub.contextOf(entry.jamId), bridge);
          assert.equal(bridge.offeredCallIds, offered);
          assert.ok(!locks.slice(acquired).includes(entry.key));
          assert.ok(!interrupts.includes(entry.jamId));
          assert.ok(!settled.slice(completed).some(([id]) => id === entry.jamId));
          for (const [id, item] of pending) {
            assert.equal(hub.findByCallId(id), item);
            assert.equal(bridge.pending.get(id), item);
            assert.ok(!item.settled);
          }
        };
        return { ...response, entry, unchanged };
      }
      await check({ chat, registry, hub, nativeToolGuard, send, post, seed, load, state, events, branches, creates, sends, uploads, settled });
    } finally {
      for (const id of hub.contexts.keys()) { hub.closeSession(id); hub.unregister(id); }
      for (const store of stores) store.close?.();
      if (previous === undefined) delete process.env.MAGPIE_CAPY_STATE_DIR;
      else process.env.MAGPIE_CAPY_STATE_DIR = previous;
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}

const prefix = "（提示：对话历史较长，已省略较早的部分上下文；如需引用早期细节，请补充说明。）\n\n";
const switched = [user("changed opening"), answer("finished elsewhere"), question,
  user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]")];

for (const chat of [true, false]) {
  const protocol = chat ? "Chat" : "Responses";
  offline(protocol + " 未裁剪的切回分支不提示", async f => {
    f.state.chat = chat;
    await f.post(base);
    const result = await f.post(switched);
    assert.deepEqual(f.branches.map(b => b.truncated), [false]);
    assert.equal(chat ? result.output[0].content : result.output[0].content[0].text, "verified answer");
  });

  for (const stream of [false, true]) for (const tool of [false, true]) {
    offline(`${protocol} ${stream ? "SSE" : "JSON"} 长分支只提示一次，${tool ? "先交付并行工具再回填" : "正文回传后继续原分支"}`, async f => {
      f.state.chat = chat;
      await f.post(base);
      const input = [{ role: "system", content: "s".repeat(PROMPT_CHAR_LIMIT) }, ...switched];
      if (tool) f.state.holds = 2;
      else f.state.reply = [...stream ? [{ type: "delta", text: "答" }, { type: "delta", text: "案" }] : [],
        { type: "final", text: "答案" }, { type: "done" }];
      const reply = await f.send(input, parent, { stream });
      const raw = await reply.text();
      assert.equal(reply.status, 200, raw.slice(0, 200));
      const frames = stream ? raw.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6))) : [];
      const body = stream ? frames.at(-1).response : JSON.parse(raw);
      const deltas = frames.flatMap(frame => frame.choices?.map(c => c.delta) ?? []);
      const expected = prefix + (tool ? "" : "答案");
      const calls = deltas.flatMap(d => d.tool_calls ?? []);
      const output = !chat ? body.output : !stream ? [body.choices[0].message]
        : [{ ...answer(deltas.map(d => d.content).join("")), ...calls.length ? { tool_calls: calls } : {} }];
      assert.equal(chat ? output[0].content : output[0].content[0].text, expected);
      if (chat) {
        const choices = stream ? frames.flatMap(frame => frame.choices ?? []) : body.choices;
        assert.deepEqual(choices.map(c => c.finish_reason).filter(Boolean), [tool ? "tool_calls" : "stop"]);
        if (stream) {
          assert.equal(raw.split("data: [DONE]").length, 2);
          assert.equal(frames.filter(frame => frame.usage).length, 1);
          if (tool) assert.ok(deltas.findIndex(d => d.content) < deltas.findIndex(d => d.tool_calls));
        }
      } else if (stream) {
        assert.equal(frames[0].type, "response.created");
        assert.equal(frames.at(-1).type, "response.completed");
        assert.deepEqual(frames.map(frame => frame.sequence_number), frames.map((_, i) => i));
        assert.equal(frames.filter(frame => frame.type === "response.output_text.delta").map(frame => frame.delta).join(""), expected);
        assert.deepEqual(frames.filter(frame => frame.type === "response.output_text.done").map(frame => frame.text), [expected]);
        assert.deepEqual(frames.filter(frame => frame.type === "response.output_item.added").map(frame => frame.item.type),
          tool ? ["message", "function_call", "function_call"] : ["message"]);
        assert.deepEqual(frames.filter(frame => frame.type === "response.function_call_arguments.done").map(frame => frame.arguments),
          output.slice(1).map(item => item.arguments));
      }
      const tools = chat ? (output[0].tool_calls ?? []).map(c => ({ id: c.id, ...c.function }))
        : output.slice(1).map(c => ({ id: c.call_id, name: c.name, arguments: c.arguments }));
      assert.deepEqual(tools.map(c => c.name), tool ? ["pwsh", "pwsh"] : []);
      const usage = stream && chat ? frames.at(-1).usage : body.usage;
      assert.equal(chat ? usage.completion_tokens : usage.output_tokens,
        estimateTokens(tool ? tools.map(c => c.name + c.arguments).join("") : "答案"));
      const branch = f.creates[1];
      assert.deepEqual(f.branches.map(b => b.truncated), [true]);
      assert.ok(branch.message.length <= PROMPT_CHAR_LIMIT && branch.message.includes(question.content));
      assert.ok(!branch.message.includes(prefix.trimEnd()));
      const results = tools.map(({ id }) => chat ? { role: "tool", tool_call_id: id, content: "ok" }
        : { type: "function_call_output", call_id: id, output: "ok" });
      f.state.reply = undefined;
      const next = await f.post([...input, ...output, ...results, ...tool ? [] : [user("continue")]]);
      assert.equal(chat ? next.output[0].content : next.output[0].content[0].text, "verified answer");
      assert.equal(f.creates.length, 2);
      assert.deepEqual(f.settled.map(([id]) => id), tool ? [branch.jamId, branch.jamId] : []);
      assert.deepEqual(f.sends.map(([id, request]) => [id, request.text]), tool ? [] : [[branch.jamId, "continue"]]);
    });
  }
  for (const [client, original, child] of [
    ["Claude Code", parent, agent("sub")],
    ["Codex", { session_id: "one" }, { session_id: "two" }],
    ["OpenCode", { "x-opencode-session-id": "one" }, { "x-opencode-parent-session-id": "one", "x-opencode-session-id": "child" }],
    ["Cline/Cursor", { "x-session-id": "one" }, { "x-session-id": "two" }],
    ["DSH", parent, { ...parent, "x-magpie-subagent": "child" }],
    ["无会话", {}, {}],
  ]) {
    offline(protocol + " " + client + " 继承并行工具和新问题只取得子锁，子支可再交付工具", async f => {
      f.state.chat = chat;
      const first = await f.seed(original, base, 2);
      const input = [...first.history, ...updates, question];
      f.state.onCreate = ({ jamId }) => {
        const context = f.hub.contextOf(jamId);
        assert.deepEqual(context.clientTools, []);
        assert.equal(context.toolChoice, "none");
        assert.equal(context.recoveryTextOnly, true);
      };
      const branch = await f.post(input, child);
      const created = f.creates[1];
      assert.notEqual(first.entry.jamId, created.jamId);
      assert.match(created.message, /branch question/);
      assert.match(created.message, /不要调用工具、重放旧操作/);
      assert.doesNotMatch(created.message, /private-|TOOL-CALLS|MNEMON|environment_context|background job/);
      if (!chat) assert.equal(f.registry.getResponse(branch.body.id).sentCount, input.length);
      assert.deepEqual(f.events, [["rq_ambiguity", { decision: "isolate", count: 2 }],
        ["branch_isolated", { decision: "inherited", count: 1 }]]);
      f.state.holds = 1;
      const next = await f.post([...input, ...branch.output, user("use declared tool")], child);
      assert.equal(next.ids.length, 1);
      await f.post(next.history, child);
      assert.deepEqual(f.settled.map(([id]) => id), [created.jamId]);
      assert.equal(f.sends[0][0], created.jamId);
      first.unchanged();
      await f.post(first.history, original);
      assert.equal(f.settled.length, 3);
    });
  }

  offline(protocol + " 同一执行者合法 R + Q，后台通知、环境、记忆和 PTC 不进入结果", async f => {
    f.state.chat = chat;
    const first = await f.seed();
    const revision = first.entry.revision;
    await f.post([...first.history, ...updates, question]);
    assert.equal(first.entry.revision, revision + 1);
    assert.equal(f.creates.length, 1);
    assert.equal(f.settled.length, 1);
    const result = JSON.stringify(f.settled[0]);
    assert.match(result, /private-result/);
    assert.doesNotMatch(result, /branch question/);
    assert.deepEqual(f.sends.map(([jam, input]) => [jam, input.text]), [[first.entry.jamId, question.content]]);
    assert.doesNotMatch(result, /private automatic|private reset|MNEMON|environment_context|background job/);
    assert.deepEqual(f.events, []);
  });

  offline(protocol + " 完整助手答复被编辑后保留改写，不在原线程静默续发", async f => {
    f.state.chat = chat;
    await f.post(base);
    const input = [...base, answer("edited response"), question];
    const branch = await f.post(input);
    assert.match(f.creates[1].message, /edited response/);
    assert.equal(f.sends.length, 0);
    await f.post([...input, ...branch.output, ...updates, user("go on")]);
    assert.equal(f.sends[0][0], f.creates[1].jamId);
    assert.equal(f.sends[0][1].text, "go on");
  });

  offline(protocol + " 原线程换位保留最新记忆和环境，通知不进入正文也不能单独追问", async f => {
    f.state.chat = chat;
    const original = await f.post([...base, memory("old")]);
    const prefix = [...base, ...original.output];
    await f.post([...prefix, notice, refresh, memory("new")], parent, 400);
    const tail = [refresh, question, memory("new")];
    await f.post([...prefix, notice, ...tail, notice]);
    assert.equal(f.creates.length, 1);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0][1].text, tail.map(m => m.content).join("\n\n"));
    assert.deepEqual(f.events, []);
  });

  offline(protocol + " 隔离子支重载换位后仍只发送新问题，改写回声不能回落到整段新建", async f => {
    f.state.chat = chat;
    const first = await f.seed();
    const child = agent("shift");
    const prefix = [...first.history, question];
    const branch = await f.post([...prefix, memory("old")], child);
    f.chat.options.conversations = f.load();
    const tail = [notice, refresh, user("follow up"), memory("new")];
    await f.post([...prefix, answer("changed"), ...tail], child, 409);
    await f.post([...prefix, ...branch.output, ...tail], child);
    assert.equal(f.creates.length, 2);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0][0], f.creates[1].jamId);
    assert.equal(f.sends[0][1].text, "follow up");
    first.unchanged();
  }, chat ? FileConversationStore : SqliteConversationStore);
}

for (const Store of [FileConversationStore, SqliteConversationStore]) {
  offline(Store.name + " 子线程创建期间父桥可结算，持久化重载后继续阻断迟到调用", async f => {
    const first = await f.seed();
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    f.state.onCreate = () => { started.resolve(); return resume.promise; };
    const input = [...first.history, question];
    const waiting = f.post(input, agent("child"));
    await Promise.race([started.promise, waiting]);
    try {
      first.unchanged();
      await f.post(first.history);
      assert.equal(first.entry.heldTool, false);
      assert.equal(f.settled.length, 1);
    } finally { resume.resolve(); }
    const child = await waiting;
    const loaded = f.load();
    const entry = loaded.getResponse(child.body.id);
    const deps = { nativeToolGuard: new NativeToolGuard(id => loaded.isRecoveryJam(id)), toolBridge: f.hub };
    assert.ok(recoveryTextOnlyOf(deps, entry.jamId).active);
    assert.ok(recoveryDecision(deps, entry.jamId, "bash"));
    assert.equal(recoveryDecision(deps, entry.jamId, "mcp_sync"), null);
    assert.equal(loaded.getResponse(first.body.id).revision, first.entry.revision);
    f.chat.options.conversations = loaded;
    await f.post([...input, ...child.output, user("next")], agent("child"));
    assert.equal(f.sends[0][0], entry.jamId);
  }, Store);
}

offline("父批次刚结算仍在等答复，新执行者可立即建立分支，父答复后仍可独立分支", async f => {
  const first = await f.seed();
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  f.state.onReply = jam => jam === first.entry.jamId ? resume.promise : undefined;
  f.state.onSettle = () => started.resolve();
  const pending = f.post(first.history);
  await Promise.race([started.promise, pending]);
  try {
    assert.equal(first.entry.toolRecovery.state, "settling");
    await f.post([...first.history, question], agent("during"));
    assert.equal(first.entry.busy, true);
  } finally { resume.resolve(); }
  const reply = await pending;
  await f.post([...first.history, question], agent("after"));
  await f.post([...first.history, ...reply.output, question], agent("answered"));
  assert.equal(f.creates.length, 4);
  for (const { message } of f.creates.slice(1)) assert.doesNotMatch(message, /private-operation|private-result/);
});

offline("同会话挂起时可回退到已验证祖先、改写助手答复或保留悬空调用，证据不足则拒绝", async f => {
  const original = await f.post(base);
  const prefix = [...base, ...original.output];
  const first = await f.seed(parent, [...prefix, user("pending question")]);
  for (const input of [[...prefix, question], [...base, answer("edited"), question],
    [...first.history.slice(0, -1), question]]) {
    await f.post(input);
    assert.doesNotMatch(f.creates.at(-1).message, /private-operation|private-result/);
    assert.match(f.creates.at(-1).message, /旧工具操作可能已执行/);
    first.unchanged();
  }
  const wrong = structuredClone(first.history);
  wrong.at(-1).call_id = "unrelated";
  await f.post([...wrong, question], agent("other"), 409);
  await f.post([question], parent, 503);
  assert.equal(f.hub.pendingFor(first.entry.jamId).length, 1);
  assert.equal(f.creates.length, 4);
});

offline("只有通知与快照不能创建线程或触发普通续聊，合法纯结果仍结算", async f => {
  await f.post(updates, parent, 400);
  const first = await f.seed();
  await f.post([...first.history, ...updates]);
  assert.equal(f.settled.length, 1);
  assert.doesNotMatch(JSON.stringify(f.settled), /meanwhile|private automatic|background job/);
  await f.post([...first.history, ...updates, answer("verified answer"), ...updates], parent, 400);
  assert.equal(f.sends.length, 0);
  assert.equal(f.creates.length, 1);
});

offline("第二批挂起时撤回到上一批结果后改问，仅锁定文字分支，父桥仍可结算", async f => {
  const first = await f.seed();
  const answer = await f.post(first.history);
  const second = await f.seed(parent, [...first.history, ...answer.output, user("pending operation")]);
  assert.equal(second.entry.lastBatchRoot, undefined);
  await f.post([...first.history, question]);
  assert.equal(f.creates.length, 2);
  assert.doesNotMatch(f.creates[1].message, /private-|pending operation/);
  assert.match(f.creates[1].message, /branch question/);
  second.unchanged();
  await f.post(second.history);
  assert.equal(f.settled.length, 2);
});

offline("已取消批次不接受迟到超时写入，纯通知与快照只作本地确认", async f => {
  const first = await f.seed();
  const { entry, ids } = first;
  f.hub.fail(entry.jamId, ids[0], "cancelled", { reason: "upstream_cancel" });
  const point = entry.toolRecovery;
  assert.equal(point.state, "cancelled");
  f.registry.markToolTimeout(entry, point);
  assert.equal(entry.toolRecovery, point);
  assert.equal(f.load().getResponse(first.body.id).toolRecovery.state, "cancelled");
  await f.post([...first.history, ...updates]);
  assert.equal(f.creates.length, 1);
  assert.equal(f.sends.length, 0);
  assert.equal(f.hub.invocations.terminalOf(entry.jamId, ids[0]).settlementReason, "upstream_cancel");
});

offline("同执行者 R + Q 缺失交付目录时保留原桥，恢复原目录后可正常结算", async f => {
  const headers = { ...parent, "x-magpie-work-dir": process.cwd() };
  const first = await f.seed(headers);
  const input = [...first.history, question];
  await f.post(input, parent, 409);
  assert.equal(f.settled.length, 0);
  assert.ok(f.hub.hasPending(first.entry.jamId));
  await f.post(input, headers);
  assert.equal(f.settled.length, 1);
  assert.equal(f.creates.length, 1);
  assert.deepEqual(f.events, [["rq_ambiguity", { decision: "unverified", count: 1 }]]);
});

offline("无声明 R + Q 可配置为拒收，残缺批次、篡改参数和旧引用均不结算", async f => {
  const first = await f.seed({}, base, 2);
  f.chat.options.rqAmbiguity = "reject";
  await f.post([...first.history, question], {}, 409);
  assert.deepEqual(f.events, [["rq_ambiguity", { decision: "policy", count: 2 }]]);
  f.chat.options.rqAmbiguity = "isolate";
  const wrong = structuredClone(first.history);
  wrong[2].arguments = "{}";
  await f.post([...wrong, question], {}, 409);
  await f.post([...first.history.slice(0, -1), question], {}, 409);
  await f.post([...first.results, question], {}, 409, { previous_response_id: first.body.id });
  assert.equal(f.hub.pendingFor(first.entry.jamId).length, 2);
  assert.equal(f.settled.length, 0);
  assert.equal(f.creates.length, 1);
});

offline("并行子代理携带自定义中断结果可按声明分开，原会话真实错误仍只结算一次", async f => {
  const first = await f.seed();
  first.history.at(-1).output = "client interrupted while waiting";
  await Promise.all(["left", "right"].map(id => f.post([...first.history, question], agent(id))));
  assert.equal(new Set(f.creates.map(c => c.jamId)).size, 3);
  first.unchanged();
  first.history.at(-1).output = "Error: ordinary failure";
  await f.post([...first.history, question]);
  assert.match(JSON.stringify(f.settled), /ordinary failure/);
});

offline("历史远程文件失效不阻塞分支，同名但内容不同的首问按原下标上传并分别选支", async f => {
  const first = await f.seed(parent, [file("goal", "https://example.invalid/notes.txt")]);
  for (const data of ["one", "two"]) {
    const input = [...first.history, notice, file("new", data)];
    await f.post(input, agent("child"));
    assert.deepEqual(f.uploads.at(-1), [[input.length - 1, data]]);
    assert.equal((f.creates.at(-1).message.match(/notes\.txt/g) ?? []).length, 1);
    first.unchanged();
  }
  assert.equal(f.state.downloads, 1);
  assert.equal(f.creates.length, 3);
});

offline("原有用户文件被同名替换时不沿用旧内容，原始输入可继续", async f => {
  const first = await f.post([file("goal", "old")]);
  await f.post([file("goal", "replaced"), ...first.output, question], parent, 409);
  await f.post([...first.history, question]);
  assert.equal(f.uploads.length, 1);
  assert.equal(f.sends.length, 1);
});

offline("DSH 占位分支结束仍走设备拒绝，声明工具前禁止迟到的本机执行", async f => {
  const first = await f.seed();
  first.history.at(-1).output = "The history inherited by this branch has no record of this tool call starting.";
  const child = await f.post([...first.history, question]);
  const { jamId } = f.registry.getResponse(child.body.id);
  assert.ok(!f.hub.contextOf(jamId));
  assert.ok(f.registry.isRecoveryJam(jamId));
  assert.ok(recoveryDecision({ toolBridge: f.hub, nativeToolGuard: f.nativeToolGuard }, jamId, "execute"));
  first.unchanged();
});
