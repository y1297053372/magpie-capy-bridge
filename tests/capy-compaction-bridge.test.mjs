import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { CapyAuthPlugin, _internal } from "../index.mjs";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { RealtimeClient } from "../src/capy/adapters/capy/realtime-client.mjs";
import { ConsoleLogger } from "../src/capy/adapters/platform/console-logger.mjs";
import { CatalogUseCase } from "../src/capy/application/catalog.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { CompactionBridge, startCompactionBridgeServer } from "../src/capy/application/compaction-bridge.mjs";
import {
  ConversationRegistry, hashMessages, messageDigestsOf, replyDigest, sentHistoryOf,
} from "../src/capy/application/conversation.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";
import { parseResponsesRequest } from "../src/capy/protocol/responses.mjs";

const user = content => ({ role: "user", content });
const assistant = content => ({ role: "assistant", content });
const model = "test-model";
const sessionId = "compaction-session";
const conversation = { sessionId, declared: true };
const session = { uid: "tester", orgId: "offline", clerk: { sessionId: "offline" } };
const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
const marker = "HISTORY_ONLY_";
const original = [
  { role: "system", content: "instructions" }, user(marker.repeat(200)), assistant("earlier"),
  user("middle"), assistant("prior"), user("last"),
];
const answer = "last reply";
const checkpoint = [user("checkpoint"), assistant("retained")];
const short = [...checkpoint, user("fresh question")];
const summary = [user("summarize this synthetic history")];
const evidence = messages => ({ sessionId, modelId: model, messages, digests: messageDigestsOf(messages) });
const opening = (messages = summary) => ({
  sessionId, compactionId: "operation", mainModel: model, messageCount: messages.length, messagesHash: hashMessages(messages),
});
const commit = (messages = original, prefix = checkpoint) => ({
  sessionId, compactionId: "operation", trigger: "manual", mainModel: model,
  originalCount: messages.length, originalPrefixHash: hashMessages(messages), originalReplyHash: replyDigest(assistant(answer)),
  checkpointCount: prefix.length, checkpointHash: hashMessages(prefix), shadowedCount: 4, retainedCount: 1,
});
const source = () => ({
  jamId: "old", modelId: model, prefixHash: hashMessages(original), sentCount: original.length,
  replyHash: replyDigest(assistant(answer)), sentHistory: sentHistoryOf(original, messageDigestsOf(original)),
});
const claimInput = (entry = source()) => ({ ...evidence(short), entry, hasPending: () => false, hasReservation: () => false });

function directory(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "compaction-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function memory(t, options) {
  const bridge = new CompactionBridge(options);
  t.after(() => bridge.dispose());
  return bridge;
}

test("摘要仅精确匹配显式会话、模型、条数和消息摘要，撤销、置换与消费不可重放", t => {
  const bridge = memory(t);
  const stale = bridge.openSummary(opening());
  const ticketId = bridge.openSummary({ ...opening(), summaryModel: "summarizer" });
  assert.equal(bridge.closeSummary(stale), false);
  const input = { ...evidence(summary), modelId: "summarizer" };
  for (const patch of [{ sessionId: "" }, { sessionId: "other" }, { modelId: model }, { messages: [] },
    { digests: messageDigestsOf([user("modified")]) }])
    assert.equal(bridge.matchSummary({ ...input, ...patch }), null);
  assert.deepEqual(bridge.matchSummary(input), { ticketId, compactionId: "operation" });
  assert.equal(bridge.matchSummary(input), null);
  assert.equal(bridge.closeSummary(bridge.openSummary(opening())), true);
  assert.equal(bridge.matchSummary(evidence(summary)), null);
});

test("内存上限与期限分别为 16 条 60 秒、32 条 5 分钟，过期认领无法确认", t => {
  let now = 100;
  const bridge = memory(t, { clock: { now: () => now } });
  for (let i = 0; i < 32; i++) {
    const id = i ? "s" + i : sessionId;
    if (i < 16) bridge.openSummary({ ...opening(), sessionId: id });
    bridge.commitCompaction({ ...commit(), sessionId: id });
  }
  assert.throws(() => bridge.openSummary({ ...opening(), sessionId: "overflow" }), RangeError);
  assert.throws(() => bridge.commitCompaction({ ...commit(), sessionId: "overflow" }), RangeError);
  now += 60_000;
  assert.equal(bridge.matchSummary(evidence(summary)), null);
  bridge.openSummary({ ...opening(), sessionId: "overflow" });
  const active = bridge.claimSwitch(claimInput());
  now += 240_000;
  assert.equal(active.confirm(), false);
  assert.equal(bridge.claimSwitch(claimInput()), null);
  assert.ok(bridge.commitCompaction({ ...commit(), sessionId: "overflow" }));
});

test("拒绝无效字段，不能混用原始计数和非系统哈希，非系统前缀仍须匹配答复", t => {
  const bridge = memory(t);
  for (const patch of [{ trigger: "guess" }, { originalReplyHash: "" }, { checkpointCount: -1 },
    { originalCount: 0 }, { shadowedCount: 1.5 }, { retainedCount: null }, { mainModel: " " }])
    assert.throws(() => bridge.commitCompaction({ ...commit(), ...patch }), TypeError);
  for (const trigger of ["manual", "pressure", "context-overflow"])
    assert.ok(bridge.commitCompaction({ ...commit(), trigger }));
  const entry = source();
  bridge.commitCompaction({ ...commit(), originalPrefixHash: entry.sentHistory.hash });
  assert.equal(bridge.claimSwitch(claimInput(entry)), null);
  bridge.commitCompaction({ ...commit(), originalPrefixHash: entry.sentHistory.hash, originalCount: entry.sentHistory.count });
  assert.equal(bridge.claimSwitch(claimInput({ ...entry, replyHash: "" })), null);
  assert.ok(bridge.claimSwitch(claimInput(entry)).confirm());
});

