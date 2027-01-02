import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { SqliteConversationStore } from "../src/capy/adapters/capy/sqlite-conversation-store.mjs";
import { conversationOf, createGatewayFetch, resolveConversationIdentity } from "../src/capy/adapters/host/http-gateway.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry, conversationKeyOf, hashMessages, replyDigest } from "../src/capy/application/conversation.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { latestToolReturn } from "../src/capy/application/tool-recovery.mjs";
import { parseResponsesRequest } from "../src/capy/protocol/responses.mjs";

const route = "https://example.invalid/v1/responses";
const parent = { "x-magpie-session": "shared" };
const agent = id => ({ ...parent, "x-claude-code-agent-id": id });
const user = content => ({ role: "user", content });
const initial = [user("initial-goal")];
const tools = [{ type: "function", name: "pwsh", parameters: { type: "object",
  properties: { command: { type: "string" } }, required: ["command"] } }];
const calls = body => body.output.filter(item => item.type === "function_call");
const results = body => calls(body).map(item => ({
  type: "function_call_output", call_id: item.call_id, output: "private-return",
}));
const ref = body => ({ previous_response_id: body.id });

function offline(name, check, Store = FileConversationStore) {
  test(name, { timeout: 12000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "capy-lineage-"));
    const before = process.env.MAGPIE_CAPY_STATE_DIR;
    process.env.MAGPIE_CAPY_STATE_DIR = dir;
    const hosts = [];
    let serial = 0;
    const next = () => "demo-" + ++serial;
    const ids = { ulid: next, uuid: next };
    const trace = { created: [], sent: [], settled: [], probes: [] };
    function host() {
      const hub = new ToolBridgeHub({ batchMs: 2, waitMs: 600_000 });
      const store = new Store({ dir });
      const registry = new ConversationRegistry({ store });
      const waits = new Set();
      const state = { count: 0 };
      function hold(jamId) {
        if (!state.count) return;
        waits.add(jamId);
        for (let i = 0; i < state.count; i++) {
          const held = hub.hold(jamId, {
            handler: "bash", invocationId: next(), params: { command: "echo private-command" },
            respond(value) { trace.settled.push([jamId, value.result]); },
          });
          assert.ok(held.held);
        }
        state.count = 0;
      }
      const app = {
        async createJam(_auth, _org, input) {
          trace.created.push(input);
          hold(input.jamId);
          return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
        },
        async sendMessage(_auth, _org, jam, input) { trace.sent.push(input); hold(jam); },
        async getJam(_auth, _org, jam) { trace.probes.push(jam); return { id: jam, status: "idle" }; },
        async interruptJam() {},
        async getContextUsage() {},
      };
      const chat = new ChatUseCase({
        conversations: registry, toolBridge: hub, nativeBridgePrimary: true, toolsEnabled: true, ids, app, clock: Date,
        device: { async ensure() { return { id: "device" }; } },
        realtime: { async *stream({ jamId, signal, onSubscribed }) {
          onSubscribed?.();
          if (waits.delete(jamId)) {
            if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
            return;
          }
          if (state.disconnect) return;
          yield { type: "delta", text: "reply" };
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
        conversations: registry, chat, app, ids, clock: Date, toolsEnabled: true, logger: { event() {} },
        attachmentFetch: assert.fail, fetchImpl: assert.fail,
      });
      const send = (input, extra, headers) => fetch(route, {
        method: "POST", headers, body: JSON.stringify({ model: "m", tools, input, ...extra }),
      });
      const post = async (input, extra = {}, headers = {}, status = 200) => {
        const reply = await send(input, extra, headers);
        const body = await reply.json();
        assert.equal(reply.status, status, body.error?.message);
        if (status === 409) {
          assert.equal(reply.headers.get("x-should-retry"), "false");
          assert.equal(body.error.status, 409);
          assert.equal(body.error.retryable, false);
          assert.match(body.error.message, /工具可能已执行.*检查文件或进程状态.*避免重复操作/u);
        }
        return body;
      };
      const stream = async (input, extra = {}, headers = {}) => {
        const reply = await send(input, { ...extra, stream: true }, headers);
        assert.equal(reply.status, 200);
        assert.equal(reply.headers.get("x-should-retry"), "false");
        return (await reply.text()).split(/\r?\n/).filter(line => line.startsWith("data: {"))
          .map(line => JSON.parse(line.slice(6)));
      };
      const instance = { registry, hub, store, post, stream, hold, state, chat, entry: body => registry.getResponse(body.id) };
      hosts.push(instance);
      return instance;
    }
    try {
      await check(host(), trace, host);
    } finally {
      for (const { hub, store } of hosts) {
        for (const id of hub.contexts.keys()) { hub.closeSession(id); hub.unregister(id); }
        store.close?.();
      }
      if (before === undefined) delete process.env.MAGPIE_CAPY_STATE_DIR;
      else process.env.MAGPIE_CAPY_STATE_DIR = before;
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}

test("结构化声明保留来源、别名和层次，单头键兼容，相互冲突时分别选路", () => {
  const key = headers => conversationKeyOf({ conversation: conversationOf(route, { headers }, route) });
  assert.equal(key(parent), key({ "x-magpie-session-id": "shared" }));
  assert.equal(key(parent), key({ ...parent, "x-claude-code-session-id": "shared" }));
  for (const name of ["x-claude-code-agent-id", "x-claude-code-session-id", "x-claude-code-parent-agent-id",
    "x-opencode-parent-session-id", "x-opencode-session-id", "x-magpie-session-id", "x-session-id"]) {
    const withId = id => ({ ...parent, "x-magpie-subagent": "same", [name]: id });
    assert.notEqual(key(withId("one")), key(withId("two")), name);
  }
  const { sources } = resolveConversationIdentity(route, { headers: { ...agent("child"), "x-session-id": "proxy" } });
  assert.deepEqual(sources.map(s => s.trust), ["host", "native", "fallback"]);
  assert.notEqual(key(parent), key({ ...parent, "x-opencode-parent-session-id": "shared" }));
  assert.notEqual(key({ "x-claude-code-agent-id": "one" }), key({ "x-claude-code-agent-id": "two" }));
});

offline("共享 Magpie 会话的两个原生执行者不能互相结算或借用父引用", async (f, trace) => {
  const headers = [parent, agent("left"), agent("right")];
  const branches = [];
  for (const h of headers) {
    f.state.count = 1;
    branches.push(await f.post(initial, {}, h));
  }
  assert.equal(new Set(branches.map(body => f.entry(body).key)).size, 3);
  for (let i = 0; i < branches.length; i++) {
    const other = headers[(i + 1) % headers.length];
    const body = branches[i];
    await f.post(results(body), ref(body), other, 409);
    await f.post([...initial, ...body.output, ...results(body)], {}, other, 409);
    assert.equal(f.hub.pendingFor(f.entry(body).jamId).length, 1);
  }
  assert.equal(trace.settled.length, 0);
  for (const i of [2, 0, 1]) await f.post(results(branches[i]), ref(branches[i]), headers[i]);
  assert.deepEqual(trace.settled.map(([jam]) => jam), [2, 0, 1].map(i => f.entry(branches[i]).jamId));
});

offline("普通增量续聊推进版本，R1 不再授权其他问题、完整重放或 R2 的工具", async (f, trace) => {
  const first = await f.post(initial, {}, parent);
  const record = f.registry.responses.get(first.id);
  const original = structuredClone(record.node);
  assert.ok(Object.isFrozen(record.node));
  f.state.count = 1;
  const second = await f.post("second question", ref(first), parent);
  const entry = f.entry(second);
  assert.equal(entry.revision, original.revision + 1);
  assert.notEqual(entry.nodeId, original.nodeId);
  assert.deepEqual(record.node, original);
  const pending = f.hub.findByCallId(calls(second)[0].call_id);
  assert.equal(pending.delivery.ownerResponseId, second.id);
  assert.equal(pending.delivery.ownerRevision, entry.revision);
  assert.equal(pending.delivery.batchId, entry.toolRecovery.batchId);
  assert.equal(pending.delivery.bridgeEpoch, f.hub.contextOf(entry.jamId).bridgeEpoch);
  for (const [input, status] of [
    ["other question", 400], [[...initial, ...first.output, user("other")], 400], [results(second), 409],
  ]) {
    const rejected = await f.post(input, ref(first), parent, status);
    assert.match(rejected.error.message, /完整对话历史/);
  }
  await f.post(results(second), ref(second), agent("other"), 409);
  assert.equal(trace.sent.length, 1);
  assert.equal(trace.settled.length, 0);
  await f.post(results(second), ref(second), parent);
  assert.equal(trace.settled.length, 1);
  assert.equal(entry.revision, 3);
});

offline("同一引用并发排队，等待者在持锁后拒绝已变化的节点", async (f, trace) => {
  const first = await f.post(initial);
  const lock = await f.registry.acquire(f.entry(first).key);
  const waiting = Promise.withResolvers();
  const acquire = f.registry.acquire.bind(f.registry);
  f.registry.acquire = (...args) => { waiting.resolve(); return acquire(...args); };
  const attempt = f.post("queued", ref(first), {}, 400);
  await waiting.promise;
  assert.ok(f.registry.bindIfCurrent(lock.entry.key, lock.entry, { replyHash: "changed" }));
  lock.release();
  assert.match((await attempt).error.message, /完整对话历史/);
  assert.equal(trace.sent.length, 0);
});

offline("相同会话正文和宿主头仍按原生执行者隔离，旧流式回填只产生失败终态", async (f, trace) => {
  const scope = { conversation: "same-body" };
  const left = agent("left"), right = agent("right");
  const first = await f.post(initial, scope, left);
  f.state.count = 2;
  const second = await f.post("next", ref(first), left);
  await f.post(results(second), scope, right, 409);
  await f.post(results(second), { ...ref(second), conversation: "other" }, left, 409);
  const denied = await f.post(results(second), ref(first), left, 409);
  const stale = await f.stream(results(second), ref(first), left);
  assert.deepEqual(stale.filter(e => ["error", "response.failed", "response.completed"].includes(e.type))
    .map(e => e.type), ["error", "response.failed"]);
  for (const error of [stale.find(e => e.type === "error"), stale.at(-1).response.error]) {
    assert.equal(error.status, denied.error.status);
    assert.equal(error.retryable, false);
    assert.equal(error.code, denied.error.code);
    assert.match(error.message, /previous_response_id.*完整对话历史.*工具可能已执行.*检查文件或进程状态.*避免重复操作/u);
  }
  assert.equal(trace.settled.length, 0);
  assert.equal(stale.find(e => e.type === "error").message, stale.at(-1).response.error.message);
  const frames = await f.stream([...second.output, ...results(second)], ref(second), left);
  assert.equal(frames.at(-1).type, "response.completed");
  assert.equal(trace.settled.length, 2);
  const next = await f.post("ordinary followup", ref(frames.at(-1).response), left);
  assert.equal(f.entry(next).revision, 4);
  assert.equal(trace.sent.length, 2);
});

offline("Responses 流式工具交付的 output 整批回放后仅结算一次", async (f, trace) => {
  f.state.count = 2;
  const events = await f.stream(initial, {}, parent);
  assert.equal(events.at(-1).type, "response.completed");
  const first = events.at(-1).response;
  assert.equal(calls(first).length, 2);
  const input = [...initial, ...first.output, ...results(first)];
  const next = await f.post(input, {}, parent);
  assert.equal(f.entry(next).sentCount, input.length);
  await f.post(input, ref(first), parent, 409);
  assert.equal(trace.settled.length, 2);
  assert.equal(trace.sent.length, 0);
});

offline("声明范围换代恢复按完整 output 的正文起点核对，旧参数和结果不进入新线程", async (f, trace, host) => {
  f.state.count = 2;
  const first = await f.post(initial, {}, parent);
  f.registry.markHeldToolsDisposed();
  const fresh = host();
  const input = [...initial, ...first.output, ...results(first), user("check progress")];
  const changed = structuredClone(input);
  changed[1].content[0].text = "unrelated";
  await fresh.post(changed, {}, parent, 409);
  const next = await fresh.post(input, {}, parent);
  assert.equal(fresh.entry(next).sentCount, input.length);
  assert.equal(trace.created.length, 2);
  assert.match(trace.created[1].message, /check progress/);
  assert.doesNotMatch(trace.created[1].message, /private-command|private-return/);
  assert.equal(trace.settled.length, 0);
});

for (const mode of ["previous_response_id", "conversation", "derived"]) {
  offline("Responses 非流式完整 output 原样回放，保留并行调用和原始下标 " + mode, async (f, trace) => {
    f.state.count = 2;
    const extra = mode === "conversation" ? { conversation: "demo" } : {};
    const first = await f.post(initial, extra);
    assert.deepEqual(first.output.map(item => item.type), ["message", "function_call", "function_call"]);
    assert.equal(first.output[0].content[0].text, "");
    const input = [...initial, ...first.output, ...results(first)];
    const options = mode === "previous_response_id" ? ref(first) : extra;
    const altered = structuredClone(input);
    altered[1].content[0].text = "another turn";
    await f.post(altered, options, {}, 409);
    assert.equal(trace.settled.length, 0);
    const second = await f.post(input, options);
    assert.equal(trace.settled.length, 2);
    assert.equal(trace.created.length, 1);
    assert.equal(trace.sent.length, 0);
    if (mode === "derived") {
      assert.equal(f.entry(second).sentCount, input.length);
      assert.equal(f.entry(second).prefixHash, hashMessages(parseResponsesRequest({ model: "m", input }).messages));
    }
  });
}

test("有正文的助手回合只合并摘要一致的连续调用，原始消息数组不变", () => {
  const toolCalls = ["a", "b"].map(id => ({ id, name: "demo", arguments: "{}" }));
  const entry = { replyHash: replyDigest({ role: "assistant", content: "checking", toolCalls }) };
  const messages = [{ role: "assistant", content: "checking" },
    ...toolCalls.map(call => ({ role: "assistant", toolCalls: [call] })), { role: "tool", toolCallId: "a" }];
  const before = structuredClone(messages);
  assert.equal(latestToolReturn(messages, entry).start, 0);
  assert.deepEqual(messages, before);
  messages[1].toolCalls[0].arguments = "changed";
  assert.equal(latestToolReturn(messages, entry).start, 1);
  assert.equal(latestToolReturn(messages.slice(1), entry).start, 0);
});

for (const [name, Store] of [["file", FileConversationStore], ["sqlite", SqliteConversationStore]]) {
  offline(name + " 设备准备期间另一实例推进了引用，旧实例不能发送问题或接管挂起工具", async (f, trace, host) => {
    const first = await f.post(initial, {}, parent);
    const fresh = host();
    let second;
    f.chat.options.device.ensure = async () => {
      fresh.state.count = 1;
      second = await fresh.post("current question", ref(first), parent);
      return { id: "device" };
    };
    await f.post("obsolete question", ref(first), parent, 400);
    assert.equal(trace.sent.length, 1);
    assert.match(trace.sent[0].text, /current question/);
    const overlap = host();
    await overlap.post("unconfirmed", ref(second), parent, 409);
    assert.equal(trace.probes.length, 0);
    assert.equal(trace.sent.length, 1);
    assert.equal(trace.settled.length, 0);
    await fresh.post(results(second), ref(second), parent);
    assert.equal(trace.settled.length, 1);
  }, Store);

  offline(name + " 声明范围交付后纯增量结算断流，重载仍能一次性恢复追问", async (f, trace, host) => {
    f.state.count = 2;
    const first = await f.post(initial, {}, parent);
    f.state.disconnect = true;
    await f.post(results(first), ref(first), parent, 503);
    const fresh = host();
    const point = fresh.entry(first).toolRecovery;
    assert.equal(point.scope, "declared");
    assert.equal(point.interrupted.count, 2);
    const follow = [...results(first), user("verify status")];
    const altered = structuredClone(follow);
    altered[0].output = "changed";
    await fresh.post(altered, ref(first), parent, 409);
    const next = await fresh.post(follow, ref(first), parent);
    assert.equal(fresh.entry(next).revision, 2);
    await fresh.post(follow, ref(first), parent, 409);
    assert.equal(trace.settled.length, 2);
    assert.equal(trace.sent.length, 1);
    assert.doesNotMatch(trace.sent[0].text, /private-return/);
  }, Store);

  offline(name + " v1 重载后祖先引用失效，缺少版本的旧引用不获得新批次权限", async (f, trace, host) => {
    const first = await f.post(initial, {}, parent);
    const second = await f.post("next", ref(first), parent);
    const fresh = host();
    await fresh.post("stale", ref(first), parent, 400);
    const third = await fresh.post("current", ref(second), parent);
    assert.equal(fresh.entry(third).revision, 3);
    const owner = fresh.entry(third).accountKey;
    const base = fresh.store.readAccount(owner);
    assert.equal(base.version, 1);
    const legacy = structuredClone(base);
    for (const entry of legacy.entries) {
      delete entry.revision;
      delete entry.nodeId;
      delete entry.ownerHash;
    }
    for (const row of legacy.responses) delete row.node;
    fresh.store.commit(owner, base, legacy, undefined, 256);
    const old = host();
    assert.equal(old.entry(first).jamId, fresh.entry(third).jamId);
    for (const response of [first, second, third]) await old.post("stale", ref(response), parent, 400);
    old.state.count = 1;
    const current = await old.post([...initial, ...first.output, user("new question")], {}, parent);
    assert.equal(old.entry(current).jamId, old.entry(first).jamId);
    for (const response of [first, second, third]) await old.post(results(current), ref(response), parent, 409);
    assert.equal(trace.settled.length, 0);
    await old.post(results(current), ref(current), parent);
    assert.equal(trace.settled.length, 1);
  }, Store);

  for (const scope of ["derived", "incremental"]) {
    offline(name + " " + scope + " 交付核对点重载后只在隔离线程处理新问题", async (f, trace, host) => {
      const delta = scope === "incremental";
      const options = delta ? { conversation: "batch" } : {};
      f.state.count = 2;
      const first = await f.post(initial, options);
      const entry = f.entry(first);
      const history = [...initial, ...first.output, ...results(first)];
      const question = user("new followup");
      const next = delta ? ref(first) : {};
      const overlap = host();
      await overlap.post([...history, question], next, {}, 409);
      assert.equal(trace.probes.length, 0);
      f.registry.markHeldToolsDisposed();
      const fresh = host();
      const point = fresh.entry(first).toolRecovery;
      assert.deepEqual(point, entry.toolRecovery);
      assert.equal(point.scope, scope);
      assert.equal(point.state, "offered");
      assert.equal(point.ownerRevision, entry.revision);
      assert.equal(point.generation, entry.generation);
      assert.equal(point.count, 2);
      assert.doesNotMatch(JSON.stringify(fresh.store.loadAll()), /private-command|private-return|initial-goal|call_/);
      await fresh.post(history, next, {}, 409);
      await fresh.post([...history.slice(0, -1), question], next, {}, 409);
      if (delta) await fresh.post([...results(first), question], next, {}, 409);
      assert.equal(trace.created.length, 1);
      const recovered = await fresh.post([...history, question], next);
      assert.equal(trace.settled.length, 0);
      assert.equal(trace.created.length, 2);
      assert.equal(trace.sent.length, 0);
      assert.match(trace.created[1].message, /new followup/);
      assert.doesNotMatch(trace.created[1].message, /private-return|private-command/);
      assert.notEqual(fresh.entry(recovered).jamId, entry.jamId);
      assert.equal(f.hub.pendingFor(entry.jamId).length, 2);
      assert.doesNotMatch(JSON.stringify(fresh.store.loadAll()), /private-command|private-return|new followup|call_/);
    }, Store);
  }
}

for (const scope of ["derived", "incremental"]) {
  offline(scope + " 上游取消保留调用终态，迟到结果只在原桥确认", async (f, trace) => {
    const options = scope === "incremental" ? { conversation: "cancel" } : {};
    f.state.count = 1;
    const first = await f.post(initial, options);
    const entry = f.entry(first);
    const id = calls(first)[0].call_id;
    f.hub.fail(entry.jamId, id, "cancelled", { reason: "upstream_cancel" });
    assert.equal(entry.toolRecovery.state, "cancelled");
    const output = await f.post([...initial, ...first.output, ...results(first)], options);
    assert.match(output.output[0].content[0].text, /已核对迟到回填/);
    assert.equal(f.hub.invocations.terminalOf(entry.jamId, id).settlementReason, "upstream_cancel");
    assert.equal(trace.settled.length, 1);
    assert.equal(trace.created.length, 1);
    assert.equal(trace.sent.length, 0);
  });

  offline(scope + " 整批结算后断流，重载后核对摘要只发送追问", async (f, trace, host) => {
    const delta = scope === "incremental";
    f.state.count = 1;
    const first = await f.post(initial, delta ? { conversation: "interrupted" } : {});
    const options = delta ? ref(first) : {};
    const input = delta ? results(first) : [...initial, ...first.output, ...results(first)];
    f.state.disconnect = true;
    const reply = await f.post(input, options, {}, 503);
    assert.ok(reply.error);
    const fresh = host();
    assert.equal(fresh.entry(first).toolRecovery.state, "interrupted");
    assert.equal(trace.settled.length, 1);
    await fresh.post(input, options, {}, 409);
    const recovered = await fresh.post([...input, user("continue safely")], options);
    assert.equal(fresh.entry(recovered).revision, 2);
    assert.equal(trace.sent.length, 1);
    assert.match(trace.sent[0].text, /continue safely/);
    assert.doesNotMatch(trace.sent[0].text, /private-return|private-command/);
    assert.equal(trace.settled.length, 1);
  });
}

offline("增量部分回填只清理同批漏项，断流后不能由残缺批次恢复", async (f, trace, host) => {
  f.state.count = 2;
  const first = await f.post(initial, { conversation: "partial" });
  f.state.disconnect = true;
  await f.post(results(first).slice(0, 1), ref(first), {}, 503);
  assert.equal(trace.settled.length, 2);
  assert.match(trace.settled[1][1].message, /缺少.*工具可能已执行/);
  const fresh = host();
  assert.equal(fresh.entry(first).toolRecovery.state, "partial");
  await fresh.post([...results(first), user("continue")], ref(first), {}, 409);
  assert.equal(trace.sent.length, 0);
});

offline("连续工具轮保留迟到的下一批，纯结果前缀可核对新一批取消终态", async (f, trace) => {
  f.state.count = 1;
  const first = await f.post(initial, {}, parent);
  const entry = f.entry(first);
  const previous = entry.toolRecovery.batchId;
  f.state.count = 1;
  f.hold(entry.jamId);
  const second = await f.post(results(first), ref(first), parent);
  assert.equal(trace.settled.length, 1);
  assert.notEqual(entry.toolRecovery.batchId, previous);
  assert.equal(entry.toolRecovery.scope, "incremental");
  const id = calls(second)[0].call_id;
  assert.equal(f.hub.findByCallId(id).delivery.ownerResponseId, second.id);
  await f.post(results(second), ref(first), parent, 409);
  f.hub.fail(entry.jamId, id, "cancelled", { reason: "upstream_cancel" });
  const input = [...results(first), ...second.output, ...results(second)];
  await f.post(input.slice(1), ref(second), parent, 409);
  const ack = await f.post(input, ref(second), parent);
  assert.match(ack.output[0].content[0].text, /已核对迟到回填/);
  assert.equal(f.hub.invocations.terminalOf(entry.jamId, id).settlementReason, "upstream_cancel");
  assert.equal(trace.settled.length, 2);
  assert.equal(trace.sent.length, 0);
});

for (const scope of ["derived", "incremental"]) {
  offline(scope + " 原桥整批超时后重载，缺少前缀或篡改回声均不能恢复", async (f, trace, host) => {
    const delta = scope === "incremental";
    f.state.count = 1;
    const first = await f.post(initial, delta ? { conversation: "timeout" } : {});
    const entry = f.entry(first);
    f.hub.handleTimeout(entry.jamId);
    await new Promise(resolve => setImmediate(resolve));
    const fresh = host();
    assert.equal(fresh.entry(first).toolRecovery.state, "timed_out");
    const tail = [...results(first), user("check progress")];
    const options = delta ? ref(first) : {};
    if (delta) await fresh.post(tail, options, {}, 409);
    const changed = structuredClone(first.output);
    changed[1].arguments = "{}";
    await fresh.post([...initial, ...changed, ...tail], options, {}, 409);
    assert.equal(trace.probes.length, 0);
    await fresh.post([...initial, ...first.output, ...tail], options);
    assert.equal(trace.created.length, 2);
    assert.equal(trace.sent.length, 0);
    assert.equal(trace.settled.length, 1);
  });
}

offline("派生会话轮换后首批工具仍记录历史边界，换代后只恢复问题", async (f, trace, host) => {
  const first = await f.post(initial);
  const original = f.entry(first);
  f.chat.options.contextRotateTokens = 100;
  f.chat.options.app.getContextUsage = async () => ({ usedTokens: 101 });
  f.state.count = 1;
  const next = [...initial, ...first.output, user("next question")];
  const second = await f.post(next);
  const entry = f.entry(second);
  assert.notEqual(entry.jamId, original.jamId);
  assert.equal(entry.toolRecovery.scope, "derived");
  assert.equal(entry.sentHistory.count, next.length);
  assert.equal(entry.revision, original.revision + 1);
  f.registry.markHeldToolsDisposed();
  const fresh = host();
  await fresh.post([...next, ...second.output, ...results(second), user("verify status")]);
  assert.equal(trace.created.length, 3);
  assert.match(trace.created.at(-1).message, /verify status/);
  assert.doesNotMatch(trace.created.at(-1).message, /private-return|private-command/);
  assert.equal(trace.settled.length, 0);
});

for (const field of ["bridgeEpoch", "generation", "rootHash"]) {
  offline("首项同步结算后归属变化，第二项不得写回或作为漏项清理 " + field, async (f, trace) => {
    f.state.count = 2;
    const first = await f.post(initial, {}, parent);
    const entry = f.entry(first);
    const context = f.hub.contextOf(entry.jamId);
    const settle = f.hub.settle.bind(f.hub);
    f.hub.settle = (...args) => {
      const ok = settle(...args);
      if (field === "bridgeEpoch") context.bridgeEpoch = "changed";
      if (field === "generation") entry.generation++;
      if (field === "rootHash") entry.toolRecovery.rootHash = "changed";
      return ok;
    };
    await f.post(results(first), ref(first), parent, 409);
    assert.equal(trace.settled.length, 1);
    assert.equal(f.hub.pendingFor(entry.jamId).length, 1);
    assert.equal(entry.toolRecovery.state, "settling");
  });
}

offline("不保存响应编号的成功续聊仍使旧编号失效", async (f, trace) => {
  const first = await f.post(initial, {}, parent);
  const second = await f.post("no store", { ...ref(first), store: false }, parent);
  assert.equal(f.entry(second), undefined);
  assert.equal(f.entry(first).revision, 2);
  await f.post("stale", ref(first), parent, 400);
  assert.equal(trace.sent.length, 1);
});

offline("桥代次、目录或交付编号变化时，在登记和结算前拒绝", async (f, trace) => {
  f.state.count = 1;
  const first = await f.post(initial, {}, parent);
  const entry = f.entry(first);
  const context = f.hub.contextOf(entry.jamId);
  const pending = f.hub.findByCallId(calls(first)[0].call_id);
  for (const [obj, field] of [[context, "bridgeEpoch"], [context, "clientRoot"], [pending, "deliveryId"],
    [pending, "bridgeEpoch"], [context, "ownerHash"], [pending, "delivery"]]) {
    const prior = obj[field];
    obj[field] = "changed";
    await f.post(results(first), ref(first), parent, 409);
    obj[field] = prior;
    assert.equal(trace.settled.length, 0);
  }
  await f.post(results(first), ref(first), parent);
  assert.equal(trace.settled.length, 1);
});