test("同会话提交覆盖、撤销、重入和迟到的确认或释放不影响新票据", t => {
  const bridge = memory(t);
  bridge.commitCompaction(commit());
  const prior = bridge.claimSwitch(claimInput());
  assert.equal(bridge.claimSwitch(claimInput()), null);
  assert.equal(bridge.commitCompaction(commit()), false);
  const other = { ...commit(), compactionId: "next" };
  bridge.commitCompaction(other);
  assert.equal(prior.confirm(), false);
  assert.equal(bridge.abortCompaction(commit()), false);
  const aborted = bridge.claimSwitch(claimInput());
  assert.equal(bridge.abortCompaction(other), true);
  assert.equal(aborted.confirm(), false);
  bridge.commitCompaction(other);
  const released = bridge.claimSwitch(claimInput());
  released.release();
  const active = bridge.claimSwitch(claimInput());
  released.release();
  assert.equal(released.confirm(), false);
  assert.equal(bridge.claimSwitch(claimInput()), null);
  assert.equal(active.confirm(), true);
  active.release();
  assert.equal(active.confirm(), false);
  assert.equal(bridge.commitCompaction(other), false);
  assert.equal(bridge.claimSwitch(claimInput()), null);
});

test("切换逐项核对原分支、模型、检查点和真实问题，任一工具在途均拒绝", t => {
  const bridge = memory(t);
  bridge.commitCompaction(commit());
  const different = hashMessages(summary);
  for (const patch of [{ jamId: "" }, { modelId: "other" }, { dropped: true }, { sentCount: 1 },
    { prefixHash: different }, { replyHash: different }, { heldTool: true }, { toolRecovery: {} }, { recoveryAttempt: true }])
    assert.equal(bridge.claimSwitch(claimInput({ ...source(), ...patch })), null);
  const note = user("<system-reminder>Time sampled while preparing turn 2, step 1");
  for (const patch of [{ sessionId: "" }, { modelId: "other" }, { hasReservation: () => true }, { hasPending: () => true },
    evidence([user("short")]), evidence([user("wrong"), ...short.slice(1)]), evidence([...checkpoint, note]),
    evidence([...checkpoint, assistant("echo")]), evidence(checkpoint)])
    assert.equal(bridge.claimSwitch({ ...claimInput(), ...patch }), null);
  bridge.commitCompaction(commit(original, short));
  assert.ok(bridge.claimSwitch(claimInput()).confirm());
});

for (const [shape, prefix] of [
  ["UU", [user("summary")]],
  ["UAU", checkpoint],
  ["UAUAU", [...checkpoint, user("retained question"), assistant("retained answer")]],
  ["UUAU", [user("summary"), user("retained question"), assistant("retained answer")]],
]) {
  test("压缩票据 " + shape + " 核对原始和非系统前缀，问题可在检查点内或紧随其后", t => {
    const bridge = memory(t);
    const developer = { role: "developer", content: "rules" };
    const question = user("next");
    const update = user("<system-reminder>Time sampled while preparing turn 4, step 1");
    const claim = messages => bridge.claimSwitch({ ...claimInput(), ...evidence(messages) });
    for (const context of [[], [developer]]) {
      for (const included of [false, true]) {
        const signed = [...context, ...prefix, ...included ? [question] : []];
        bridge.commitCompaction(commit(original, signed));
        const input = [...context, ...prefix, question];
        claim(input).release();
        if (!context.length) claim([developer, ...prefix, developer, question]).release();
        assert.equal(claim([...signed, update]), null);
        assert.equal(claim([...signed, assistant("unsigned"), question]), null);
        assert.equal(claim([...signed, { ...user("extra"), toolCallId: "unknown" }, question]), null);
        assert.equal(claim([...context, user("edited"), ...prefix.slice(1), question]), null);
      }
    }
  });
}

test("压缩票据不能覆盖检查点内的孤立回填、重复结果或未完成的调用", t => {
  const bridge = memory(t);
  const call = { ...assistant(""), toolCalls: [{ id: "a" }] };
  const result = { role: "tool", toolCallId: "a", content: "ok" };
  for (const batch of [[result], [call], [call, result, result], [call, { ...result, toolCallId: "b" }], [call, result]]) {
    const prefix = [user("summary"), ...batch, assistant("ack")];
    bridge.commitCompaction(commit(original, prefix));
    const claim = bridge.claimSwitch({ ...claimInput(), ...evidence([...prefix, user("next")]) });
    assert.equal(Boolean(claim), batch[0] === call && batch[1] === result && batch.length === 2);
    claim?.release();
  }
});

const endpoint = (server, route) => "http://127.0.0.1:" + server.port + "/v1/compaction/" + route;
function post(server, route, body, options) {
  return fetch(endpoint(server, route), {
    method: "POST", headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body), ...options,
  });
}

test("环回 HTTP 鉴权、方法、路径、JSON、定长和分块请求体上限，四个端点闭环", async t => {
  const dir = directory(t);
  const bridge = memory(t);
  const server = await startCompactionBridgeServer({ bridge, stateDir: dir, clock: { now: () => 42 } });
  try {
    const record = JSON.parse(readFileSync(server.file, "utf8"));
    assert.deepEqual(Object.keys(record).sort(), ["pid", "port", "startedAt", "token", "version"]);
    assert.ok(record.pid === process.pid && record.version === 1 && record.port === server.port && record.startedAt === 42);
    assert.ok(record.token === server.token && /^[0-9a-f]{64}$/u.test(record.token));
    assert.deepEqual(readdirSync(dir), ["compaction-bridge.json"]);
    if (process.platform !== "win32") {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(server.file).mode & 0o777, 0o600);
    }
    const send = (route, body, options) => post(server, route, body, options);
    for (const headers of [{}, { authorization: "Bearer " + "a".repeat(64) }, { authorization: "Basic invalid" }])
      assert.equal((await send("summary/open", opening(), { headers })).status, 401);
    assert.equal((await fetch(endpoint(server, "commit"))).status, 405);
    assert.equal((await send("unknown", {})).status, 404);
    assert.equal((await send("commit", "{")).status, 400);
    assert.equal((await send("commit", { ...commit(), trigger: "external" })).status, 400);
    const limit = 256 * 1024;
    assert.equal((await send("commit", "a".repeat(limit + 1))).status, 413);
    const body = (async function* () { yield "x".repeat(limit); yield "y"; })();
    assert.equal((await send("commit", null, { body, duplex: "half" })).status, 413);
    const open = await send("summary/open", JSON.stringify(opening()).padEnd(limit));
    const { ticketId } = await open.json();
    assert.ok(ticketId);
    assert.ok((await (await send("summary/close", { ticketId })).json()).closed);
    assert.equal(bridge.matchSummary(evidence(summary)), null);
    assert.ok((await (await send("commit", commit())).json()).committed);
    assert.ok((await (await send("abort", { sessionId, compactionId: "operation" })).json()).aborted);
    assert.equal(bridge.claimSwitch(claimInput()), null);
  } finally {
    await server.close();
    await server.close();
  }
  assert.deepEqual(readdirSync(dir), []);
  await assert.rejects(fetch(endpoint(server, "commit")));
});

test("发现文件原子换主，旧实例不能按相同 pid 或相同 token 误删新文件", async t => {
  const stateDir = directory(t);
  const bridge = memory(t);
  const first = await startCompactionBridgeServer({ bridge, stateDir });
  const second = await startCompactionBridgeServer({ bridge, stateDir });
  try {
    await first.close();
    const record = JSON.parse(readFileSync(first.file, "utf8"));
    assert.ok(record.token === second.token && record.token !== first.token);
    writeFileSync(second.file, JSON.stringify({ ...record, pid: process.pid + 1 }));
  } finally {
    await first.close();
    await second.close();
  }
  assert.ok(existsSync(second.file));
});

async function collect(stream) {
  const events = [];
  for await (const event of stream) {
    if (event.type === "error") throw event.error;
    events.push(event);
  }
  return events;
}

function fixture(t) {
  const registry = new ConversationRegistry();
  const bridge = memory(t);
  const hub = new ToolBridgeHub();
  const trace = { create: [], send: [], read: [], interrupt: [], cleaned: [], rotated: [], failed: [], settled: [] };
  const state = { reply: answer, status: "idle" };
  const app = {
    async sessionJwt() { return "offline"; },
    async getJam(_jwt, _org, id) {
      trace.read.push(id);
      state.onRead?.();
      if (state.readError) throw state.readError;
      return { id, status: state.status, ask: null };
    },
    async createJam(_jwt, _org, input, _signal, _client, options) {
      trace.create.push({ ...input, options });
      if (state.createError) throw state.createError;
      return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
    },
    async interruptJam(_jwt, _org, id) { trace.interrupt.push(id); },
    async sendMessage(_jwt, _org, id, input) { trace.send.push({ id, text: input.text }); },
  };
  const realtime = {
    async *stream({ jamId, signal, onSubscribed }) {
      onSubscribed?.();
      if (state.hold) {
        const call = hub.hold(jamId, {
          invocationId: randomUUID(), handler: "read", params: { path: "sample.txt" },
          respond: () => trace.settled.push(jamId),
        });
        assert.ok(call.held);
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return;
      }
      if (state.reasoning) yield { type: "reasoning", text: "hidden" };
      yield { type: "delta", text: state.reply };
      if (!state.disconnect) yield { type: "done" };
    },
  };
  const chat = new ChatUseCase({
    clock: Date, app, ids: { uuid: randomUUID, ulid: randomUUID },
    device: { async ensure() { return { id: "offline" }; } },
    compactionBridge: bridge, conversations: registry, realtime, toolBridge: hub,
    toolsEnabled: true, tools: new PromptToolBridge(),
    onJamRotated: (from, to) => trace.rotated.push([from, to]),
    onJamRotationFailed: (from, to) => trace.failed.push([from, to]),
    onCompactionSummaryFinished: (id, owner) => {
      assert.equal(owner, session);
      trace.cleaned.push(id);
    },
  });
  t.after(() => {
    for (const { jamId } of trace.create) {
      hub.closeSession(jamId);
      hub.unregister(jamId);
    }
  });
  async function turn(messages, responseId, overrides = {}, extra = {}) {
    const run = { conversation, responseId, ...overrides };
    const events = await collect(chat.stream(session, { model, messages, ...extra }, run));
    return { run, events };
  }
  return { registry, bridge, hub, trace, state, chat, turn };
}

async function preparedTurn(t) {
  const f = fixture(t);
  await f.turn(original, "long");
  f.entry = f.registry.getResponse("long");
  assert.equal(f.entry.prefixHash, commit().originalPrefixHash);
  assert.equal(f.entry.replyHash, commit().originalReplyHash);
  f.bridge.commitCompaction(commit());
  return f;
}

function retained(f) {
  assert.equal(f.registry.getResponse("long"), f.entry);
  assert.equal(f.registry.getResponse("short"), undefined);
  assert.equal(f.registry.get(f.entry.key), f.entry);
  assert.equal(f.entry.dropped, false);
  assert.equal(f.entry.busy, false);
  assert.equal(f.entry.prefixHash, hashMessages(original));
  assert.equal(f.entry.replyHash, replyDigest(assistant(answer)));
  assert.equal(f.trace.interrupt.includes(f.entry.jamId), false);
  assert.equal(f.trace.rotated.length, 0);
}

test("摘要不取锁、不接触工具或引用，主线程已交付的挂起工具保持原样，同文重放不再隔离", async t => {
  const { chat, registry, hub, trace, state, bridge, turn } = fixture(t);
  state.hold = true;
  await turn(original, "main", {}, { tools });
  const entry = registry.getResponse("main");
  const lease = await registry.acquire(entry.key);
  const pending = hub.pendingFor(entry.jamId);
  assert.equal(pending.length, 1);
  const before = structuredClone(entry);
  const context = hub.contextOf(entry.jamId);
  const forbidden = new Proxy({}, { get() { assert.fail("摘要触碰了主线程依赖"); } });
  const saved = { ...chat.options };
  Object.assign(chat.options, { conversations: forbidden, toolBridge: forbidden, nativeToolGuard: forbidden });
  state.hold = false;
  state.reasoning = true;
  state.reply = "isolated result";
  bridge.openSummary(opening());
  try {
    const result = await turn(summary, "isolated", {}, { tools });
    assert.equal(result.run.historyKind, "compaction_summary");
    assert.deepEqual(result.events, [{ type: "delta", text: state.reply }, { type: "done" }]);
    assert.ok(lease.isCurrent());
    assert.deepEqual(entry, before);
    assert.equal(registry.getResponse("main"), entry);
    assert.equal(registry.getResponse("isolated"), undefined);
    assert.equal(hub.contextOf(entry.jamId), context);
    assert.equal(hub.pendingFor(entry.jamId)[0], pending[0]);
    assert.deepEqual(trace.settled, []);
    assert.equal(trace.create.length, 2);
    assert.equal(trace.create[1].message, summary[0].content);
    assert.notEqual(trace.create[1].jamId, entry.jamId);
    assert.deepEqual(trace.cleaned, [trace.create[1].jamId]);
  } finally {
    Object.assign(chat.options, saved);
    lease.release();
  }
  await assert.rejects(turn(summary, "replay"), /工具|历史/u);
  assert.equal(trace.create.length, 2);
  assert.equal(trace.cleaned.length, 1);
});

test("摘要已尝试创建后，创建失败、断流和提前关闭都通知清理，不登记映射", async t => {
  const { chat, bridge, trace, state, turn, registry } = fixture(t);
  state.createError = new Error("offline");
  bridge.openSummary(opening());
  await assert.rejects(turn(summary, "create"), /offline/);
  delete state.createError;
  state.disconnect = true;
  bridge.openSummary(opening());
  await assert.rejects(turn(summary, "break"), /中断/u);
  bridge.openSummary(opening());
  const events = chat.stream(session, { model, messages: summary }, { conversation });
  assert.equal((await events.next()).value.type, "delta");
  await events.return();
  assert.equal(trace.create.length, 3);
  assert.deepEqual(trace.cleaned, trace.create.map(c => c.jamId));
  assert.deepEqual(trace.interrupt, trace.cleaned.slice(1));
  assert.equal(registry.entries.size + registry.responses.size, 0);
});

test("摘要尚未尝试创建时，提示词超限、会话鉴权失败、设备准备失败均不安排清理", async t => {
  const { chat, bridge, trace, turn } = fixture(t);
  const oversized = [user("x".repeat(1_000_001))];
  bridge.openSummary(opening(oversized));
  await assert.rejects(turn(oversized, "large"), /过长/u);
  const auth = t.mock.method(chat, "sessionJwt", async () => { throw new Error("no session"); });
  bridge.openSummary(opening());
  await assert.rejects(turn(summary, "auth"), /no session/);
  auth.mock.restore();
  t.mock.method(chat.options.device, "ensure", async () => { throw new Error("no device"); });
  bridge.openSummary(opening());
  await assert.rejects(turn(summary, "device"), /no device/);
  assert.deepEqual(trace.create, []);
  assert.deepEqual(trace.cleaned, []);
  assert.deepEqual(trace.interrupt, []);
});

test("摘要与普通流共用用量口径，输入和缓存读取取最新值，输出、缓存写入与推理累加", async t => {
  const { chat, bridge, trace, turn } = fixture(t);
  t.mock.method(chat.options.realtime, "stream", async function* () {
    yield { type: "usage", usage: { inputTokens: 20, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 1 } };
    yield { type: "delta", text: "result" };
    yield { type: "usage", usage: { inputTokens: 25, outputTokens: 5, cacheReadTokens: 6, cacheWriteTokens: 1, reasoningTokens: 7 } };
    yield { type: "done" };
  });
  bridge.openSummary(opening());
  const isolated = await turn(summary, "summary");
  assert.equal(isolated.run.historyKind, "compaction_summary");
  assert.deepEqual(isolated.events.map(event => event.type), ["delta", "done"]);
  assert.deepEqual(isolated.run.realUsage, {
    samples: 2, promptTokens: 25, completionTokens: 9, cachedTokens: 6, cacheWriteTokens: 3, reasoningTokens: 8,
  });
  const normal = await turn(original, "normal");
  assert.deepEqual(isolated.run.realUsage, normal.run.realUsage);
  assert.deepEqual(trace.cleaned, [trace.create[0].jamId]);
});

test("核验后只读探测一次，短输入替换原键，旧引用失效，普通追问与新工具仍在短线程", async t => {
  const { registry, trace, state, entry, turn, hub } = await preparedTurn(t);
  state.reply = "short reply";
  const { run } = await turn(short, "short");
  assert.equal(run.historyKind, "compacted");
  const next = registry.getResponse("short");
  assert.ok(next && entry.dropped);
  assert.equal(next.key, entry.key);
  assert.notEqual(next.jamId, entry.jamId);
  assert.equal(next.rotationHistoryComplete, false);
  assert.equal(next.sentCount, short.length);
  assert.equal(next.prefixHash, hashMessages(short));
  assert.equal(registry.getResponse("long"), undefined);
  assert.deepEqual(trace.read, [entry.jamId]);
  assert.equal(trace.create.length, 2);
  const [first, second] = trace.create;
  assert.equal(second.options.retry, false);
  assert.ok(second.message.length < first.message.length && first.message.includes(marker) && !second.message.includes(marker));
  assert.ok(second.message.includes("checkpoint") && second.message.includes("retained"));
  assert.equal(second.message.split("fresh question").length, 2);
  assert.deepEqual(trace.rotated, [[entry.jamId, next.jamId]]);
  assert.equal(trace.send.length, 0);
  const followup = [...short, assistant(state.reply), user("follow up")];
  state.reply = "second answer";
  await turn(followup, "follow");
  state.hold = true;
  const history = [...followup, assistant(state.reply), user("read sample")];
  const { events } = await turn(history, "tool", {}, { tools });
  assert.equal(events.at(-1).type, "tool");
  const calls = events.at(-1).calls;
  assert.equal(calls[0].name, "read");
  assert.equal(hub.pendingFor(next.jamId).length, 1);
  assert.deepEqual(trace.send, [{ id: next.jamId, text: "follow up" }, { id: next.jamId, text: "read sample" }]);
  state.hold = false;
  await turn([...history, { ...assistant(""), toolCalls: calls },
    { role: "tool", toolCallId: calls[0].id, content: "sample result" }], "settled", {}, { tools });
  assert.deepEqual(trace.settled, [next.jamId]);
  assert.equal(trace.create.length, 2);
  assert.equal(trace.send.length, 2);
});

test("UAUAU 显式票据优先于自动识别，关闭自动切换后票据仍可用", async t => {
  for (const mode of ["auto", "off"]) {
    const f = await preparedTurn(t);
    const messages = [user("<summary>new"), assistant("ack"), user("old"), assistant("reply"), user("next")];
    f.chat.options.compactionSwitchMode = mode;
    const events = [];
    f.chat.options.logger = { event: name => events.push(name) };
    f.bridge.commitCompaction(commit(original, messages));
    const { run } = await f.turn(messages, "short");
    assert.equal(run.historyKind, "compacted");
    assert.equal(f.bridge.wasAttempted({ ...evidence(messages), entry: f.entry }), true);
    assert.ok(!events.includes("compaction_auto_switched"));
    assert.equal(f.trace.rotated.length, 1);
    assert.deepEqual(f.trace.send, []);
  }
});

test("候选首轮直接交付有效工具时绑定新线程，旧引用失效，工具留在新桥", async t => {
  const { state, registry, turn, hub, trace } = await preparedTurn(t);
  state.hold = true;
  const { events, run } = await turn(short, "short", {}, { tools });
  const next = registry.getResponse("short");
  assert.equal(run.historyKind, "compacted");
  assert.equal(events.at(-1).type, "tool");
  assert.ok(next.heldTool && next.toolRecovery);
  assert.equal(hub.pendingFor(next.jamId).length, 1);
  assert.equal(registry.getResponse("long"), undefined);
  assert.equal(trace.rotated.length, 1);
});

for (const status of ["running", "waiting", "unknown", "read_error"]) {
  test("只读探测 " + status + " 不抢占，释放后可重新核验再创建", async t => {
    const f = await preparedTurn(t);
    f.state.status = status;
    if (status === "read_error") f.state.readError = new Error("unavailable");
    await assert.rejects(f.turn(short, "short"), { kind: "upstream_unavailable" });
    retained(f);
    assert.equal(f.trace.create.length, 1);
    assert.deepEqual(f.trace.read, [f.entry.jamId]);
    f.state.status = status === "unknown" ? "failed" : "idle";
    delete f.state.readError;
    assert.equal((await f.turn(short, "short")).run.historyKind, "compacted");
    assert.equal(f.trace.create.length, 2);
  });
}

test("探测后新到的预留、磁盘冲突、上传失败与流前关闭都可释放未投递票据", async t => {
  const f = await preparedTurn(t);
  let pending = false;
  f.state.onRead = () => { pending = true; };
  t.mock.method(f.hub.invocations, "hasPendingForJam", () => pending);
  await assert.rejects(f.turn(short, "short"), /工具/u);
  pending = false;
  let current = true;
  f.state.onRead = () => { current = false; };
  t.mock.method(f.registry, "matchesDisk", () => current);
  await assert.rejects(f.turn(short, "short"), /快照/u);
  current = true;
  delete f.state.onRead;
  await assert.rejects(f.turn(short, "short", { uploadFiles: async () => { throw new Error("upload"); } }), /upload/);
  const stream = await f.chat.openAttachmentStream(session, { model, messages: short }, { conversation, uploadFiles: async () => [] });
  await stream.return();
  retained(f);
  assert.equal(f.trace.create.length, 1);
  assert.equal((await f.turn(short, "short")).run.historyKind, "compacted");
});

for (const fault of ["create", "403", "disconnect", "save"]) {
  test("候选 " + fault + " 失败后票据已消费，保留原映射与引用，不再创建", async t => {
    const f = await preparedTurn(t);
    if (fault === "create") f.state.createError = new Error("timeout");
    if (fault === "403") f.state.createError = new CapyError("upstream_error", "denied", { status: 403 });
    if (fault === "disconnect") f.state.disconnect = true;
    if (fault === "save") f.registry.store = { save() { throw new Error("storage"); } };
    await assert.rejects(f.turn(short, "short", { promptVariant: "minimal" }));
    retained(f);
    assert.equal(f.trace.create.length, 2);
    assert.equal(f.trace.failed.length, 1);
    assert.equal(f.bridge.claimSwitch(claimInput(f.entry)), null);
    assert.equal(f.bridge.commitCompaction(commit()), false);
    await assert.rejects(f.turn(short, "short"));
    assert.equal(f.trace.create.length, 2);
    assert.equal(f.trace.send.length, 0);
    retained(f);
  });
}

function pluginState(t, flag) {
  const dir = directory(t);
  const overrides = {
    MAGPIE_CAPY_STATE_DIR: dir,
    MAGPIE_CAPY_COMPACTION_BRIDGE: flag,
    MAGPIE_CAPY_THREAD_REUSE: "1", MAGPIE_CAPY_REALTIME: "1", MAGPIE_CAPY_NATIVE_TOOL_BRIDGE: "1",
  };
  for (const [key, value] of Object.entries(overrides)) {
    const prior = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
  }
  return path.join(dir, "compaction-bridge.json");
}

const pluginOptions = { proxy: false, deviceId: "offline-device", prewarmDevice: false };

test("默认关闭和非布尔构造选项不监听也不写发现文件，显式内存模式同样不监听", async t => {
  const file = pluginState(t);
  const listen = t.mock.method(Server.prototype, "listen");
  const disposed = t.mock.method(CompactionBridge.prototype, "dispose");
  for (const options of [{}, { compactionBridge: "true" }, { compactionBridge: true, compactionBridgeServer: false }]) {
    const plugin = await CapyAuthPlugin({}, { ...pluginOptions, ...options });
    try {
      assert.equal(plugin.provider.id, "capy");
      assert.equal(Object.keys(_internal).length, 23);
      assert.equal(listen.mock.callCount(), 0);
      assert.equal(existsSync(file), false);
    } finally {
      await plugin.dispose();
    }
  }
  assert.equal(disposed.mock.callCount(), 1);
});

test("插件显式开启时仅监听环回随机端口，dispose 关闭服务并移除发现文件", async t => {
  const file = pluginState(t, "0");
  const listen = t.mock.method(Server.prototype, "listen");
  const plugin = await CapyAuthPlugin({}, { ...pluginOptions, compactionBridge: true });
  try {
    assert.equal(listen.mock.callCount(), 1);
    assert.deepEqual(listen.mock.calls[0].arguments.slice(0, 2), [0, "127.0.0.1"]);
    assert.ok(existsSync(file));
  } finally {
    await plugin.dispose();
  }
  assert.equal(existsSync(file), false);
});

function mockPluginTransport(t, created, sent, probes) {
  const app = CapyAppClient.prototype;
  t.mock.method(app, "sessionJwt", async () => "offline");
  t.mock.method(app, "listAppModels", async () => []);
  t.mock.method(app, "listModelsRouting", async () => []);
  t.mock.method(CatalogUseCase.prototype, "load", async () => ({ models: [{ id: model }] }));
  t.mock.method(app, "getContextUsage", async () => ({}));
  t.mock.method(app, "getJam", async (_jwt, _org, id) => {
    probes.push(id);
    return { id, ask: null, status: "idle" };
  });
  t.mock.method(app, "createJam", async (_jwt, _org, input) => {
    created.push(input);
    return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
  });
  t.mock.method(app, "sendMessage", async (_jwt, _org, id, { text }) => sent.push({ id, text }));
  t.mock.method(app, "interruptJam", async () => {});
}

function offlineLoader(plugin) {
  return plugin.auth.loader(async () => ({
    type: "oauth", access: "offline", uid: "tester", refresh: {
      clientJwt: "offline", sessionId: "offline", orgId: "offline", userId: "tester",
    },
  }));
}

test("发现文件锁不可用时仅停用桥接，插件仍可完成普通请求并复用原线程", async t => {
  const file = pluginState(t, "0");
  writeFileSync(file + ".lock", "occupied", { flag: "wx" });
  const created = [], sent = [], warnings = [];
  mockPluginTransport(t, created, sent, []);
  t.mock.method(ConsoleLogger.prototype, "warn", (...args) => warnings.push(args));
  t.mock.method(ConsoleLogger.prototype, "event", () => {});
  const dispose = t.mock.method(CompactionBridge.prototype, "dispose");
  const prepare = t.mock.method(ChatUseCase.prototype, "prepareCompaction");
  const listen = t.mock.method(Server.prototype, "listen");
  t.mock.method(RealtimeClient.prototype, "stream", async function* () {
    yield { type: "delta", text: answer };
    yield { type: "done" };
  });
  const plugin = await CapyAuthPlugin({}, { ...pluginOptions, compactionBridge: true });
  try {
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(listen.mock.calls[0].this.listening, false);
    assert.equal(existsSync(file), false);
    assert.deepEqual(warnings, [["compaction_bridge_unavailable"]]);
    const loader = await offlineLoader(plugin);
    for (const messages of [original, [...original, assistant(answer), user("follow up")]]) {
      const response = await loader.fetch("https://example.invalid/v1/chat/completions", {
        method: "POST", headers: { "x-magpie-session-id": sessionId },
        body: JSON.stringify({ model, messages }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).choices[0].message.content, answer);
    }
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(created.length, 1);
    assert.deepEqual(sent, [{ id: created[0].jamId, text: "follow up" }]);
  } finally {
    await plugin.dispose();
  }
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(readFileSync(file + ".lock", "utf8"), "occupied");
});

test("插件 Responses 全链路通过本机登记隔离摘要和切换，旧响应失效，后续追问与新工具归新线程", async t => {
  const file = pluginState(t, " On ");
  const created = [], sent = [], probes = [], kinds = [];
  let reply = answer, holding = false, chat;
  t.mock.method(ConsoleLogger.prototype, "event", (name, fields) => {
    if (name === "context_usage_sample") kinds.push(fields.historyKind);
  });
  mockPluginTransport(t, created, sent, probes);
  const register = ChatUseCase.prototype.registerBridgeContext;
  t.mock.method(ChatUseCase.prototype, "registerBridgeContext", function (...args) {
    chat = this;
    return register.apply(this, args);
  });
  t.mock.method(RealtimeClient.prototype, "stream", async function* ({ onSubscribed, jamId, signal }) {
    onSubscribed?.();
    if (holding) {
      const call = chat.options.toolBridge.hold(jamId, {
        handler: "read", invocationId: "test-read", params: { path: "sample.txt" }, respond() {},
      });
      assert.ok(call.held);
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return;
    }
    yield { type: "delta", text: reply };
    yield { type: "done" };
  });
  const plugin = await CapyAuthPlugin({}, pluginOptions);
  try {
    const discovery = JSON.parse(readFileSync(file, "utf8"));
    const loader = await offlineLoader(plugin);
    const request = (input, options) => loader.fetch("https://example.invalid/v1/responses", {
      method: "POST", headers: { "x-magpie-session-id": sessionId },
      body: JSON.stringify({ model, input, tools, ...options }),
    });
    const send = async (input, options) => {
      const response = await request(input, options);
      assert.equal(response.status, 200);
      return response.json();
    };
    const parsed = input => parseResponsesRequest({ model, input }).messages;
    const first = await send(original);
    assert.equal(first.output[0].content[0].text, answer);
    const registry = chat.options.conversations;
    const entry = registry.getResponse(first.id);
    assert.ok(entry);
    const notice = await post(discovery, "summary/open", opening(parsed(summary)));
    assert.equal(notice.status, 200);
    reply = JSON.stringify({ tool_calls: [{ name: "read", arguments: { path: "not-a-call" } }] });
    const isolated = await send(summary, { previous_response_id: "unrelated" });
    assert.equal(isolated.output[0].content[0].text, reply);
    assert.equal(registry.getResponse(isolated.id), undefined);
    assert.equal(registry.getResponse(first.id), entry);
    assert.equal(probes.length + sent.length, 0);
    const receipt = await post(discovery, "commit", commit(parsed(original), parsed(checkpoint)));
    assert.ok((await receipt.json()).committed);
    reply = "new reply";
    const second = await send(short);
    assert.equal(second.output[0].content[0].text, reply);
    assert.deepEqual(kinds, ["new", "compaction_summary", "compacted"]);
    assert.deepEqual(probes, [created[0].jamId]);
    assert.equal(created.length, 3);
    assert.ok(created[2].message.length < created[0].message.length);
    assert.ok(created[0].message.includes(marker) && !created[2].message.includes(marker));
    assert.equal(created[2].message.split("fresh question").length, 2);
    assert.equal(registry.getResponse(second.id).key, entry.key);
    assert.equal((await request("old", { previous_response_id: first.id })).status, 400);
    assert.equal((await request("summary", { previous_response_id: isolated.id })).status, 400);
    reply = "next";
    const third = await send("follow up", { previous_response_id: second.id });
    assert.equal(third.output[0].content[0].text, reply);
    holding = true;
    const fourth = await send("read sample", { previous_response_id: third.id });
    assert.equal(fourth.output.find(item => item.type === "function_call")?.name, "read");
    assert.deepEqual(sent.map(s => s.id), [created[2].jamId, created[2].jamId]);
    assert.equal(created.length, 3);
    assert.equal(chat.options.toolBridge.pendingFor(created[2].jamId).length, 1);
  } finally {
    for (const { jamId } of created) chat?.options.toolBridge.unregister(jamId);
    await plugin.dispose();
  }
  assert.equal(existsSync(file), false);
});

for (const reuseOnCompaction of [true, false]) {
  test("纯用户消息检查点创建结果不明，重试不经普通对账或整段重建再次投递，复用=" + reuseOnCompaction, async t => {
    const f = await preparedTurn(t);
    const prefix = [user("checkpoint")];
    const messages = [...prefix, user("fresh question")];
    f.chat.options.reuseOnCompaction = reuseOnCompaction;
    f.bridge.commitCompaction(commit(original, prefix));
    f.state.createError = new Error("unknown delivery");
    await assert.rejects(f.turn(messages, "short"), /unknown delivery/);
    delete f.state.createError;
    await assert.rejects(f.turn(messages, "retry"));
    retained(f);
    assert.equal(f.trace.create.length, 2);
    assert.equal(f.trace.send.length, 0);
  });
}

test("短提示词超过上限不发起轮换，未投递的票据可再次认领", async t => {
  const f = await preparedTurn(t);
  await assert.rejects(f.turn([...checkpoint, user("x".repeat(1_000_001))], "short"));
  retained(f);
  assert.equal(f.trace.create.length, 1);
  assert.deepEqual(f.trace.read, []);
  assert.ok(f.bridge.claimSwitch(claimInput(f.entry)));
});

test("同一短输入并发到达，只投递一次，第二个持锁者不会重发问题", async t => {
  const f = await preparedTurn(t);
  const results = await Promise.allSettled([f.turn(short, "short"), f.turn(short, "duplicate")]);
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected"]);
  assert.match(results[1].reason.message, /重复提交/u);
  assert.equal(f.trace.create.length, 2);
  assert.equal(f.trace.send.length, 0);
  assert.ok(f.registry.getResponse("short"));
  assert.equal(f.registry.getResponse("duplicate"), undefined);
});

test("插件按请求读取 compaction-switch，环境变量优先，未启用 15D 时也可切换", async t => {
  pluginState(t, "0");
  const prior = process.env.MAGPIE_CAPY_COMPACTION_SWITCH;
  delete process.env.MAGPIE_CAPY_COMPACTION_SWITCH;
  t.after(() => {
    if (prior === undefined) delete process.env.MAGPIE_CAPY_COMPACTION_SWITCH;
    else process.env.MAGPIE_CAPY_COMPACTION_SWITCH = prior;
  });
  const created = [], sent = [], probes = [], modes = [];
  mockPluginTransport(t, created, sent, probes);
  t.mock.method(ConsoleLogger.prototype, "event", (key, fields) => {
    if (key === "compaction_auto_switched") modes.push(fields.mode);
  });
  t.mock.method(RealtimeClient.prototype, "stream", async function* () {
    yield { type: "delta", text: answer };
    yield { type: "done" };
  });
  let mode = false;
  const plugin = await CapyAuthPlugin({
    magpie: { option: (id, key) => id === "capy" && key === "compaction-switch" ? mode : undefined },
  }, pluginOptions);
  try {
    const option = plugin.auth.options.find(o => o.key === "compaction-switch");
    assert.equal(option.default, true);
    const loader = await offlineLoader(plugin);
    const send = async (header, messages) => {
      const result = await loader.fetch("https://example.invalid/v1/chat/completions", {
        method: "POST", headers: { [header]: header }, body: JSON.stringify({ model, messages }),
      });
      await result.text();
      return result.status;
    };
    const standard = [user("<summary>short</summary>"), assistant("ack"), user("new")];
    const claude = "x-claude-code-session-id", codex = "x-magpie-session", opencode = "x-opencode-session-id";
    for (const header of [claude, codex, opencode]) assert.equal(await send(header, original), 200);
    assert.equal(await send(claude, standard), 409);
    mode = true;
    assert.equal(await send(claude, standard), 200);
    mode = " ALWAYS ";
    assert.equal(await send(codex, short), 200);
    process.env.MAGPIE_CAPY_COMPACTION_SWITCH = "off";
    assert.equal(await send(opencode, standard), 409);
    assert.equal(created.length, 5);
    assert.equal(probes.length, 2);
    assert.deepEqual(modes, ["auto", "always"]);
    assert.deepEqual(sent, []);
  } finally {
    await plugin.dispose();
  }
});

test("Magpie 插件选项 compaction-bridge 支持运行期热开与热关并同步发现文件", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "capy-compaction-opt-"));
  const file = path.join(dir, "compaction-bridge.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prevState = process.env.MAGPIE_CAPY_STATE_DIR;
  const prevBridge = process.env.MAGPIE_CAPY_COMPACTION_BRIDGE;
  process.env.MAGPIE_CAPY_STATE_DIR = dir;
  delete process.env.MAGPIE_CAPY_COMPACTION_BRIDGE;
  t.after(() => {
    if (prevState === undefined) delete process.env.MAGPIE_CAPY_STATE_DIR;
    else process.env.MAGPIE_CAPY_STATE_DIR = prevState;
    if (prevBridge === undefined) delete process.env.MAGPIE_CAPY_COMPACTION_BRIDGE;
    else process.env.MAGPIE_CAPY_COMPACTION_BRIDGE = prevBridge;
  });

  let enabled = false;
  const plugin = await CapyAuthPlugin({
    magpie: { option: (id, key) => (id === "capy" && key === "compaction-bridge" ? enabled : undefined) },
  }, { prewarmDevice: false });
  try {
    assert.equal(existsSync(file), false);
    enabled = true;
    await plugin.provider.models({}, {});
    assert.equal(existsSync(file), true);
    const info = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(info.version, 1);
    assert.ok(info.port > 0);
    enabled = false;
    await plugin.provider.models({}, {});
    assert.equal(existsSync(file), false);
  } finally {
    await plugin.dispose();
  }
});
