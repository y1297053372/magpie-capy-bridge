import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { beginThreadTransition } from "../src/capy/application/thread-transition.mjs";
import { decideTurn, hasPassiveOnlyTail } from "../src/capy/application/turn-decision.mjs";
import { declaredHistory } from "../src/capy/application/turn-history.mjs";
import { buildTurnInput } from "../src/capy/application/turn-projection.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import {
  DEFAULT_THREAD_TTL_MS,
  ConversationRegistry,
  conversationKeyOf,
  derivedSeed,
  findPrefixMismatch,
  hashMessages,
  lastUserText,
  messageDigestsOf,
  replyDigest,
  sentHistoryOf,
} from "../src/capy/application/conversation.mjs";
import { sniffToolPrefix } from "../src/capy/application/tool-sniff.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { accountKey } from "../src/capy/domain/account.mjs";
import { cleanupOwnedJam } from "../src/capy/application/thread-state.mjs";
import { buildDeltaPrompt } from "../src/capy/domain/chat.mjs";
import { contextUsageSample } from "../src/capy/domain/context-usage.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

const historyConflict = { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u };

const session = {
  accountId: "tester",
  uid: "user_1",
  orgId: "org_1",
  clientId: "0123456789abcdef0123456789abcdef",
  accessToken: "capy_test",
  clerk: { clientJwt: "client-jwt", sessionId: "sess_1" },
  source: "cookie",
};

function makeIds() {
  let n = 0;
  return {
    ulid: () => `01J0000000000000000000000${n++}`,
    uuid: () => `uuid-${n++}`,
  };
}

function makeChat({ app, realtime, conversations, clock = { now: () => 1_700_000_000_000 } }) {
  const publicApi = {
    calls: 0,
    async* streamThread() {
      this.calls += 1;
      yield { event: "assistant", data: JSON.stringify({ callId: "c1", text: "public" }) };
      yield { event: "run", data: JSON.stringify({ phase: "end" }) };
    },
  };
  const device = {
    async ensure() { return { id: "device_1" } },
    async owns() { return true },
  };
  const chat = new ChatUseCase({
    app,
    publicApi,
    device,
    ids: makeIds(),
    clock,
    tools: new PromptToolBridge(),
    toolsEnabled: true,
    realtime,
    conversations,
    reuseEnabled: true,
  });
  return { chat, publicApi };
}

function makeApp({ createId = "jam_1", sendError } = {}) {
  const calls = { create: [], send: [], get: [], interrupt: [] };
  let created = 0;
  const app = {
    async sessionJwt() { return "jwt" },
    async createJam(jwt, orgId, input, signal, clientId) {
      calls.create.push({ jwt, orgId, input, clientId });
      created += 1;
      return { id: created === 1 ? createId : `${createId}_${created}`, primaryMachine: { kind: "device" }, ask: null };
    },
    async sendMessage(jwt, orgId, jamId, input, signal, clientId) {
      calls.send.push({ jwt, orgId, jamId, input, clientId });
      if (sendError)
        throw sendError;
      return { id: "msg_1", deduped: false };
    },
    async getJam(jwt, orgId, jamId, signal, clientId) {
      calls.get.push({ jwt, orgId, jamId, clientId });
      return { id: jamId, status: "running" };
    },
    async getJamEvents() { return [] },
    async interruptJam(jwt, orgId, jamId, signal, clientId) {
      calls.interrupt.push({ jamId, clientId });
    },
  };
  return { app, calls };
}

function makeRealtime({ fail = false, reply = "ok" } = {}) {
  const calls = [];
  return {
    calls,
    async* stream({ jamId }) {
      calls.push(jamId);
      if (fail)
        throw new Error("realtime down");
      yield { type: "delta", text: reply };
      yield { type: "done" };
    },
  };
}

async function collect(events) {
  const out = [];
  for await (const event of events)
    out.push(event);
  return out;
}

test("conversationKeyOf：lead / 子代理 / 嵌套子代理各自隔离", () => {
  const base = { accountKey: "user_1@org_1", orgId: "org_1", modelId: "m", targetKey: "t" };
  const lead = conversationKeyOf({ ...base, conversation: { sessionId: "s1" }, messages: [] });
  const sub1 = conversationKeyOf({ ...base, conversation: { sessionId: "s1", subagentId: "sub1" }, messages: [] });
  const sub2 = conversationKeyOf({ ...base, conversation: { sessionId: "s1", subagentId: "sub2" }, messages: [] });
  const nested1 = conversationKeyOf({ ...base, conversation: { sessionId: "s1", subagentId: "sub1", parentSubagentId: "sub1" }, messages: [] });
  const nested2 = conversationKeyOf({ ...base, conversation: { sessionId: "s1", subagentId: "sub1", parentSubagentId: "sub2" }, messages: [] });
  assert.ok(lead);
  assert.notEqual(lead, sub1);
  assert.notEqual(sub1, sub2);
  assert.notEqual(nested1, nested2);
  assert.notEqual(sub1, nested1);
  const otherModel = conversationKeyOf({ ...base, modelId: "m2", conversation: { sessionId: "s1" }, messages: [] });
  assert.notEqual(lead, otherModel);
});

test("conversationKeyOf：不同客户端指纹隔离同一会话 id", () => {
  const base = { accountKey: "a", orgId: "o", modelId: "m", targetKey: "t", messages: [] };
  const codex = conversationKeyOf({ ...base, conversation: { sessionId: "s1", clientFingerprint: "/v1/responses|codex_cli_rs|codex-ua" } });
  const dsh = conversationKeyOf({ ...base, conversation: { sessionId: "s1", clientFingerprint: "/v1/responses|dsh|dsh-ua" } });
  assert.ok(codex);
  assert.ok(dsh);
  assert.notEqual(codex, dsh);
});

test("conversationKeyOf：无声明会话时至少 3 条消息才派生，且首条 user 决定种子", () => {
  const base = { accountKey: "a", orgId: "o", modelId: "m", targetKey: "t" };
  const one = conversationKeyOf({ ...base, conversation: {}, messages: [{ role: "user", content: "hi" }] });
  assert.equal(one, "");
  const three = conversationKeyOf({
    ...base,
    conversation: {},
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ],
  });
  assert.ok(three);
  const changed = conversationKeyOf({
    ...base,
    conversation: {},
    messages: [
      { role: "user", content: "different" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ],
  });
  assert.notEqual(three, changed);
  assert.ok(derivedSeed([{ role: "user", content: "hi" }]));
  assert.equal(lastUserText([{ role: "user", content: "first" }, { role: "assistant", content: "x" }, { role: "user", content: "last" }]), "last");
});

test("ConversationRegistry：acquire 互斥、bind/release、TTL、容量与响应映射", async () => {
  let now = 1_000;
  const registry = new ConversationRegistry({ ttlMs: 1_000, max: 2, now: () => now });
  const first = await registry.acquire("k");
  assert.equal(first.busy, false);
  assert.equal(first.entry.jamId, "");
  const second = await registry.acquire("k", { waitMs: 0 });
  assert.equal(second.busy, true);
  first.release();
  const third = await registry.acquire("k");
  assert.equal(third.busy, false);
  const bound = registry.bind("k", { jamId: "jam_1", accountKey: "a", orgId: "o", modelId: "m", targetKey: "t", sentCount: 1, prefixHash: hashMessages([{ role: "user", content: "hi" }]) });
  third.release();
  assert.equal(registry.get("k").jamId, "jam_1");
  registry.bindResponse("resp_1", bound);
  assert.equal(registry.getResponse("resp_1"), bound);
  now += 1_001;
  assert.equal(registry.get("k"), undefined);
  assert.equal(registry.getResponse("resp_1"), undefined);

  const a = registry.bind("a", { jamId: "jam_a" });
  registry.bind("b", { jamId: "jam_b" });
  registry.bind("c", { jamId: "jam_c" });
  assert.equal(registry.entries.size, 2);
  assert.equal(registry.get("a"), undefined);
  assert.ok(registry.get("b"));
  assert.ok(registry.get("c"));
  registry.drop("b");
  assert.equal(registry.get("b"), undefined);
  assert.equal(a.dropped, true);
});

test("buildDeltaPrompt：包含新增 user / assistant 工具调用 / tool 结果", () => {
  const prompt = buildDeltaPrompt([
    { role: "user", content: "查一下天气" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "weather", arguments: "{}" }] },
    { role: "tool", toolCallId: "c1", name: "weather", content: "晴" },
    { role: "user", content: "那明天呢" },
  ]);
  assert.match(prompt, /\[user\] 查一下天气/);
  assert.match(prompt, /\[assistant 发起了工具调用\] weather/);
  assert.match(prompt, /\[tool 结果\] tool_call_id=c1：晴/);
  assert.match(prompt, /\[user\] 那明天呢/);
  assert.doesNotMatch(prompt, /请基于这些新消息继续/);
});

for (const end of ["done", "empty-error", "empty-throw", "eof", "partial-eof", "blank", "tool-shaped", "legacy-copy"]) {
  test(`实时流收尾：${end} 不伪造成功、不重发、释放锁且不绑定响应引用`, async () => {
    const { app, calls } = makeApp();
    const conversations = new ConversationRegistry();
    const reasoning = end === "tool-shaped"
      ? JSON.stringify({ tool_calls: [{ name: "read", arguments: { path: "demo" } }] })
      : "合成片段";
    const realtime = { async* stream() {
      yield { type: "reasoning", text: reasoning };
      if (end === "legacy-copy") yield { type: "delta", text: reasoning, fallback: true };
      if (end === "partial-eof") yield { type: "delta", text: "半句" };
      if (end === "blank") yield { type: "delta", text: "  " };
      const empty = new CapyError("upstream_error", "empty reply");
      if (end === "empty-error") yield { type: "error", error: empty };
      else if (end === "empty-throw") throw empty;
      else if (!end.endsWith("eof")) yield { type: "done" };
    } };
    const { chat, publicApi } = makeChat({ app, conversations, realtime });
    const run = { conversationKey: "output", responseId: "resp_unfinished" };
    const result = await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }] }, run));
    assert.deepEqual(result[0], { type: "reasoning", text: reasoning });
    assert.equal(result.at(-1).type, "error");
    assert.deepEqual(result.slice(1, -1).map(e => e.text).filter(s => s?.trim()), end === "partial-eof" ? ["半句"] : []);
    if (end === "partial-eof") assert.match(result.at(-1).error.message, /中断/);
    else {
      assert.match(result.at(-1).error.message, /未收到最终答复/);
      assert.equal(result.at(-1).error.retryable, false);
    }
    assert.deepEqual([calls.create.length, calls.send.length, publicApi.calls], [1, 0, 0]);
    assert.ok(!conversations.getResponse(run.responseId, { accountKey: "user_1@org_1", orgId: session.orgId }));
    const lease = await conversations.acquire(run.conversationKey, { waitMs: 0 });
    assert.equal(lease.busy, false);
    assert.equal(lease.entry.needsProbe, true);
    lease.release();
  });
}

for (const mode of ["history", "previous", "conversation"]) {
  test(`复用格式：${mode} 只向新消息追加当轮格式和工作目录一次`, async () => {
    const { app, calls } = makeApp();
    const conversations = new ConversationRegistry();
    const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
    const run = { conversationKey: "format", clientWorkDir: "F:/project/demo" };
    const initial = { role: "user", content: "first" };
    await collect(chat.stream(session, { model: "m", messages: [initial], responseDirective: "FORMAT_OLD" }, run));
    assert.equal(calls.create[0].input.message.split("FORMAT_OLD").length, 2);
    const next = { role: "user", content: "second" };
    const messages = mode === "history" ? [initial, { role: "assistant", content: "ok" }, next] : [next];
    const extra = mode === "previous" ? { reuseEntry: conversations.get("format"), deltaInput: true }
      : mode === "conversation" ? { deltaInput: true, conversation: { conversationId: "format" } } : {};
    await collect(chat.stream(session, { model: "m", messages, responseDirective: "FORMAT_NEW" }, { ...run, ...extra }));
    assert.deepEqual([calls.create.length, calls.send.length], [1, 1]);
    const text = calls.send[0].input.text;
    for (const marker of ["second", "FORMAT_NEW", run.clientWorkDir]) assert.equal(text.split(marker).length, 2, marker);
    assert.doesNotMatch(text, /FORMAT_OLD|first/);
  });
}

test("ChatUseCase：同一会话第二次请求复用线程并只发送增量", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  const first = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(first, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 0);

  const second = await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(second, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.match(calls.send[0].input.text, /again/);
  assert.equal(calls.send[0].input.modelId, "m");
  assert.equal(calls.send[0].clientId, session.clientId);
  assert.equal(realtime.calls.length, 2);
  const entry = conversations.get(conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  }));
  assert.equal(entry.sentCount, 3);
  assert.equal(entry.jamId, "jam_1");
});

test("ChatUseCase：历史前缀变化且原线程明确缺失时放弃复用并新建线程", async () => {
  const { app, calls } = makeApp();
  app.getJam = async () => { calls.get.push(true); throw new CapyError("upstream_error", "missing", { detail: "missing" }); };
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "first reply" },
      { role: "user", content: "more" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
  assert.equal(calls.get.length, 1);
  assert.match(calls.create[1].input.message, /again/u);
});

test("前缀哈希忽略 system/developer 变化，保留按消息摘要的差异位置诊断", () => {
  const a = [
    { role: "system", content: "Timeline plan: step 1" },
    { role: "developer", content: "env A" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ];
  const b = [
    { role: "system", content: "Timeline plan: step 2 (updated)" },
    { role: "developer", content: "env B" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ];
  assert.equal(hashMessages(a), hashMessages(b));
  assert.equal(DEFAULT_THREAD_TTL_MS, 6 * 60 * 60_000);
  const digests = messageDigestsOf(a);
  assert.equal(findPrefixMismatch(b, digests, 4), null);
  const changed = [...b.slice(0, 3), { role: "assistant", content: "different" }];
  assert.deepEqual(findPrefixMismatch(changed, digests, 4), { index: 3, role: "assistant" });
  assert.equal(findPrefixMismatch(changed, undefined, 4), null);
  assert.deepEqual(findPrefixMismatch(a.slice(0, 2), digests.slice(0, 4), 4), { index: 2, role: "length" });
});

test("ChatUseCase：DSH system 上下文每轮变化（Timeline/记忆快照）仍复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "system", content: "Current Timeline plan: []" }, { role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s-system" } }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "system", content: "Current Timeline plan: [task-a active]" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "continue please" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s-system" } }));
  assert.equal(calls.create.length, 1, "system 文本变动不应重开 jam");
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.equal(calls.send[0].input.text, "continue please");
});

function derivedFixture() {
  const { app, calls } = makeApp();
  app.getJam = async () => { calls.get.push(true); return { status: "idle" }; };
  const now = () => 1_700_000_000_000;
  let saved;
  const store = {
    loadAll: () => saved ? [saved] : [],
    save: (accountKey, doc) => { saved = structuredClone({ accountKey, ...doc }); },
  };
  const restart = () => makeChat({ app, conversations: new ConversationRegistry({ now, store }), realtime: makeRealtime() }).chat;
  let chat = restart();
  const conversation = { clientFingerprint: "same-client" };
  const first = { role: "user", content: "same-first" };
  const reply = { role: "assistant", content: "ok" };
  const history = tail => [first, reply, { role: "user", content: tail }];
  const turn = (messages, responseId, extra = {}, tools) =>
    collect(chat.stream(session, { model: "m", messages, tools }, { conversation, responseId, ...extra }));
  return {
    calls, first, reply, history, turn, snapshot: () => saved,
    registry: () => chat.options.conversations,
    restart: () => { chat = restart(); },
    options: () => chat.options,
  };
}

for (const directory of ["", "F:/project/private-directory"]) {
  for (const edit of ["different-answer", "different-question", "rewind", "compressed"]) {
    test(`派生隔离：${directory ? "有" : "无"}目录，同首问 ${edit} 不带入旧上下文，两支重启后均可续聊`, async () => {
      const f = derivedFixture();
      const run = { clientWorkDir: directory };
      const left = [...f.history("private-branch-a"), f.reply, { role: "user", content: "left-tail" }];
      const right = {
        "different-answer": [f.first, { role: "assistant", content: "other" }, ...left.slice(2)],
        "different-question": [...f.history("private-branch-b"), f.reply, left.at(-1)],
        rewind: f.history("edited-after-rewind"),
        compressed: [f.first, { role: "assistant", content: "shorter" }, { role: "user", content: "new" }],
      }[edit];
      await f.turn(left, "left", run);
      f.restart();
      await f.turn(right, "right", run);
      assert.equal(f.calls.create.length, 2);
      assert.equal(f.calls.send.length, 0);
      assert.equal(f.calls.get.length, 0);
      assert.equal(f.calls.interrupt.length, 0);
      assert.ok(f.calls.create[1].input.message.includes(right[1].content));
      assert.ok(f.calls.create[1].input.message.includes(right.at(-1).content));
      assert.doesNotMatch(JSON.stringify(f.snapshot()), /private-directory|private-branch|same-first|same-client|msgDigests/u);
      f.restart();
      for (const [id, messages, jamId] of [["right", right, "jam_1_2"], ["left", left, "jam_1"]]) {
        const original = f.registry().getResponse(id);
        assert.equal(original.jamId, jamId);
        const next = { role: "user", content: "more-" + id };
        await f.turn([...messages, f.reply, next], id + "-more", run);
        assert.equal(f.calls.send.at(-1).jamId, jamId);
        assert.ok(f.calls.send.at(-1).input.text.includes(next.content));
        assert.doesNotMatch(f.calls.send.at(-1).input.text, /private-branch|same-first|压缩/u);
        assert.equal(f.registry().getResponse(id + "-more"), original);
        assert.equal(original.busy, false);
      }
      assert.equal(f.calls.create.length, 2);
      assert.equal(f.calls.send.length, 2);
    });
  }
}

test("派生隔离：无目录和两个已知目录互不借用，声明会话核对目录后复用", async () => {
  const f = derivedFixture();
  const messages = f.history("shared");
  for (const clientWorkDir of ["F:/project/demo-a", "F:/project/demo-b", ""])
    await f.turn(messages, "path-" + f.calls.create.length, { clientWorkDir });
  assert.equal(f.calls.create.length, 3);
  assert.equal(f.calls.send.length, 0);
  f.restart();
  await f.turn([...messages, f.reply, { role: "user", content: "more" }], "more", { clientWorkDir: "F:/project/demo-b" });
  assert.equal(f.calls.send[0].jamId, "jam_1_2");
  const conversation = { sessionId: "declared", clientFingerprint: "same-client" };
  await f.turn(messages, "strong", { conversation, clientWorkDir: "F:/project/demo-a" });
  const next = [...messages, f.reply, { role: "user", content: "more" }];
  await assert.rejects(f.turn(next, "wrong-root", { conversation, clientWorkDir: "F:/project/demo-b" }),
    { ...historyConflict, message: /原会话的工作目录.*工具可能已执行.*检查文件或进程状态/ });
  assert.equal(f.calls.send.length, 1);
  assert.equal(f.registry().getResponse("wrong-root"), undefined);
  await f.turn(next, "strong-more", { conversation, clientWorkDir: "F:/project/demo-a" });
  assert.equal(f.calls.create.length, 4);
  assert.equal(f.calls.send[1].jamId, "jam_1_4");
});

test("派生隔离：已发前缀相同但上一轮答复不同，不能沿用原线程", async () => {
  const f = derivedFixture();
  const messages = f.history("first-tail");
  await f.turn(messages, "first");
  const different = [...messages, { role: "assistant", content: "not-the-reply" }, { role: "user", content: "later" }];
  await f.turn(different, "other");
  assert.equal(f.calls.create.length, 2);
  assert.equal(f.calls.send.length, 0);
  assert.ok(f.calls.create[1].input.message.includes("not-the-reply"));
});

test("派生隔离：同一首问的工具短会话也核对实际答复", async () => {
  const f = derivedFixture();
  f.options().toolBridge = new ToolBridgeHub();
  const tools = [{ name: "read", parameters: { type: "object" } }];
  await f.turn([f.first], "first", {}, tools);
  await f.turn([f.first, { role: "assistant", content: "another" }, { role: "user", content: "next" }], "other");
  assert.equal(f.calls.create.length, 2);
  assert.equal(f.calls.send.length, 0);
});

test("派生隔离：已回退到原始输入时另开分支，不能覆盖后来的响应引用", async () => {
  const f = derivedFixture();
  const first = f.history("first-tail");
  await f.turn(first, "first");
  await f.turn([...first, f.reply, { role: "user", content: "discarded" }], "advanced");
  await f.turn(first, "rewound");
  assert.equal(f.calls.create.length, 2);
  assert.equal(f.calls.send.length, 1);
  assert.equal(f.registry().getResponse("advanced").jamId, "jam_1");
  assert.equal(f.registry().getResponse("rewound").jamId, "jam_1_2");
});

test("派生隔离：重启后插入 system 与移除 developer 不改变非系统前缀，保留原始消息下标", async () => {
  const f = derivedFixture();
  const history = f.history("tail");
  await f.turn([{ role: "developer", content: "old" }, ...history], "base");
  f.restart();
  const messages = [f.first, { role: "system", content: "new" }, ...history.slice(1), f.reply, { role: "user", content: "after" }];
  await f.turn(messages, "next");
  const entry = f.registry().getResponse("next");
  assert.equal(entry.jamId, "jam_1");
  assert.equal(entry.sentCount, messages.length);
  assert.equal(entry.prefixHash, hashMessages(messages));
  assert.equal(f.calls.send[0].input.text, "after");
  assert.equal(f.calls.get.length, 0);
});

test("派生隔离：末尾只有新增系统快照时不把它作为用户重试发送", async () => {
  const f = derivedFixture();
  const history = f.history("base");
  await f.turn(history, "base");
  const entry = f.registry().getResponse("base");
  const next = [...history, { role: "developer", content: "snapshot-only" }];
  await assert.rejects(f.turn(next, "snapshot"), { status: 400 });
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.send.length, 0);
  assert.equal(f.registry().getResponse("snapshot"), undefined);
  assert.equal(entry.busy, false);
  assert.equal(entry.sentCount, history.length);
  await f.turn([...next, f.reply, { role: "user", content: "continue" }], "after");
  assert.equal(f.calls.send[0].input.text, "continue");
  assert.equal(f.registry().getResponse("after"), entry);
});

test("派生隔离：匹配历史后的真实问题保留附件原始下标", async () => {
  const f = derivedFixture();
  const history = f.history("begin");
  await f.turn(history, "base");
  const messages = [history[0], { role: "system", content: "snapshot" }, ...history.slice(1),
    f.reply, { role: "user", content: "new-question" }];
  const old = { fileId: "past", mediaType: "image/png" };
  const current = { fileId: "current", mediaType: "image/png" };
  await f.turn(messages, "next", { fileEntries: [{ messageIndex: 3, file: old }, { messageIndex: 5, file: current }] });
  assert.equal(f.calls.create.length, 1);
  assert.deepEqual(f.calls.send[0].input.files, [current]);
  assert.equal(f.registry().getResponse("next").sentCount, 6);
});

test("派生隔离：没有目录或历史证据的旧映射仅允许显式响应引用找回", async () => {
  const f = derivedFixture();
  const history = f.history("old");
  await f.turn(history, "old");
  const saved = f.snapshot();
  delete saved.entries[0].derived;
  delete saved.entries[0].replyHash;
  f.restart();
  await f.turn([...history, f.reply, { role: "user", content: "more" }], "fresh");
  const old = f.registry().getResponse("old");
  assert.equal(f.registry().getResponse("fresh").jamId, "jam_1_2");
  assert.equal(old.jamId, "jam_1");
  await f.turn([{ role: "user", content: "again" }], "resume", { reuseEntry: old, deltaInput: true });
  assert.equal(f.calls.send.at(-1).jamId, "jam_1");
});

test("ChatUseCase：无声明会话头时 system 每轮变化仍用同一派生键复用线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime({ reply: "上一轮回复" }), conversations });
  const firstMessages = [
    { role: "system", content: "系统提示词 v1：Timeline plan A" },
    { role: "user", content: "同一个开场问题" },
    { role: "assistant", content: "回答" },
    { role: "user", content: "继续" },
  ];
  await collect(chat.stream(session, { model: "m", messages: firstMessages }, { modelId: "m", conversation: {} }));
  assert.equal(calls.create.length, 1);
  assert.equal(conversations.entries.size, 1, "首轮应派生并绑定一把会话键");
  const boundKey = [...conversations.entries.keys()][0];
  assert.ok(boundKey);

  const nextMessages = [
    { role: "system", content: "系统提示词 v2：Timeline plan B\n\nThe following replaces the earlier instructions...\n新增 search 指南" },
    ...firstMessages.slice(1),
    { role: "assistant", content: "上一轮回复" },
    { role: "user", content: "第二个问题" },
  ];
  await collect(chat.stream(session, { model: "m", messages: nextMessages }, { modelId: "m", conversation: {} }));
  assert.equal(calls.create.length, 1, "system 变化不应重开 jam");
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.ok(calls.send[0].input.text.includes("第二个问题"), "应只发送新增的用户问题");
  assert.ok(!calls.send[0].input.text.includes("系统提示词 v2"), "system 变动不应整段重建提示词");
  assert.deepEqual([...conversations.entries.keys()], [boundKey], "派生键应保持稳定");
});

test("ChatUseCase：历史中途插入 system 造成下标漂移时仍原地接续原线程", async () => {
  const { app, calls } = makeApp();
  app.getJam = async (jwt, orgId, jamId) => ({ id: jamId, status: "idle" });
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime({ reply: "a2" }), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "system", content: "sys v1" },
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
    ],
  }, { modelId: "m", conversation: {} }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "system", content: "sys v1" },
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "system", content: "新增 system 指令（搜索/记忆快照）" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "a2" },
      { role: "user", content: "q3" },
    ],
  }, { modelId: "m", conversation: {} }));
  assert.equal(calls.create.length, 1, "插入 system 不应重开 jam");
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.ok(calls.send[0].input.text.includes("q3"), "应只发送最新用户回合");
  assert.ok(!calls.send[0].input.text.includes("sys v1"), "不应整段重建历史");
});

test("previous_response_id 复用时线程状态探测与 device.ensure 并行发起", async () => {
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const bound = conversations.bind("conv:k", {
    jamId: "jam_par",
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    useHeadless: true,
    needsProbe: true,
  });
  let ensureDone = false;
  let getJamStartedBeforeEnsureDone = false;
  const app = {
    async sessionJwt() { return "jwt" },
    async getJam(jwt, orgId, jamId) {
      getJamStartedBeforeEnsureDone = !ensureDone;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { id: jamId, status: "idle" };
    },
    async sendMessage() { return { id: "m1", deduped: false } },
  };
  const chat = new ChatUseCase({
    app,
    publicApi: { async* streamThread() {} },
    device: {
      async ensure() { await new Promise((resolve) => setTimeout(resolve, 60)); ensureDone = true; return { id: "device_1" } },
      async owns() { return true },
    },
    ids: makeIds(),
    clock: { now: () => 1_700_000_000_000 },
    tools: new PromptToolBridge(),
    toolsEnabled: false,
    realtime: makeRealtime(),
    conversations,
    reuseEnabled: true,
  });
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "ping" }] }, { modelId: "m", reuseEntry: bound }));
  assert.equal(ensureDone, true, "测试路径应实际调用了 device.ensure");
  assert.equal(getJamStartedBeforeEnsureDone, true, "探测应在等待 device.ensure 完成前就发起");
});

test("previous_response_id 客户端误传全量历史时只发送增量部分，不重复贴历史", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { sessionId: "s-prid" }, responseId: "resp_full_1" }));
  const entry = conversations.getResponse("resp_full_1");
  assert.ok(entry);
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "second-only-please" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s-prid" }, reuseEntry: entry, responseId: "resp_full_2" }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send[0].input.text, "second-only-please");
});

for (const [name, tail] of [
  ["时间", ["<system-reminder>\nTime sampled while preparing turn 2, step 1 …"]],
  ["记忆", ["MNEMON RUNTIME MEMORY SNAPSHOT\nUSER.md (user profile) …"]],
  ["组合", ["<system-reminder>\nTime sampled while preparing turn 2, step 1 …", "MNEMON RUNTIME MEMORY SNAPSHOT\nUSER.md (user profile) …"]],
]) {
  test("历史整理：仅剩" + name + "快照时保留映射，不把快照当成新问题", async () => {
    const f = await probeFixture();
    f.app.getJam = async () => ({ status: "idle" });
    const messages = [{ role: "assistant", content: "older" }, ...tail.map(content => ({ role: "user", content }))];
    await assert.rejects(collect(f.chat.stream(session, { model: "m", messages }, { conversationKey: f.key })),
      error => error.status === 400 && /快照/u.test(error.message));
    assert.equal(f.conversations.getResponse("previous"), f.entry);
    await f.checkRelease();
  });
}

test("历史整理：发送失败不能把未交付的整理后历史提交为新前缀", async () => {
  const f = await probeFixture();
  const { prefixHash, sentCount, msgDigests } = f.entry;
  f.app.getJam = async () => ({ status: "idle" });
  f.app.sendMessage = async () => { throw new CapyError("upstream_unavailable", "offline"); };
  await assert.rejects(collect(f.follow("rewrite")), { status: 503 });
  assert.deepEqual([f.entry.prefixHash, f.entry.sentCount, f.entry.msgDigests], [prefixHash, sentCount, msgDigests]);
  assert.equal(f.entry.needsProbe, true);
  assert.equal(f.conversations.getResponse("previous"), f.entry);
  await f.checkRelease();
});

test("历史整理：重启后仍能识别上一份已发前缀的回退", async () => {
  const f = derivedFixture();
  const run = { conversation: { sessionId: "strong" } };
  const prev = f.history("old-tail");
  await f.turn(prev, "original", run);
  await f.turn([...prev, f.reply, { role: "user", content: "new" }], "advanced", run);
  f.restart();
  await assert.rejects(f.turn(prev, "rewind", run), { status: 400 });
  assert.equal(f.calls.send.length, 1);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.registry().getResponse("advanced").busy, false);
  assert.equal(f.registry().getResponse("rewind"), undefined);
});

test("历史整理：有明确标识，用户改写早期问题且补充后文时不能静默丢弃编辑", async () => {
  const f = derivedFixture();
  const run = { conversation: { sessionId: "declared" } };
  const messages = f.history("followup");
  await f.turn(messages, "base", run);
  const changed = [{ ...f.first, content: "changed-task" }, ...messages.slice(1), f.reply, { role: "user", content: "more" }];
  await assert.rejects(f.turn(changed, "edited", run), historyConflict);
  assert.equal(f.registry().getResponse("base").busy, false);
  assert.equal(f.registry().getResponse("edited"), undefined);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.send.length, 0);
});

const memorySnapshot = { role: "user", content: "MNEMON RUNTIME MEMORY SNAPSHOT\nUSER.md (user profile) …" };

function runtimeMemory(label) {
  return { role: "user", content: "MNEMON RUNTIME MEMORY SNAPSHOT\n"
    + "Entry annotations default to importance=normal and ages=days. Current instructions win. For old_text/oldText, use entry content only.\n\n"
    + "USER.md (user profile)\n" + label };
}

// 同一组历史先走真实编排，再与纯决策的原始区间和探测策略对照。
const turnCases = [
  { name: "完整前缀", kind: "matched", start: 3 },
  { name: "系统移位", kind: "system_shift", start: 4, shift: true },
  { name: "陈旧前缀", kind: "matched", start: 3, stale: true, probe: "standard" },
  { name: "重复主支", reason: "repeated_input", repeat: true },
  { name: "记忆换位", kind: "memory_shift", start: 4, indexes: [4, 6, 7], memory: true, probe: "read_only" },
  { name: "历史整理", kind: "reconciled", start: 1, compact: true, probe: "standard" },
  { name: "回退改问", kind: "rewind", start: 0, edit: true, probe: "read_only" },
  { name: "仅系统移位", shift: true, repeat: true, reason: "system_only" },
  { name: "仅快照", snapshot: true, reason: "snapshot_only" },
  { name: "旧回退位置", rollback: true, reason: "previous_prefix" },
  { name: "回声失配", edit: true, badEcho: true, reason: "rewind_mismatch" },
  { name: "旧记忆证据不足", memory: true, badEcho: true, reason: "memory_reply" },
  { name: "回声失配且系统消息之后仅有更新", memory: true, badEcho: true, splitTail: true, reason: "memory_reply" },
];

async function turnCase(c) {
  const f = derivedFixture();
  const run = { conversationKey: "declared" };
  const ask = content => ({ role: "user", content });
  const old = f.history("second");
  if (c.memory) old.push(runtimeMemory("old"));
  await f.turn([f.first], "first", run);
  await f.turn(old, "second", run);
  const answer = c.badEcho ? { ...f.reply, content: "other" } : f.reply;
  const more = ask("third");
  const messages = c.memory ? [...old.slice(0, -1), answer, more, { role: "developer", content: "D" }, runtimeMemory("new"), runtimeContext()]
    : c.rollback ? [f.first]
    : c.edit ? [f.first, answer, more]
    : c.compact ? [answer, more]
    : c.repeat ? [...old] : [...old, answer, c.snapshot ? runtimeContext() : more];
  if (c.memory && c.badEcho && !c.splitTail) messages.splice(5, 1);
  if (c.shift) messages.splice(1, 0, { role: "system", content: "S" });
  const entry = f.registry().getResponse("second");
  if (c.stale) entry.lastUsed -= 300001;
  return { ...f, run, messages, entry };
}

test("声明历史保留回填标志，决策直接复用显式或历史中的被动尾段事实", () => {
  const opening = [{ role: "user", content: "首问" }];
  const first = messageDigestsOf(opening);
  const initial = buildTurnInput(opening);
  assert.equal(declaredHistory(opening, first, true, initial).firstTurn, true);
  assert.equal(declaredHistory(opening, first, true, true).firstTurn, false);
  assert.equal(declaredHistory(opening, first, true, true, initial).firstTurn, false);

  let reads = 0;
  const messages = [...opening, { role: "assistant", content: "答复" },
    { role: "user", get content() { reads++; return memorySnapshot.content; } }];
  const digests = messageDigestsOf(messages);
  const expected = decideTurn(null, { messages, digests });
  const facts = buildTurnInput(messages);
  const history = declaredHistory(messages, digests, true, facts);
  assert.equal(history.facts, facts);
  assert.equal(expected.reason, "snapshot_only");
  reads = 0;
  assert.equal(hasPassiveOnlyTail(messages, facts), true);
  assert.deepEqual(decideTurn(null, { messages, digests, facts }), expected);
  assert.deepEqual(decideTurn(null, { messages, digests, history }), expected);
  assert.equal(reads, 0);
});

for (const c of turnCases) {
  test("会话决策：" + c.name, async () => {
    const { entry, messages, options } = await turnCase(c);
    const digests = messageDigestsOf(messages);
    const history = declaredHistory(messages, digests, true);
    const input = { messages, digests, history, sameScope: true, now: options().clock.now() };
    const before = structuredClone({ messages, entry, digests });
    const decision = decideTurn(entry, input);
    assert.deepEqual(decision, decideTurn(entry, input));
    const facts = buildTurnInput(messages);
    const shared = declaredHistory(messages, digests, true, facts);
    assert.equal(shared.facts, facts);
    assert.deepEqual(decideTurn(entry, { ...input, history: shared, facts }), decision);
    assert.deepEqual({ messages, entry, digests }, before);
    assert.equal(decision.action, c.reason ? "reject" : c.kind === "rewind" ? "fork" : "reuse");
    assert.equal(decision.kind, c.kind);
    assert.equal(decision.start, c.start);
    assert.deepEqual(decision.indexes, c.indexes);
    assert.equal(decision.probe, c.probe ?? "none");
    assert.equal(decision.reason, c.reason);
    assert.equal(decision.missing, c.reason ? undefined : c.probe === "read_only" ? "reject" : "replace");
  });

  test("会话决策回放：" + c.name, async () => {
    const f = await turnCase(c);
    const before = structuredClone(f.entry);
    const uploads = [];
    const reads = [];
    const options = f.options();
    // 探测只应读取父线程。
    const read = options.app.getJam;
    options.app.getJam = async (...args) => { reads.push(args[2]); return read(...args); };
    const submit = f.turn(f.messages, "current", { ...f.run, uploadFiles: async (start, end, indexes) => {
      uploads.push([start, end, indexes && [...indexes]]);
      return [];
    } });
    if (c.reason) await assert.rejects(submit, ["memory_reply", "rewind_mismatch"].includes(c.reason) ? historyConflict : { status: 400 });
    else assert.equal((await submit).at(-1).type, "done");
    const fork = c.kind === "rewind";
    assert.deepEqual(uploads, c.reason ? [] : [[c.start, undefined, c.indexes]]);
    assert.deepEqual(reads, c.probe ? [before.jamId] : []);
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length],
      [fork ? 2 : 1, c.reason || fork ? 1 : 2, 0]);
    assert.equal(f.registry().getResponse("second"), f.entry);
    const current = f.registry().getResponse("current");
    if (c.reason || fork) assert.deepEqual(f.entry, before);
    if (c.reason) assert.equal(current, undefined);
    else {
      assert.equal(current.sentCount, f.messages.length);
      assert.equal(current.prefixHash, hashMessages(f.messages));
      if (fork) assert.notEqual(current.jamId, before.jamId);
      else {
        assert.equal(current, f.entry);
        const { jamId, input } = f.calls.send.at(-1);
        assert.equal(jamId, before.jamId);
        assert.ok(input.text.includes(c.repeat ? "second" : "third"));
        assert.ok(!input.text.includes(f.first.content));
      }
    }
    const lock = await f.registry().acquire(before.key);
    assert.equal(lock.busy, false);
    lock.release();
  });
}

test("会话决策：首次输入和重放分支，拒绝先于探测", async () => {
  const c = await turnCase({ repeat: true });
  const decide = (entry, messages) => {
    const digests = messageDigestsOf(messages);
    return decideTurn(entry, { messages, digests, history: declaredHistory(messages, digests, true),
      sameScope: true, now: c.entry.lastUsed + 300001 });
  };
  assert.equal(decide(null, [c.first]).action, "create");
  assert.equal(decide(null, [runtimeContext()]).reason, "snapshot_only");
  for (const extra of [{ forkOf: "parent" }, { recoveryRootHash: "recorded" }]) {
    assert.deepEqual(decide({ ...c.entry, ...extra }, c.messages),
      { action: "reject", reason: "repeated_input", probe: "none", allowTrim: false });
  }
});

test("会话决策：普通探测超过五分钟才触发，强制探测不需要等待", async () => {
  const { entry, messages } = await turnCase({});
  const digests = messageDigestsOf(messages);
  const history = declaredHistory(messages, digests, true);
  for (const [age, needsProbe, expected] of [[300000, false, "none"], [300001, false, "standard"], [0, true, "standard"]]) {
    const plan = decideTurn({ ...entry, needsProbe }, { messages, digests, history, sameScope: true, now: entry.lastUsed + age });
    assert.equal(plan.probe, expected);
  }
});

test("会话决策：已结算中断、原桥回填和关闭对账保留各自优先级", async () => {
  const { entry, messages } = await turnCase({ edit: true });
  const digests = messageDigestsOf(messages);
  const input = { messages, digests, history: declaredHistory(messages, digests, false), sameScope: true, now: entry.lastUsed };
  const held = { ...entry, heldTool: true };
  const interrupted = { ...entry, toolRecovery: { interrupted: { attempted: false } } };
  const toolReturn = { userTail: true };
  assert.equal(decideTurn(entry, input).action, "replace");
  assert.equal(decideTurn(held, { ...input, toolReturn }).action, "recover_tools");
  assert.equal(decideTurn(interrupted, { ...input, toolReturn }).action, "resume_interrupted");
  assert.equal(decideTurn(held, { ...input, toolReturn, sameScope: false }).reason, "unconfirmed_tool");
  const same = await turnCase({ repeat: true });
  assert.equal(decideTurn(same.entry, { ...input, messages: same.messages, digests: messageDigestsOf(same.messages),
    toolReturn }).reason, "repeated_tool");
});

async function memoryShiftFixture(batchCount = 17, initialRun = {}) {
  const f = derivedFixture();
  const ask = content => ({ role: "user", content });
  const turn = (messages, responseId, extra = {}) =>
    f.turn(messages, responseId, { conversation: { sessionId: "memory-shift" }, ...extra });
  const first = [{ role: "system", content: "context" }, f.first,
    ...Array.from({ length: 5 }, (_, i) => ask("context-" + i)), runtimeMemory("old-note")];
  for (let i = 0; i < batchCount; i++) {
    const toolCalls = Array.from({ length: batchCount === 11 || i < 9 ? 2 : 1 }, (_, j) =>
      ({ id: "op-" + i + "-" + j, name: "read", arguments: "{}" }));
    first.push({ role: "assistant", content: "", toolCalls },
      ...toolCalls.map(c => ({ role: "tool", toolCallId: c.id, content: "prior-result" })));
  }
  await turn(first, "first-memory", initialRun);
  const next = [...first.filter((_, i) => i !== 7), f.reply, ask("next-question"), runtimeMemory("new-note")];
  return { ...f, turn, ask, first, next };
}

function runtimeContext(section = 'Current working directory: "F:/project/demo".') {
  return { role: "user", content: "<system-reminder>\nThe following information describes your current session. "
    + "It replaces earlier versions of this context, including any retained in conversation summaries.\n\n"
    + section + "\n</system-reminder>" };
}

const runtimeClock = { role: "user", content: "<system-reminder>\nTime sampled while preparing turn 3, step 1: 2026-12-29T12:16:19+08:00[Asia/Shanghai]\n"
  + "Browser time zone for this request: unavailable. Ask the user to clarify otherwise-unqualified dates and times.\n"
  + "Elapsed since the preceding model-visible message: 5m 51s.\n</system-reminder>" };
const runtimeMcp = { role: "user", content: '<system-reminder>\nThe earlier instructions supplied by MCP server "example" no longer apply.\n</system-reminder>' };
const runtimeSkills = { role: "user", content: "<system-reminder>\nThe available skill catalog changed. "
  + "This complete catalog replaces every earlier available-skills list in this session:\n\n<available_skills>\n- `example`: Demo\n</available_skills>\n\n"
  + "Use only names in this replacement catalog. If the user names a listed skill, or the task clearly matches its description, call the `skill` tool with the exact name before acting.\n"
  + "A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.\n</system-reminder>" };

// 真实业务路径建立首轮和回退点。只合成第二轮的 45 批工具历史，不执行旧操作。
async function longRuntimeFixture(reload) {
  const f = await memoryShiftFixture(11);
  const history = [...f.first, f.reply, f.ask("second")];
  await f.turn(history, "second");
  const current = f.registry().getResponse("second");
  for (let i = 0; i < 45; i++) {
    if (i % 9 === 0) history.push(f.ask("context-" + i));
    const toolCalls = Array.from({ length: i === 0 ? 3 : 2 }, (_, j) =>
      ({ id: "second-" + i + "-" + j, name: "read", arguments: "{}" }));
    history.push({ role: "assistant", content: "", toolCalls },
      ...toolCalls.map(c => ({ role: "tool", toolCallId: c.id, content: "second-result" })));
  }
  const msgDigests = messageDigestsOf(history);
  assert.ok(f.registry().bindIfCurrent(current.key, current, {
    sentCount: history.length, msgDigests, prefixHash: hashMessages(history), sentHistory: sentHistoryOf(history, msgDigests),
  }));
  assert.deepEqual([f.first.length, history.length, current.rewindPoints.map(p => p.count)], [41, 184, [41]]);
  if (reload) f.restart();
  const base = [...history.filter((_, i) => i !== 7), f.reply];
  return { ...f, base, original: f.registry().getResponse("second") };
}

for (const reload of [false, true]) {
  for (const environment of [false, true]) {
    test(`动态上下文：184→${environment ? 187 : 186} ${reload ? "重载" : "原实例"} 只续发本轮，允许答复后同文追问`, async () => {
      const f = await longRuntimeFixture(reload);
      const tail = [f.ask("third"), runtimeMemory("current")];
      if (environment) tail.push(runtimeContext());
      const input = [...f.base, ...tail];
      assert.equal(input.length, environment ? 187 : 186);
      const result = await f.turn(input, "third");
      assert.equal(result.at(-1).type, "done");
      assert.equal(f.registry().getResponse("third"), f.original);
      assert.equal(f.original.sentCount, input.length);
      assert.equal(f.original.prefixHash, hashMessages(input));
      assert.deepEqual(f.original.rewindPoints, []);
      assert.ok(f.original.sentHistory.withoutMemory);
      assert.equal(f.calls.send.at(-1).input.text, tail.map(m => m.content).join("\n\n"));
      await assert.rejects(f.turn(input, "duplicate"), { status: 400 });
      f.restart();
      await f.turn([...input.filter(m => m !== tail[1]), f.reply, f.ask("third"), runtimeMemory("again")], "fourth");
      assert.equal(f.calls.send.at(-1).input.text, "third\n\n" + runtimeMemory("again").content);
      assert.ok(f.calls.send.every(s => s.jamId === f.original.jamId));
      assert.deepEqual([f.calls.create.length, f.calls.get.length, f.calls.send.length, f.calls.interrupt.length], [1, 2, 3, 0]);
    });
  }
}

test("动态上下文：短历史原下标定位问题、环境更新和附件，更新顺序可变", async () => {
  const f = await memoryShiftFixture(0);
  const question = f.ask("explain the reminder");
  const tail = [runtimeClock, question, runtimeContext("MCP resources changed."), runtimeMcp, runtimeSkills, runtimeMemory("new")];
  const input = [{ role: "developer", content: "moved" }, ...f.first.slice(1, -1),
    { role: "system", content: "changed" }, f.reply, ...tail];
  const file = { fileId: "new-file" };
  await f.turn(input, "short", { fileEntries: [
    { messageIndex: 1, file: { fileId: "old-file" } }, { messageIndex: input.indexOf(question), file },
  ] });
  assert.equal(f.calls.send[0].input.text, tail.map(m => m.content).join("\n\n"));
  assert.deepEqual(f.calls.send[0].input.files, [file]);
  assert.equal(f.registry().getResponse("short").sentCount, input.length);
});

test("动态上下文：独立环境、清空、时间及技能更新均不构成新问题", async () => {
  const f = await memoryShiftFixture();
  const updates = [runtimeContext(), f.ask("<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>"),
    runtimeClock, runtimeSkills, runtimeMcp];
  for (const tail of [...updates.map(update => [update]), updates]) {
    await assert.rejects(f.turn([...f.first, f.reply, ...tail], "no-question"), { status: 400 });
    await assert.rejects(f.turn([...f.next.slice(0, -2), ...tail, runtimeMemory("new")], "no-question"), { status: 400 });
  }
  assert.deepEqual([f.calls.get.length, f.calls.send.length, f.calls.interrupt.length], [0, 0, 0]);
});

test("动态上下文：普通前缀匹配时保留引用、未知标签和混合附件", async () => {
  for (const question of [
    "解释这段文字\n" + runtimeContext().content, "```xml\n" + runtimeContext().content + "\n```",
    "<system-reminder>\nMy custom note\n</system-reminder>", runtimeContext().content + "\nWhat changed?",
    runtimeClock.content + "\nExplain this time.", runtimeMcp.content.replace("no longer apply.", "explain this."),
    [{ type: "text", text: runtimeContext().content }, { type: "image", name: "user-image" }],
  ]) {
    const f = await memoryShiftFixture(0);
    await f.turn([...f.first, f.reply, f.ask(question)], "quoted");
    assert.equal(f.calls.send[0].input.text, typeof question === "string" ? question : question[0].text + "\n[图片: user-image]");
  }
});

test("动态上下文：不放行改写、缺失回声、多问或未知附加块，按核对阶段诊断", async () => {
  const f = await longRuntimeFixture(true);
  const events = [];
  f.options().logger = { event: (name, data) => { if (name === "history_resume_blocked") events.push(data); } };
  for (const [reason, edit] of [
    ["memory_prefix", a => { a[8].content = "modified"; }],
    ["memory_prefix", a => { a[8].isError = true; }],
    ["memory_prefix", a => { a[7].toolCalls[0].arguments = '{"changed":true}'; }],
    ["memory_reply", a => { a[183] = { role: "assistant", content: "modified" }; }],
    ["memory_reply", a => { a.splice(183, 1); }],
    ["memory_no_question", a => { a.splice(184, 1); }],
    ["memory_tail", a => a.push(f.ask("another question"))],
    ["memory_tail", a => a.push(f.ask("<system-reminder>custom</system-reminder>"))],
    ["memory_tail", a => a.push(runtimeMemory("duplicate"))],
    ["memory_limit", a => a.push(...Array(14).fill(runtimeClock))],
  ]) {
    const input = structuredClone([...f.base, f.ask("third"), runtimeMemory("current"), runtimeContext()]);
    edit(input);
    await assert.rejects(f.turn(input, "denied"), reason === "memory_no_question" ? { status: 400, message: /快照/ } : historyConflict);
    assert.equal(events.at(-1)?.reason, reason);
    assert.equal(f.original.busy, false);
    assert.equal(f.original.sentCount, 184);
    assert.equal(f.registry().getResponse("denied"), undefined);
  }
  assert.doesNotMatch(JSON.stringify(events), /third|modified|current|demo|second-result|[a-f0-9]{32}/u);
  assert.deepEqual([f.calls.get.length, f.calls.send.length, f.calls.interrupt.length], [0, 1, 0]);
});

test("动态上下文：同一输入并发且更新在问题前，只投递一次，重载后不重发末问", async () => {
  const f = await memoryShiftFixture(0);
  const next = [...f.next.slice(0, -2), runtimeContext(), runtimeMemory("new"), f.ask("last")];
  const results = await Promise.allSettled([f.turn(next, "one"), f.turn(next, "two")]);
  assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
  f.restart();
  await assert.rejects(f.turn(next, "again"), { status: 400 });
  assert.deepEqual([f.calls.get.length, f.calls.send.length, f.calls.interrupt.length], [1, 1, 0]);
  assert.equal(f.registry().getResponse("first-memory").busy, false);
});

test("动态上下文：找不到线程、等待人工或无法确认状态，不中断、不重建", async () => {
  for (const state of ["missing", "waiting", "unknown"]) {
    const f = await memoryShiftFixture();
    const original = f.registry().getResponse("first-memory");
    f.options().app.getJam = async () => {
      if (state === "missing") throw new CapyError("upstream_error", "thread missing", { status: 404 });
      return { status: state, ask: null };
    };
    await assert.rejects(f.turn([...f.next, runtimeContext()], "blocked"), { status: 503 });
    assert.equal(f.registry().getResponse("first-memory"), original);
    assert.equal(original.busy, false);
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length], [1, 0, 0]);
  }
});

test("动态上下文：缺少记忆摘要时说明缺口，即使只收到一条时间更新也不发任务", async () => {
  const f = await memoryShiftFixture();
  delete f.snapshot().entries[0].sentHistory.withoutMemory;
  f.restart();
  const events = [];
  f.options().logger = { event: (name, fields) => { if (name === "history_resume_blocked") events.push(fields.reason); } };
  await assert.rejects(f.turn([...f.next, runtimeContext()], "blocked"), historyConflict);
  assert.deepEqual(events, ["memory_missing"]);
  await assert.rejects(f.turn([...f.first, f.reply, runtimeClock], "clock"), { status: 400 });
  assert.equal(f.calls.send.length, 0);
});

test("动态上下文：缺少下标的附件不能被静默丢弃或按整批补传", async () => {
  const f = await memoryShiftFixture();
  await assert.rejects(f.turn([...f.next, runtimeContext()], "unindexed", { files: [{ fileId: "unknown" }] }), { status: 400 });
  assert.equal(f.calls.get.length, 0);
  assert.equal(f.calls.send.length, 0);
});

test("双端压缩：只有检查点文字而无提交证据，不触发线程切换或跳过用户历史", async () => {
  const f = await memoryShiftFixture();
  const entry = f.registry().getResponse("first-memory");
  f.restart();
  const input = [f.ask("<compacted-summary>fact</compacted-summary>"), f.reply, f.ask("follow")];
  await assert.rejects(f.turn(input, "unknown-checkpoint"), historyConflict);
  assert.deepEqual([f.calls.create.length, f.calls.get.length, f.calls.send.length, f.calls.interrupt.length], [1, 0, 0, 0]);
  assert.equal(f.registry().getResponse("first-memory").jamId, entry.jamId);
});

test("动态上下文：仅有独立环境快照时不新建线程，错误后仍可使用原标识", async () => {
  const f = derivedFixture();
  const run = { conversation: { sessionId: "runtime-only" } };
  await assert.rejects(f.turn([runtimeContext()], "only", run), { status: 400 });
  assert.equal(f.calls.create.length, 0);
  await f.turn([f.first, runtimeContext()], "actual", run);
  assert.equal(f.calls.create.length, 1);
});

test("动态上下文：重载后目录变化或上传期间目录失效时阻止投递", async () => {
  const clientWorkDir = "F:/project/demo";
  const f = await memoryShiftFixture(0, { clientWorkDir });
  f.restart();
  const original = f.registry().getResponse("first-memory");
  const input = [...f.next, runtimeContext()];
  await assert.rejects(f.turn(input, "different", { clientWorkDir: "F:/project/another" }), historyConflict);
  assert.equal(f.calls.get.length, 0);
  let root = clientWorkDir;
  await assert.rejects(f.turn(input, "changed", {
    clientWorkDir, currentClientRoot: () => root, uploadFiles: async () => { root = ""; return []; },
  }), historyConflict);
  assert.equal(original.busy, false);
  assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length], [1, 0, 0]);
  await f.turn(input, "valid", { clientWorkDir });
  assert.equal(f.registry().getResponse("valid"), original);
  assert.doesNotMatch(JSON.stringify(f.snapshot()), /project|demo|another/u);
});

test("动态上下文：旧记录只按原前缀核对目录，损坏的目录证据不能降级", async () => {
  for (const invalid of [false, true]) {
    const f = await memoryShiftFixture(0);
    const prior = f.snapshot().entries[0].sentHistory;
    if (invalid) prior.rootHash = "bad";
    else delete prior.rootHash;
    f.restart();
    const clientWorkDir = "F:/project/demo";
    await assert.rejects(f.turn(f.next, "blind", { clientWorkDir }), historyConflict);
    const run = { clientWorkDir, verifiedRoot: prefix => {
      assert.deepEqual(prefix, f.first.slice(0, -1));
      return clientWorkDir;
    } };
    if (invalid) await assert.rejects(f.turn(f.next, "invalid", run), historyConflict);
    else await f.turn(f.next, "verified", run);
    assert.equal(f.calls.send.length, invalid ? 0 : 1);
  }
});

test("动态上下文：多种更新和系统消息穿插时按原始下标上传，下一次仍能撤下记忆", async () => {
  const f = await memoryShiftFixture(0);
  const memory = runtimeMemory("first-update");
  const question = f.ask("follow");
  const update = runtimeContext();
  const input = [...f.next.slice(0, -2), memory, { role: "developer", content: "updated" }, question, update];
  let selected;
  await f.turn(input, "first-update", { uploadFiles: async (start, end, indexes) => {
    selected = Array.from(indexes);
    assert.equal(start, input.indexOf(memory));
    return [];
  } });
  assert.deepEqual(selected, [memory, question, update].map(m => input.indexOf(m)));
  assert.equal(f.calls.send[0].input.text, [memory, question, update].map(m => m.content).join("\n\n"));
  f.restart();
  await f.turn([...input.filter(m => m !== memory), f.reply, f.ask("again"), runtimeMemory("next")], "again");
  assert.equal(f.calls.send[1].input.text, "again\n\n" + runtimeMemory("next").content);
});

test("动态上下文：等待附件时取消或新到预留不抢占，锁释放且旧引用有效", async () => {
  for (const abort of [true, false]) {
    const f = await memoryShiftFixture();
    const original = f.registry().getResponse("first-memory");
    const hub = f.options().toolBridge = new ToolBridgeHub();
    const controller = new AbortController();
    let pending;
    await assert.rejects(f.turn([...f.next, runtimeContext()], "blocked", {
      signal: controller.signal,
      uploadFiles: async () => {
        if (abort) controller.abort();
        else pending = hub.invocations.begin(original.jamId, { invocationId: "late", handler: "read", params: {} }).entry;
        return [];
      },
    }), abort ? { name: "AbortError" } : { status: 503 });
    if (pending) hub.invocations.release(pending);
    assert.equal(f.registry().getResponse("first-memory"), original);
    assert.equal(original.busy, false);
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length], [1, 0, 0]);
  }
});

for (const reload of [false, true]) {
  test("记忆快照换位 51→53：保留原线程和工具历史，后续仍能追问 " + (reload ? "重启" : "原实例"), async () => {
    const f = await memoryShiftFixture();
    assert.deepEqual([f.first.length, f.next.length], [51, 53]);
    if (reload) f.restart();
    const original = f.registry().getResponse("first-memory");
    const response = await f.turn(f.next, "second-memory");
    assert.equal(response.at(-1).type, "done");
    assert.equal(f.registry().getResponse("second-memory"), original);
    assert.equal(original.sentCount, 53);
    assert.equal(original.prefixHash, hashMessages(f.next));
    assert.equal(f.calls.send[0].input.text, "next-question\n\n" + f.next.at(-1).content);
    assert.doesNotMatch(JSON.stringify(f.snapshot()), /old-note|new-note|prior-result|next-question|msgDigests/u);
    await assert.rejects(f.turn(f.next, "retry-memory"), { status: 400 });
    f.restart();
    const follow = [...f.next.slice(0, -1), f.reply, f.ask("third-question"), runtimeMemory("third-note")];
    follow.unshift({ role: "developer", content: "moved" });
    await f.turn(follow, "third-memory");
    assert.equal(f.calls.send[1].input.text, "third-question\n\n" + follow.at(-1).content);
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length], [1, 2, 0]);
    assert.equal(f.registry().getResponse("third-memory").jamId, original.jamId);
  });
}

test("记忆快照换位：旧问题、工具、答复或新快照不符时不发送", async () => {
  const f = await memoryShiftFixture();
  const original = f.registry().getResponse("first-memory");
  const removeQuestion = a => a.splice(51, 1);
  for (const change of [
    a => { a[1].content = "edited"; }, a => { a[7].toolCalls[0].arguments = '{"n":1}'; },
    a => { a[8].content = "other"; }, a => { a[8].isError = true; },
    a => { a[50].content = "other"; }, a => { a.splice(50, 1); },
    removeQuestion, a => { a.pop(); }, a => { a[52].content = "MNEMON RUNTIME MEMORY SNAPSHOT\nordinary"; },
    a => { a[51] = runtimeMemory("another"); }, a => { a.splice(7, 0, f.ask("extra")); },
  ]) {
    const input = structuredClone(f.next);
    change(input);
    await assert.rejects(f.turn(input, "bad-memory"), change === removeQuestion
      ? { status: 400, message: /快照/ } : historyConflict);
    assert.equal(f.registry().getResponse("first-memory"), original);
    assert.equal(original.busy, false);
    assert.equal(original.sentCount, 51);
  }
  assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length], [1, 0, 0]);
});

test("记忆快照换位：旧快照缺少摘要或摘要损坏时保留保护", async () => {
  for (const invalid of [undefined, "invalid"]) {
    const f = await memoryShiftFixture();
    f.snapshot().entries[0].sentHistory.withoutMemory = invalid;
    f.restart();
    await assert.rejects(f.turn(f.next, "missing-memory"), historyConflict);
    assert.equal(f.calls.send.length, 0);
    assert.equal(f.registry().getResponse("first-memory").sentCount, 51);
  }
});

test("记忆快照换位：带注释说明的新版快照不能单独作为追问", async () => {
  const f = await memoryShiftFixture();
  await assert.rejects(f.turn([...f.first, f.reply, runtimeMemory("only-note")], "only-memory"), { status: 400 });
  assert.equal(f.calls.send.length, 0);
});

test("记忆快照换位：发送时原线程消失，不补传历史、不另建线程", async () => {
  const f = await memoryShiftFixture();
  const original = f.registry().getResponse("first-memory");
  const uploads = [];
  const sent = [];
  f.options().app.sendMessage = async (_session, _org, id, input) => {
    sent.push([id, input.text]);
    throw new CapyError("upstream_error", "thread missing", { status: 404 });
  };
  await assert.rejects(f.turn(f.next, "missing", {
    uploadFiles: async start => { uploads.push(start); return []; },
  }), { status: 503 });
  assert.deepEqual(uploads, [51]);
  assert.deepEqual(sent, [[original.jamId, "next-question\n\n" + f.next.at(-1).content]]);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.interrupt.length, 0);
  assert.equal(f.registry().getResponse("missing"), undefined);
  assert.equal(f.registry().getResponse("first-memory"), original);
  assert.equal(original.busy, false);
  f.restart();
  assert.equal(f.registry().getResponse("first-memory").prefixHash, hashMessages(f.first));
});

for (const phase of ["探测", "附件上传", "广告预检"]) {
  test("记忆快照换位：" + phase + "期间另一实例替换磁盘映射时不发送", async t => {
    const f = await memoryShiftFixture();
    const dir = mkdtempSync(join(tmpdir(), "capy-memory-shift-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const snapshot = f.snapshot();
    const store = new FileConversationStore({ dir });
    store.commit(snapshot.accountKey, { entries: [], responses: [] }, snapshot, undefined, 256);
    const open = () => new ConversationRegistry({ store: new FileConversationStore({ dir }), now: f.options().clock.now });
    const writer = open();
    f.options().conversations = open();
    const original = writer.getResponse("first-memory");
    const replace = moment => {
      if (moment === phase)
        assert.equal(writer.replaceJamIfCurrent(original.key, original, "newer-thread", {}, "writer-response"), true);
    };
    f.options().app.getJam = async () => { replace("探测"); return { status: "idle" }; };
    f.options().app.getThreadAd = async () => { replace("广告预检"); };
    await assert.rejects(f.turn(f.next, "stale", {
      adsModel: phase === "广告预检",
      uploadFiles: async () => { replace("附件上传"); return []; },
    }), { status: 400 });
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length], [1, 0, 0]);
    assert.equal(f.registry().getResponse("first-memory").busy, false);
    const loaded = open();
    assert.equal(loaded.getResponse("stale"), undefined);
    assert.equal(loaded.getResponse("writer-response").jamId, "newer-thread");
  });
}

test("记忆快照换位：兼容模式撤下工具时仍只在原线程发送新增内容", async () => {
  const f = derivedFixture();
  const run = { conversation: { sessionId: "memory-with-tools" } };
  const tools = [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }];
  await f.turn([f.first, runtimeMemory("old-note")], "first", run, tools);
  const original = f.registry().getResponse("first");
  assert.ok(original.toolHash);
  const next = [...f.history("next-question"), runtimeMemory("new-note")];
  await f.turn(next, "next", run);
  assert.equal(f.registry().getResponse("next"), original);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.send.length, 1);
  assert.match(f.calls.send[0].input.text, /^next-question[\s\S]*new-note[\s\S]*本轮未提供客户端工具/u);
  assert.doesNotMatch(f.calls.send[0].input.text, /same-first|old-note|weather/u);
});

test("记忆快照换位：隧道已有预留时保留原会话，解除后可以继续", async () => {
  const f = await memoryShiftFixture();
  const original = f.registry().getResponse("first-memory");
  const hub = new ToolBridgeHub();
  const { entry } = hub.invocations.begin(original.jamId, { invocationId: "reserved-read", handler: "read", params: {} });
  f.options().toolBridge = hub;
  await assert.rejects(f.turn(f.next, "blocked"), { status: 503 });
  assert.equal(f.calls.get.length, 0);
  assert.equal(f.calls.send.length, 0);
  assert.equal(original.busy, false);
  assert.equal(hub.invocations.hasPendingForJam(original.jamId), true);
  hub.invocations.release(entry);
  await f.turn(f.next, "accepted");
  assert.equal(f.registry().getResponse("accepted"), original);
  assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length], [1, 1, 0]);
});

const timeSnapshot = { role: "user", content: "<system-reminder>\nTime sampled while preparing turn 2, step 1 …" };

// 从当前版本新建，前 310 条是首个完整请求。随后各轮必须经过真实的发送和答复核对。
async function rewindFixture(depth = 4) {
  const f = derivedFixture();
  const run = { conversation: { sessionId: "rewind-test" } };
  const question = content => ({ role: "user", content });
  const first = [{ role: "system", content: "initial" },
    ...Array.from({ length: 152 }, (_, i) => [question("history-" + i), f.reply]).flat(),
    question("inspect"), { role: "assistant", content: "", toolCalls: [{ id: "seen", name: "read", arguments: "{}" }] },
    { role: "tool", toolCallId: "seen", content: "historical-result" }, f.reply, question("before")];
  const base = [...first, f.reply];
  const turn = (messages, id, extra) => f.turn(messages, id, { ...run, ...extra });
  await turn(first, "initial");
  const old = [...base, question("original")];
  await turn(old, "old");
  for (let i = 0; i < depth; i++) {
    old.push(f.reply, question("later-" + i));
    if (i === depth - 1) old.push(timeSnapshot);
    await turn(old, "advance-" + i);
  }
  return { ...f, turn, base, old, question, edited: [...base, question("changed-question")] };
}

for (const dynamic of [false, true]) {
  test((dynamic ? "动态上下文" : "记忆快照换位") + "：重启后只续发唯一可核对的分支，主支仍可追问", async () => {
    const f = await rewindFixture(0);
    await f.turn([...f.edited, runtimeMemory("branch-old")], "branch");
    f.restart();
    const branch = f.registry().getResponse("branch");
    const parent = f.registry().getResponse("old");
    const next = [...f.edited, f.reply, f.question("follow"), runtimeMemory("branch-new")];
    if (dynamic) next.push(runtimeContext());
    await f.turn(next, "next");
    assert.equal(f.registry().getResponse("next"), branch);
    assert.equal(f.calls.send.at(-1).jamId, branch.jamId);
    assert.equal(f.calls.send.at(-1).input.text, next.slice(f.edited.length + 1).map(m => m.content).join("\n\n"));
    await f.turn([...f.old, f.reply, f.question("more")], "parent-next");
    assert.equal(f.registry().getResponse("parent-next"), parent);
    assert.equal(f.calls.send.at(-1).jamId, parent.jamId);
    assert.equal(f.calls.create.length, 2);
  });
}

for (const needsProbe of [false, true]) {
  test("记忆快照换位：两支去掉快照后相同，不猜测归属 " + (needsProbe ? "一支待探测" : "两支可用"), async () => {
    const f = await rewindFixture(0);
    await f.turn([...f.edited, runtimeMemory("branch-old")], "branch");
    const doc = f.snapshot();
    const branch = doc.entries.find(entry => entry.forkOf);
    const other = [...f.edited, runtimeMemory("other-old")];
    doc.entries.push({ ...branch, needsProbe, key: "other-branch", jamId: "other-thread",
      prefixHash: hashMessages(other), sentHistory: sentHistoryOf(other, messageDigestsOf(other)) });
    f.restart();
    const next = [...f.edited, f.reply, f.question("follow"), runtimeMemory("branch-new")];
    await assert.rejects(f.turn(next, "ambiguous"), { status: 400 });
    const blocked = [];
    f.options().logger = { event: (name, data) => { if (name === "history_resume_blocked") blocked.push(data.reason); } };
    await assert.rejects(f.turn([...next, runtimeContext()], "ambiguous-again"), { status: 400 });
    assert.deepEqual(blocked, ["branch_ambiguous"]);
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.get.length], [2, 1, 1]);
  });
}

for (const restart of [false, true]) {
  for (const mode of ["last", "earlier", "continue", "shift"]) {
    test(`回退分支：${restart ? "重启" : "新会话"} ${mode} 原线程与新分支各自续聊`, async () => {
      const f = await rewindFixture(mode === "last" ? 0 : 4);
      const input = [...f.edited];
      if (mode === "continue") input.push(f.question("继续"));
      if (mode === "shift") input.splice(20, 0, { role: "developer", content: "moved" });
      assert.equal(f.old.length, mode === "last" ? 312 : 321);
      assert.equal(input.length, ["last", "earlier"].includes(mode) ? 312 : 313);
      if (restart) f.restart();
      const parent = f.registry().getResponse("old");
      const before = structuredClone(parent);
      const sends = f.calls.send.length;
      const result = await f.turn(input, "new");
      assert.equal(result.at(-1).type, "done");
      assert.equal(f.calls.create.length, 2);
      const text = f.calls.create[1].input.message;
      assert.match(text, /history-0[\s\S]*historical-result[\s\S]*before[\s\S]*changed-question/u);
      assert.doesNotMatch(text, /original|later-/u);
      if (mode === "continue") assert.match(text, /changed-question[\s\S]*继续/u);
      assert.deepEqual([f.calls.send.length, f.calls.get.length, f.calls.interrupt.length], [sends, 1, 0]);
      assert.deepEqual(parent, before);
      assert.equal(f.registry().get(parent.key), parent);
      const branch = f.registry().getResponse("new");
      assert.notEqual(branch.jamId, parent.jamId);
      assert.equal(branch.sentCount, input.length);
      assert.equal(branch.prefixHash, hashMessages(input));
      assert.doesNotMatch(JSON.stringify(f.snapshot()), /changed-question|historical-result|history-0|msgDigests/u);
      f.restart();
      await f.turn([...input, f.reply, f.question("next")], "next");
      await f.turn([...f.old, f.reply, f.question("previous")], "previous");
      assert.equal(f.registry().getResponse("next"), f.registry().getResponse("new"));
      assert.equal(f.registry().getResponse("previous"), f.registry().getResponse("old"));
      assert.deepEqual(f.calls.send.slice(sends).map(c => [c.jamId, c.input.text]),
        [[branch.jamId, "next"], [parent.jamId, "previous"]]);
      assert.equal(f.calls.create.length, 2);
    });
  }
}

for (const mode of ["legacy", "missing-echo", "changed-echo", "history-edit", "same-question", "snapshot", "oversize", "held"]) {
  test(`回退分支：${mode} 证据不足或风险未解时原映射和引用不动`, async () => {
    const f = await rewindFixture();
    if (mode === "legacy") delete f.snapshot().entries[0].rewindPoints;
    if (mode === "held") f.snapshot().entries[0].heldTool = true;
    f.restart();
    const input = [...f.edited];
    if (mode === "missing-echo") input.splice(-2, 1);
    if (mode === "changed-echo") input[input.length - 2] = { ...f.reply, content: "alternative" };
    if (mode === "history-edit") input[3] = f.question("replaced");
    if (mode === "same-question") input.splice(-1, 1, f.question("original"), f.question("继续"));
    if (mode === "snapshot") input.splice(-1, 1, timeSnapshot);
    if (mode === "oversize") input.push(f.question("x".repeat(1e6)));
    const before = structuredClone(f.snapshot());
    await assert.rejects(f.turn(input, "bad"), ["snapshot", "oversize"].includes(mode) ? { status: 400 } : historyConflict);
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.registry().getResponse("old").busy, false);
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.get.length, f.calls.interrupt.length], [1, 5, 0, 0]);
  });
}

for (const state of ["waiting", "unknown", "running", "offline"]) {
  test(`回退分支：${state} 时只读探测，不强制中断或创建`, async () => {
    const f = await rewindFixture();
    let reads = 0;
    f.options().app.getJam = async () => { reads++; return { status: state, ask: null }; };
    await assert.rejects(f.turn(f.edited, "blocked"), { status: 503 });
    assert.equal(reads, state === "running" ? 3 : 1);
    assert.equal(f.registry().getResponse("old").busy, false);
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length], [1, 5, 0]);
  });
}

for (const failure of ["cancel", "create", "stream", "save", "replaced"]) {
  test(`回退分支：${failure} 不提交残缺分支，不动原线程`, async () => {
    const f = await rewindFixture();
    const controller = new AbortController();
    const parent = f.registry().getResponse("old");
    const before = structuredClone(f.snapshot());
    const options = f.options();
    if (failure === "create") options.app.createJam = async () => { throw new CapyError("upstream_unavailable", "blocked"); };
    if (failure === "stream") options.realtime = makeRealtime({ fail: true });
    if (failure === "save") f.registry().store.save = () => { throw new Error("disk full"); };
    const uploadFiles = async () => {
      if (failure === "cancel") controller.abort();
      if (failure === "replaced") f.registry().bind(parent.key, { ...parent, jamId: "replacement", busy: false, dropped: false });
      return [];
    };
    const result = await f.turn(f.edited, "bad", { signal: controller.signal, uploadFiles })
      .catch(error => [{ type: "error", error }]);
    assert.equal(result.at(-1).type, "error");
    assert.equal(f.registry().getResponse("bad"), undefined);
    assert.equal(f.registry().entries.size, 1);
    if (failure === "replaced") assert.equal(f.registry().get(parent.key).jamId, "replacement");
    else {
      assert.deepEqual(f.snapshot(), before);
      assert.equal(f.registry().getResponse("old"), parent);
    }
    assert.equal(parent.busy, false);
    assert.equal(f.calls.interrupt.some(c => c.jamId === parent.jamId), false);
    assert.equal(f.calls.send.length, 5);
  });
}

test("回退分支：旧分支过期后，保留的主支仍能接收可核对的历史整理", async () => {
  const f = await rewindFixture();
  await f.turn(f.edited, "new");
  f.registry().getResponse("new").lastUsed -= DEFAULT_THREAD_TTL_MS + 1;
  const before = f.calls.send.length;
  const input = [...f.old.slice(-2), f.reply, f.question("next")];
  await f.turn(input, "compact");
  assert.equal(f.registry().getResponse("new"), undefined);
  assert.equal(f.registry().getResponse("compact"), f.registry().getResponse("old"));
  assert.equal(f.calls.send.length, before + 1);
  assert.match(f.calls.send.at(-1).input.text, /next/u);
});

test("回退分支：只保留最近 16 个核对点，过早的编辑不能靠首问复用", async () => {
  const f = await rewindFixture(18);
  f.restart();
  const entry = f.registry().getResponse("old");
  assert.equal(entry.rewindPoints.length, 16);
  await assert.rejects(f.turn(f.edited, "too-old"), historyConflict);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.get.length, 0);
  assert.equal(entry.busy, false);
});

test("回退分支：损坏的核对点不能授权重建，完整前缀仍可正常复用", async () => {
  const f = await rewindFixture();
  f.snapshot().entries[0].rewindPoints[0].count = -1;
  f.restart();
  await assert.rejects(f.turn(f.edited, "invalid"), historyConflict);
  await f.turn([...f.old, f.reply, f.question("new")], "ok");
  assert.equal(f.registry().getResponse("ok"), f.registry().getResponse("old"));
  assert.equal(f.calls.create.length, 1);
});

test("回退分支：多支并存时缺少归属的摘要不能沿主支续发", async () => {
  const f = await rewindFixture();
  await f.turn(f.edited, "new");
  f.restart();
  const before = structuredClone(f.snapshot());
  await assert.rejects(f.turn([{ role: "assistant", content: "summary" }, f.question("more")], "bad"), { status: 400 });
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual([f.calls.send.length, f.calls.get.length], [5, 1]);
});

test("回退分支：分支后续问题也可回退，三支均按各自前缀续发", async () => {
  const f = await rewindFixture();
  await f.turn(f.edited, "new");
  const next = [...f.edited, f.reply, f.question("follow")];
  const nested = [...f.edited, f.reply, f.question("revised-follow")];
  await f.turn(next, "follow");
  f.restart();
  await f.turn(nested, "nested");
  f.restart();
  assert.equal(f.calls.create.length, 3);
  for (const [prefix, id] of [[f.old, "old"], [next, "follow"], [nested, "nested"]]) {
    await f.turn([...prefix, f.reply, f.question("advance")], "next-" + id);
    assert.equal(f.registry().getResponse("next-" + id), f.registry().getResponse(id));
  }
  assert.equal(new Set(f.calls.send.slice(-3).map(c => c.jamId)).size, 3);
});

test("回退分支：相同重发与并发等待不重复创建或发送，恢复后只交付新增内容", async () => {
  const f = await rewindFixture();
  const start = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const first = f.turn(f.edited, "new", { uploadFiles: async () => { ready.resolve(); await start.promise; return []; } });
  await ready.promise;
  const repeated = assert.rejects(f.turn(f.edited, "repeated"), { status: 400 });
  start.resolve();
  await Promise.all([first, repeated]);
  f.restart();
  await assert.rejects(f.turn(f.edited, "again"), { status: 400 });
  await f.turn([...f.edited, f.question("继续")], "more");
  assert.equal(f.calls.create.length, 2);
  assert.equal(f.calls.send.length, 6);
  assert.equal(f.calls.send.at(-1).input.text, "继续");
  assert.equal(f.registry().getResponse("more"), f.registry().getResponse("new"));
});

test("回退分支：重建按新输入全量准备附件，传输期间出现待办则停止", async () => {
  const f = await rewindFixture();
  const starts = [];
  let pending = false;
  f.options().toolBridge = { hasPending: () => pending };
  const uploadFiles = async start => {
    starts.push(start);
    pending = starts.length === 1;
    return [{ fileId: "prefix" }, { fileId: "edited" }];
  };
  await assert.rejects(f.turn(f.edited, "blocked", { uploadFiles }), { status: 503 });
  assert.equal(f.calls.create.length, 1);
  pending = false;
  await f.turn(f.edited, "new", { uploadFiles });
  assert.deepEqual(starts, [0, 0]);
  assert.deepEqual(f.calls.create[1].input.files.map(file => file.fileId), ["prefix", "edited"]);
  assert.equal(f.registry().getResponse("old").busy, false);
  assert.equal(f.registry().getResponse("blocked"), undefined);
});

for (const restart of [false, true]) {
  for (const mode of ["first", "last", "both", "shifted", "only", "rewind"]) {
    test(`续聊对账：${restart ? "重启" : "同进程"} ${mode} 不跳过历史编辑，纠正后只发一次新问题`, async () => {
      const f = derivedFixture();
      const run = { conversation: { sessionId: "declared" } };
      const history = mode === "only" ? [f.first] : f.history("original-tail");
      await f.turn(history, "base", run);
      if (restart) f.restart();
      const entry = f.registry().getResponse("base");
      const before = structuredClone(f.snapshot());
      const changed = history.map((message, i) => {
        if (message.role !== "user" || (mode === "last" && i === 0) || (mode === "first" && i > 0)) return message;
        return { ...message, content: "changed-" + i };
      });
      if (mode === "shifted") changed.unshift({ role: "developer", content: "shift" });
      const next = { role: "user", content: "new-question" };
      const edited = mode === "rewind" ? [f.first, f.reply, next] : [...changed, f.reply, next];
      await assert.rejects(f.turn(edited, "edited", run), { ...historyConflict, message: /(?:改写|回退|编辑).*工具可能已执行.*检查文件或进程状态/u });
      assert.deepEqual(f.snapshot(), before);
      assert.equal(f.registry().getResponse("edited"), undefined);
      assert.equal(f.registry().getResponse("base"), entry);
      assert.equal(entry.busy, false);
      assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.get.length, f.calls.interrupt.length], [1, 0, 0, 0]);
      await f.turn([...history, f.reply, next], "recovered", run);
      assert.equal(f.registry().getResponse("recovered"), entry);
      assert.deepEqual(f.calls.send.map(c => c.input.text), [next.content]);
    });
  }
}

for (const route of ["matched", "shifted", "previous", "delta", "derived", "system"]) {
  test(`续聊对账：${route} 只剩快照时不探测、不发送，保留响应引用`, async () => {
    const f = derivedFixture();
    const run = route === "derived" ? {} : { conversation: { sessionId: "snapshots" } };
    const history = f.history("main");
    await f.turn(history, "base", run);
    f.restart();
    const entry = f.registry().getResponse("base");
    entry.needsProbe = true;
    const extra = route === "previous" ? { reuseEntry: entry, deltaInput: true }
      : route === "delta" ? { conversationKey: entry.key, conversation: { conversationId: "snapshots" }, deltaInput: true } : run;
    const prefix = extra.deltaInput ? [] : [...history, f.reply];
    if (route === "shifted") prefix.splice(1, 0, { role: "system", content: "shift" });
    const tail = route === "system" ? [{ role: "developer", content: "updated" }]
      : route === "matched" ? [memorySnapshot] : [timeSnapshot, memorySnapshot];
    await assert.rejects(f.turn([...prefix, ...tail], "snapshot", extra), e => e.status === 400 && /快照|系统/u.test(e.message));
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.get.length, f.calls.interrupt.length], [1, 0, 0, 0]);
    assert.equal(f.registry().getResponse("base"), entry);
    assert.equal(f.registry().getResponse("snapshot"), undefined);
    assert.equal(entry.busy, false);
    assert.equal(entry.needsProbe, true);
  });
}

test("续聊对账：只移位系统消息时按原始下标发送问题、随附快照和新附件", async () => {
  const f = derivedFixture();
  const run = { conversation: { sessionId: "shift" } };
  const history = [{ role: "system", content: "start" }, ...f.history("past")];
  await f.turn(history, "base", run);
  f.restart();
  const question = { role: "user", content: "说明 MNEMON RUNTIME MEMORY SNAPSHOT 在示例中的含义" };
  const input = [f.first, { role: "developer", content: "shift" }, ...history.slice(2),
    { role: "system", content: "again" }, f.reply, question, timeSnapshot, memorySnapshot];
  const old = { fileId: "old" };
  const current = { fileId: "current" };
  await f.turn(input, "shifted", { ...run, fileEntries: [{ messageIndex: 3, file: old }, { messageIndex: 6, file: current }] });
  assert.deepEqual([f.calls.create.length, f.calls.get.length, f.calls.send.length], [1, 0, 1]);
  assert.equal(f.calls.send[0].input.text, [question, timeSnapshot, memorySnapshot].map(m => m.content).join("\n\n"));
  assert.deepEqual(f.calls.send[0].input.files, [current]);
  const entry = f.registry().getResponse("shifted");
  assert.equal(entry, f.registry().getResponse("base"));
  assert.equal(entry.sentCount, input.length);
  assert.equal(entry.prefixHash, hashMessages(input));
  assert.equal(entry.rotationHistoryComplete, false);
  assert.doesNotMatch(JSON.stringify(f.snapshot()), /MNEMON|past|same-first|msgDigests/u);
});

for (const shape of ["legacy", "malformed", "oversized"]) {
  test(`续聊对账：${shape} 快照不凭空认定编辑是压缩，原始前缀仍可复用`, async () => {
    const f = derivedFixture();
    const run = { conversation: { sessionId: "legacy" } };
    const history = f.history("old");
    await f.turn(history, "base", run);
    const saved = f.snapshot().entries[0];
    if (shape === "legacy") delete saved.sentHistory;
    else if (shape === "malformed") saved.sentHistory.hash = "invalid";
    else saved.sentHistory.count = saved.sentCount + 1;
    f.restart();
    const entry = f.registry().getResponse("base");
    assert.equal(entry.sentHistory, undefined);
    const next = { role: "user", content: "more" };
    await assert.rejects(f.turn([...f.history("changed"), f.reply, next], "bad", run), historyConflict);
    assert.equal(entry.busy, false);
    await f.turn([...history, f.reply, next], "good", run);
    assert.equal(f.registry().getResponse("good"), entry);
    assert.equal(entry.sentHistory.count, 5);
    assert.deepEqual(f.calls.send.map(c => c.input.text), ["more"]);
    assert.equal(f.calls.get.length, 0);
  });
}

for (const mode of ["first-only", "same-opening", "last-echo", "contiguous"]) {
  test(`续聊对账：重启后 ${mode} 疑似回退时不重投旧问题`, async () => {
    const f = derivedFixture();
    const run = { conversation: { sessionId: "deep" } };
    const second = { role: "user", content: "second" };
    const history = mode === "contiguous" ? [f.first, second] : [
      f.first, { role: "assistant", content: "prior" }, second, f.reply, { role: "user", content: "third" },
    ];
    await f.turn(history, "base", run);
    f.restart();
    const input = {
      "first-only": [f.first],
      "same-opening": history.slice(0, 3),
      "last-echo": [{ ...f.first, content: "changed" }, f.reply, second],
      contiguous: [f.first, { ...second, content: "changed" }],
    }[mode];
    await assert.rejects(f.turn(input, "rewound", run), historyConflict);
    assert.equal(f.registry().getResponse("base").busy, false);
    assert.equal(f.registry().getResponse("rewound"), undefined);
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.get.length], [1, 0, 0]);
  });
}

test("续聊对账：重启后系统消息等量移位，前缀原始长度相同也能找回增量", async () => {
  const f = derivedFixture();
  const run = { conversation: { sessionId: "move" } };
  const system = { role: "system", content: "moving" };
  const history = f.history("before");
  await f.turn([system, ...history], "base", run);
  f.restart();
  await f.turn([f.first, system, ...history.slice(1), f.reply, { role: "user", content: "after" }], "more", run);
  assert.deepEqual(f.calls.send.map(c => c.input.text), ["after"]);
  assert.equal(f.calls.get.length, 0);
});

for (const restart of [false, true]) {
  test(`续聊对账：${restart ? "重启" : "同进程"} 缩短历史同时改写首问不能只发末尾`, async () => {
    const f = derivedFixture();
    const run = { conversation: { sessionId: "mixed" } };
    const opening = { role: "assistant", content: "opening" };
    const old = [f.first, opening, { role: "user", content: "middle" }, f.reply, { role: "user", content: "last" }];
    await f.turn(old, "base", run);
    if (restart) f.restart();
    const entry = f.registry().getResponse("base");
    const next = { role: "user", content: "after" };
    await assert.rejects(f.turn([{ ...f.first, content: "edited" }, opening, next], "bad", run), historyConflict);
    assert.equal(entry.busy, false);
    assert.equal(f.registry().getResponse("bad"), undefined);
    assert.deepEqual([f.calls.create.length, f.calls.get.length, f.calls.send.length], [1, 0, 0]);
    await f.turn([old.at(-1), f.reply, next], "aligned", run);
    assert.equal(f.registry().getResponse("aligned"), entry);
    assert.deepEqual([f.calls.create.length, f.calls.get.length, f.calls.send.length], [1, 1, 1]);
    assert.match(f.calls.send[0].input.text, /after/u);
    assert.doesNotMatch(f.calls.send[0].input.text, /edited|last|middle/u);
  });
}

test("历史整理：明确回退到已发前缀时保留原映射，不能把旧问题再投递一次", async () => {
  const f = await probeFixture();
  f.app.getJam = async () => ({ status: "idle" });
  await collect(f.follow());
  const { prefixHash, sentCount } = f.entry;
  const messages = [{ role: "user", content: "first" }];
  await assert.rejects(collect(f.chat.stream(session, { model: "m", messages }, { conversationKey: f.key })),
    error => error.status === 400 && /回退/u.test(error.message));
  assert.deepEqual([f.entry.prefixHash, f.entry.sentCount], [prefixHash, sentCount]);
  assert.equal(f.entry.busy, false);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.send.length, 1);
});

test("派生隔离：客户端回传清洗后的可见答复时仍然复用", async () => {
  const f = derivedFixture();
  const visible = "final answer";
  const reply = JSON.stringify({ tool_calls: [{ name: "message_user", arguments: { state: "final", text: visible } }] });
  f.options().realtime = makeRealtime({ reply });
  const first = f.history("begin");
  await f.turn(first, "original");
  await f.turn([...first, { role: "assistant", content: visible }, { role: "user", content: "after" }], "more");
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.send[0].input.text, "after");
});

for (const count of [0, 16, 17]) {
  test(`历史整理：失配后尾部 ${count} 条用户消息，越界时不能丢弃映射并重发`, async () => {
    const f = await probeFixture();
    const messages = [
      { role: "assistant", content: "ok" },
      ...Array.from({ length: count }, (_, i) => ({ role: "user", content: "question-" + i })),
    ];
    let probes = 0;
    f.app.getJam = async () => { probes++; return { status: "idle" }; };
    const result = collect(f.chat.stream(session, { model: "m", messages }, { conversationKey: f.key }));
    if (count === 16) {
      await result;
      assert.equal(f.calls.create.length, 1);
      assert.equal(probes, 1);
      assert.equal(f.calls.send.length, 1);
      assert.match(f.calls.send[0].input.text, /question-0[\s\S]*question-15/u);
      assert.equal(f.entry.busy, false);
    } else {
      await assert.rejects(result, historyConflict);
      assert.equal(probes, 0);
      await f.checkRelease();
    }
  });
}

test("历史整理：用户正文提及摘要和快照不改变会话归属", async () => {
  const f = await probeFixture();
  f.app.getJam = async () => ({ status: "idle" });
  const text = "解释 /compact 和 MNEMON RUNTIME MEMORY SNAPSHOT 的区别，写一段摘要";
  const messages = [{ role: "assistant", content: "older" }, { role: "user", content: text }];
  const send = () => collect(f.chat.stream(session, { model: "m", messages }, { conversationKey: f.key }));
  await assert.rejects(send(), historyConflict);
  assert.equal(f.calls.send.length, 0);
  messages[0].content = "ok";
  await send();
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.send[0].jamId, f.entry.jamId);
  assert.ok(f.calls.send[0].input.text.includes(text));
  assert.doesNotMatch(f.calls.send[0].input.text, /已保留此前的完整上下文/u);
});

test("compaction 导致前缀失配且线程空闲时原地接续同一 jam（附上下文说明，不换线程）", async () => {
  const { app, calls } = makeApp();
  app.getJam = async (jwt, orgId, jamId) => ({ id: jamId, status: "idle" });
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "a2" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s-compact" } }));
  const request = prefix => collect(chat.stream(session, {
    model: "m",
    messages: [...prefix, { role: "user", content: "brand-new-after-compact" }],
  }, { modelId: "m", conversation: { sessionId: "s-compact" } }));
  // 用户正文中的 [summary] 不足以证明前文可以忽略，保留原映射供核对后续聊。
  await assert.rejects(request([
    { role: "user", content: "[summary] 此前对话已摘要压缩" },
    { role: "assistant", content: "明白" },
  ]), historyConflict);
  await request([{ role: "user", content: "q2" }, { role: "assistant", content: "a2" }]);
  assert.equal(calls.create.length, 1, "compaction 失配不再新建 jam 重发全历史");
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.ok(calls.send[0].input.text.includes("brand-new-after-compact"));
  assert.doesNotMatch(calls.send[0].input.text, /q2|a2|summary/u);
  assert.ok(calls.send[0].input.text.includes("已压缩或整理"));
});

test("compaction 对账：末尾整块 user 消息（真实问题 + 时间/记忆快照）都要发给 Capy，不能只取最后一条快照", async () => {
  const { app, calls } = makeApp();
  app.getJam = async (jwt, orgId, jamId) => ({ id: jamId, status: "idle" });
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "a2" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s-compact-snap" } }));
  const request = prefix => collect(chat.stream(session, {
    model: "m",
    messages: [
      ...prefix,
      { role: "user", content: "bcdp浏览器可以正常使用吗" },
      { role: "user", content: "<system-reminder>\nTime sampled while preparing turn 2, step 1 …" },
      { role: "user", content: "MNEMON RUNTIME MEMORY SNAPSHOT\nUSER.md (user profile) …" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s-compact-snap" } }));
  await assert.rejects(request([
    { role: "user", content: "[summary] 此前对话已摘要压缩" },
    { role: "assistant", content: "明白" },
  ]), historyConflict);
  await request([{ role: "user", content: "q2" }, { role: "assistant", content: "a2" }]);
  assert.equal(calls.create.length, 1, "仍原地复用同一 jam");
  assert.equal(calls.send.length, 1);
  const text = calls.send[0].input.text;
  assert.ok(text.includes("已压缩或整理"), "保留压缩接续说明");
  assert.ok(text.includes("bcdp浏览器可以正常使用吗"), "真实用户问题不能被末尾快照挤掉");
  assert.ok(text.includes("Time sampled while preparing turn 2"), "时间快照随该回合一起发送");
  assert.ok(text.includes("MNEMON RUNTIME MEMORY SNAPSHOT"), "记忆快照随该回合一起发送");
});

test("ChatUseCase：clientWorkDir 提示在新建与复用线程的提示词里都说明真实工作目录", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  const dir = "D:\\Development\\DSH";
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { sessionId: "s-cwddir" }, clientWorkDir: dir }));
  const created = calls.create[0].input.message;
  assert.ok(created.includes("工作目录说明"), "新线程提示词带工作目录说明");
  assert.ok(created.includes(dir), "说明里写出真实的 DSH 客户端目录");
  assert.match(created, /临时 worktree 根目录/u);
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "second" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s-cwddir" }, clientWorkDir: dir }));
  const sent = calls.send[0].input.text;
  assert.ok(sent.includes("second"));
  assert.ok(sent.includes("工作目录说明"), "复用线程的增量提示也带工作目录说明");
  assert.ok(sent.includes(dir));
});

test("ChatUseCase：lead 与子代理、嵌套子代理各自复用独立线程", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  const run = (conversation) => ({ modelId: "m", conversation });
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "lead" }] }, run({ sessionId: "s1" })));
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "sub1" }] }, run({ sessionId: "s1", subagentId: "sub1" })));
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "sub2" }] }, run({ sessionId: "s1", subagentId: "sub2" })));
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "nested" }] }, run({ sessionId: "s1", subagentId: "sub1", parentSubagentId: "sub1" })));
  assert.equal(calls.create.length, 4);
  assert.equal(calls.send.length, 0);

  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "sub1" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "sub1 again" },
    ],
  }, run({ sessionId: "s1", subagentId: "sub1" })));
  assert.equal(calls.create.length, 4);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1_2");
  assert.match(calls.send[0].input.text, /sub1 again/);
});

test("ChatUseCase：previous_response_id 复用同一线程并绑定新响应 id", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { sessionId: "s1" }, responseId: "resp_1" }));
  const entry = conversations.getResponse("resp_1");
  assert.ok(entry);
  assert.equal(entry.jamId, "jam_1");

  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "second" }],
  }, { modelId: "m", conversation: { sessionId: "s1" }, reuseEntry: entry, responseId: "resp_2" }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.match(calls.send[0].input.text, /second/);
  assert.equal(conversations.getResponse("resp_2"), entry);
});

test("ChatUseCase：复用线程时实时流失败不回退公共 SSE，保留映射并在重试时复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const okRealtime = makeRealtime();
  const { chat } = makeChat({ app, realtime: okRealtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  assert.ok(conversations.get(key));

  const failing = makeRealtime({ fail: true });
  const { chat: failingChat, publicApi } = makeChat({ app, realtime: failing, conversations });
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "again" },
  ];
  const events = await collect(failingChat.stream(session, {
    model: "m",
    messages,
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(events[0].type, "error");
  assert.equal(publicApi.calls, 0);
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);
  assert.equal(kept.sentCount, 1);
  assert.equal(calls.create.length, 1);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, {
    model: "m",
    messages,
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 2);
  assert.equal(calls.send[1].jamId, "jam_1");
  assert.match(calls.send[1].input.text, /again/u);
  assert.equal(conversations.get(key).needsProbe, false);
  assert.equal(conversations.get(key).sentCount, 3);
});

test("ChatUseCase：sendMessage 404 时回退新建线程", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  app.sendMessage = async () => {
    throw new CapyError("upstream_error", "thread missing", { status: 404 });
  };
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
});

test("ChatUseCase：中途带附件仍复用线程并把 files 传给 sendMessage", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 1);

  const files = [{ fileId: "f1", name: "a.png", mediaType: "image/png", sizeBytes: 4 }];
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "看图 [图片: a.png]" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" }, files }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.deepEqual(calls.send[0].input.files, files);
  assert.match(calls.send[0].input.text, /看图/u);
  assert.match(calls.send[0].input.text, /\[图片: a\.png\]/u);
});

test("ChatUseCase：previous_response_id 带附件仍复用线程并发送 files", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { sessionId: "s1" }, responseId: "resp_1" }));
  const entry = conversations.getResponse("resp_1");
  assert.ok(entry);

  const files = [{ fileId: "f2", name: "b.pdf", mediaType: "application/pdf", sizeBytes: 8 }];
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "看附件 [附件: b.pdf]" }],
  }, { modelId: "m", conversation: { sessionId: "s1" }, reuseEntry: entry, deltaInput: true, responseId: "resp_2", files }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.deepEqual(calls.send[0].input.files, files);
  assert.match(calls.send[0].input.text, /看附件/u);
});

test("ChatUseCase：Responses conversation id 的 deltaInput 只发送新输入", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "second" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.match(calls.send[0].input.text, /second/);
  assert.doesNotMatch(calls.send[0].input.text, /first/);
});

test("ChatUseCase：sendMessage 非可复用错误会释放 busy 占用并保留映射待重试", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  app.sendMessage = async () => {
    throw new CapyError("upstream_error", "boom", { status: 500 });
  };
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } })), /boom/u);
  assert.equal(calls.create.length, 1);
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.busy, false);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);
  assert.equal(kept.sentCount, 1);
});

test("ChatUseCase：工具调用提前关闭流后仍保留线程映射，下一次带工具结果复用", async () => {
  const { app, calls } = makeApp();
  const toolRealtime = {
    async* stream() {
      yield { type: "delta", text: JSON.stringify({ tool_calls: [{ name: "weather", arguments: { city: "x" } }] }) };
    },
  };
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat, publicApi } = makeChat({ app, realtime: toolRealtime, conversations });
  const run = { modelId: "m", conversation: { sessionId: "s1" } };
  const events = chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "weather?" }],
    tools: [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }],
  }, run);
  const sniffed = await sniffToolPrefix(events, ["weather"]);
  assert.equal(sniffed.kind, "tool");
  assert.deepEqual(sniffed.calls, [{ id: "call_turn_0", name: "weather", arguments: JSON.stringify({ city: "x" }) }]);
  assert.equal(run.toolCallDetected, true);
  assert.equal(publicApi.calls, 0);
  const [call] = sniffed.calls;
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  const entry = conversations.get(key);
  assert.ok(entry);
  assert.equal(entry.jamId, "jam_1");
  assert.equal(entry.needsProbe, true);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.interrupt.length, 1);

  app.getJam = async () => ({ id: "jam_1", status: "idle" });
  const okRealtime = makeRealtime();
  const { chat: nextChat } = makeChat({ app, realtime: okRealtime, conversations });
  await collect(nextChat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "weather?" },
      { role: "assistant", content: "", toolCalls: sniffed.calls },
      { role: "tool", toolCallId: call.id, name: call.name, content: "晴" },
    ],
    tools: [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.ok(calls.send[0].input.text.includes(`[tool 结果] tool_call_id=${call.id}：晴`));
});

test("ChatUseCase：从带工具切到无工具时新建线程，避免沿用旧工具提示", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  const tools = [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }];
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "weather?" }],
    tools,
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "weather?" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "no tools now" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
});

test("ConversationRegistry：bind 替换旧条目后，旧请求不能覆盖或删除新绑定", async () => {
  const registry = new ConversationRegistry({ now: () => 1_000 });
  const first = await registry.acquire("k");
  const second = await registry.acquire("k", { waitMs: 0 });
  assert.equal(second.busy, true);
  assert.equal(first.entry.generation, 0);
  const bound = registry.bind("k", { jamId: "jam_new" });
  assert.equal(bound.generation, 1);
  assert.equal(first.entry.dropped, true);
  assert.equal(registry.bindIfCurrent("k", first.entry, { jamId: "jam_old" }), false);
  assert.equal(registry.get("k").jamId, "jam_new");
  assert.equal(registry.dropIfCurrent("k", first.entry), false);
  assert.equal(registry.get("k").jamId, "jam_new");
  const next = registry.bind("k", { jamId: "jam_next" });
  assert.equal(next.generation, 2);
  assert.equal(registry.bindIfCurrent("k", bound, { jamId: "jam_old" }), false);
  assert.equal(registry.get("k").jamId, "jam_next");
  assert.equal(registry.dropIfCurrent("k", next), true);
  assert.equal(registry.get("k"), undefined);
});

test("ChatUseCase：waitForIdle 同时检查 status 与 runStatus，jamFailure 识别 runStatus=failed", async () => {
  const { app } = makeApp();
  let calls = 0;
  app.getJam = async () => {
    calls += 1;
    return calls === 1
      ? { id: "jam_1", status: "idle", runStatus: "running" }
      : { id: "jam_1", status: "idle", runStatus: "idle" };
  };
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: new ConversationRegistry() });
  assert.equal(await chat.waitForIdle("jwt", "org_1", "jam_1"), true);
  assert.equal(calls, 2);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  app.getJamEvents = async () => [{ kind: "error", payload: { code: "rate_limited", message: "slow" } }];
  const failure = await chat.jamFailure("jwt", "org_1", "jam_1");
  assert.equal(failure.kind, "rate_limited");
  assert.equal(await chat.waitForIdle("jwt", "org_1", "jam_1"), false);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "waiting" });
  assert.equal(await chat.waitForIdle("jwt", "org_1", "jam_1"), false);

  app.getJam = async () => ({ id: "jam_1", status: "done", runStatus: "done" });
  assert.equal(await chat.waitForIdle("jwt", "org_1", "jam_1"), true);
});

test("ChatUseCase：realtime 不可用时不复用线程", async () => {
  const { app, calls } = makeApp();
  const base = makeRealtime();
  const realtime = { ...base, isAvailable: () => false };
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
});

test("ChatUseCase：previous_response_id 线程忙时返回可重试错误，不新建线程", async () => {
  const { app, calls } = makeApp();
  const entry = {
    key: "k",
    jamId: "jam_old",
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    sentCount: 0,
    prefixHash: "",
    toolHash: "",
    lastUsed: 1_700_000_000_000,
  };
  const conversations = {
    async acquire() { return { entry, busy: true, release: () => {} }; },
    get() { return undefined; },
    bind() { return entry; },
    bindIfCurrent() { return false; },
    dropIfCurrent() { return false; },
    bindResponse() {},
  };
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", reuseEntry: entry, deltaInput: true, responseId: "resp_1" })), (error) => {
    assert.equal(error.kind, "upstream_unavailable");
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(calls.send.length, 0);
  assert.equal(calls.create.length, 0);
});

test("ChatUseCase：previous_response_id 线程失败时复用同一线程重试，不新建线程", async () => {
  const { app, calls } = makeApp();
  const registry = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const entry = registry.bind("k", {
    jamId: "jam_old",
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    sentCount: 0,
    prefixHash: "",
    toolHash: "",
    needsProbe: true,
    lastUsed: 1_700_000_000_000,
  });
  app.getJam = async () => ({ id: "jam_old", status: "idle", runStatus: "failed" });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: registry });
  const events = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", reuseEntry: entry, deltaInput: true, responseId: "resp_1" }));
  assert.deepEqual(events, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_old");
  assert.equal(calls.create.length, 0);
  assert.equal(registry.get("k"), entry);
  assert.equal(registry.getResponse("resp_1"), entry);
});

test("ChatUseCase：首次请求中途失败后保留映射，重试复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  let attempts = 0;
  const realtime = {
    async* stream() {
      attempts += 1;
      if (attempts === 1) {
        yield { type: "error", error: new CapyError("upstream_error", "boom") };
        return;
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const { chat } = makeChat({ app, realtime, conversations });
  const messages = [{ role: "user", content: "hi" }];
  const first = await collect(chat.stream(session, { model: "m", messages }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(first[0].type, "error");
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);
  assert.equal(kept.sentCount, 0);
  assert.equal(calls.create.length, 1);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, { model: "m", messages }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.equal(calls.send[0].input.text, "hi");
  assert.equal(conversations.get(key).sentCount, 1);
});

test("ChatUseCase：同会话并发请求占用时返回 503，不新建线程", async () => {
  const { app, calls } = makeApp();
  const conversations = {
    async acquire() { return { entry: { jamId: "jam_1" }, busy: true, release: () => {} }; },
    get() { return undefined; },
    bind() { throw new Error("should not bind"); },
    bindIfCurrent() { return false; },
    dropIfCurrent() { return false; },
    bindResponse() {},
    drop() { throw new Error("should not drop"); },
  };
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } })), (error) => {
    assert.equal(error.kind, "upstream_unavailable");
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(calls.create.length, 0);
  assert.equal(calls.send.length, 0);
});

test("ChatUseCase：拒绝重复输入，核对答复后同文追问仍复用原线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  const messages = [{ role: "user", content: "hi" }];
  await collect(chat.stream(session, { model: "m", messages }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 1);
  const send = messages => collect(chat.stream(session, { model: "m", messages }, { modelId: "m", conversation: { sessionId: "s1" } }));
  await assert.rejects(send(messages), { status: 400, message: /相同输入/ });
  assert.equal(calls.send.length, 0);
  await send([...messages, { role: "assistant", content: "ok" }, ...messages]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.equal(calls.send[0].input.text, "hi");
});

test("ChatUseCase：threadState 区分 idle/failed/waiting/missing", async () => {
  const { app } = makeApp();
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: new ConversationRegistry() });
  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "idle" });
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1"), "idle");
  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1"), "failed");
  app.getJam = async () => ({ id: "jam_1", status: "waiting", runStatus: "idle" });
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1"), "waiting");
  app.getJam = async () => { throw new CapyError("upstream_error", "missing", { status: 502, detail: "missing" }); };
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1"), "missing");
});

test("ChatUseCase：threadState 对 waiting+ask=null 且工具桥已断开自动中断并视为可复用", async (t) => {
  const { app, calls } = makeApp();
  const events = [];
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: new ConversationRegistry() });
  const registry = chat.options.conversations;
  registry.bind("waiting", { jamId: "jam_1" });
  const lease = await registry.acquire("waiting");
  t.after(lease.release);
  chat.options.logger = { event: (name, payload) => events.push({ name, payload }) };
  app.getJam = async () => ({ id: "jam_1", status: "waiting", runStatus: "waiting", ask: null });
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1", undefined, undefined, { lease }), "idle");
  assert.deepEqual(calls.interrupt.map((item) => item.jamId), ["jam_1"], "应主动中断一次 waiting 线程");
  assert.ok(events.some((item) => item.name === "waiting_auto_interrupt" && item.payload.jamId === "jam_1" && item.payload.ok === true));

  // ask 为对象：真的在等人工（额度/桌面确认等），保持 waiting，不自动中断。
  calls.interrupt.length = 0;
  app.getJam = async () => ({ id: "jam_1", status: "waiting", runStatus: "waiting", ask: { kind: "credits", text: "额度不足" } });
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1", undefined, undefined, { lease }), "waiting");
  assert.equal(calls.interrupt.length, 0);

  // ask 缺省（undefined）：状态未知，保守保持 waiting，不自动中断。
  app.getJam = async () => ({ id: "jam_1", status: "waiting", runStatus: "waiting" });
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1", undefined, undefined, { lease }), "waiting");
  assert.equal(calls.interrupt.length, 0);
});

test("ChatUseCase：工具桥仍在时 waiting+ask=null 不自动中断；中断失败保持 waiting", async (t) => {
  const { app, calls } = makeApp();
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: new ConversationRegistry() });
  const registry = chat.options.conversations;
  registry.bind("waiting", { jamId: "jam_1" });
  const lease = await registry.acquire("waiting");
  t.after(lease.release);
  app.getJam = async () => ({ id: "jam_1", status: "waiting", runStatus: "waiting", ask: null });
  chat.options.toolBridge = { contextOf: (jamId) => (jamId === "jam_1" ? { closed: false } : null) };
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1", undefined, undefined, { lease }), "waiting");
  assert.equal(calls.interrupt.length, 0, "工具桥还活着时后台操作可能自行完成，不抢中断");

  chat.options.toolBridge = undefined;
  app.interruptJam = async () => { throw new Error("interrupt failed"); };
  assert.equal(await chat.threadState("jwt", "org_1", "jam_1", undefined, undefined, { lease }), "waiting");
});

test("ChatUseCase：复用探测遇到 waiting+ask=null 自动中断后继续复用同一 jam，不再 503", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s-waiting-recover" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s-waiting-recover" },
    messages: [],
  });
  conversations.get(key).needsProbe = true;
  app.getJam = async () => ({ id: "jam_1", status: "waiting", runStatus: "waiting", ask: null });
  const events = await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "继续" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s-waiting-recover" } }));
  assert.equal(calls.create.length, 1, "不应因自动等待而重开 jam");
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.equal(calls.interrupt.length, 1);
  assert.equal(calls.interrupt[0].jamId, "jam_1");
  assert.ok(events.some((event) => event.type === "done"), "复用后应正常完成本次流");
});

test("ChatUseCase：context warn 默认仅记录，不触发 jam 轮换", async () => {
  const { app, calls } = makeApp();
  app.getJam = async (jwt, orgId, jamId) => ({ id: jamId, status: "idle", runStatus: "idle" });
  app.getContextUsage = async () => ({ usedTokens: 850, windowTokens: 1000, compactAtTokens: 900 });
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  chat.options.contextWarnRatio = 0.8;
  const events = [];
  chat.options.logger = { event: (name, payload) => events.push({ name, payload }) };
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }] }, { modelId: "m", conversation: { sessionId: "s-warn-only" } }));
  await collect(chat.stream(session, { model: "m", messages: [
    { role: "user", content: "hi" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "继续" },
  ] }, { modelId: "m", conversation: { sessionId: "s-warn-only" } }));
  assert.equal(calls.create.length, 1, "默认 warn 不能触发换 jam");
  assert.ok(events.some((item) => item.name === "context_usage_warning" && item.payload.usedTokens === 850));
});

test("ChatUseCase：达到显式 contextRotateTokens 且线程空闲时创建新 jam 后切换映射", async () => {
  const { app, calls } = makeApp();
  app.getJam = async (jwt, orgId, jamId) => ({ id: jamId, status: "idle", runStatus: "idle" });
  app.getContextUsage = async () => ({ usedTokens: 950, windowTokens: 1000, compactAtTokens: 800 });
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  chat.options.contextRotateTokens = 900;
  const first = [{ role: "user", content: "hi" }];
  await collect(chat.stream(session, { model: "m", messages: first }, { modelId: "m", conversation: { sessionId: "s-rotate" } }));
  const second = [
    ...first,
    { role: "assistant", content: "ok" },
    { role: "user", content: "继续" },
  ];
  await collect(chat.stream(session, { model: "m", messages: second }, { modelId: "m", conversation: { sessionId: "s-rotate" } }));
  assert.equal(calls.create.length, 2, "超过显式轮换阈值应创建新 jam");
  assert.notEqual(calls.create[0].input.jamId, calls.create[1].input.jamId);
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s-rotate" },
    messages: [],
  });
  assert.equal(conversations.get(key).jamId, "jam_1_2", "新 jam 成功后才切换持久映射");
});

test("ChatUseCase：有挂起工具时不因 contextRotateTokens 轮换 jam", async () => {
  const { app, calls } = makeApp();
  app.getJam = async (jwt, orgId, jamId) => ({ id: jamId, status: "idle", runStatus: "idle" });
  app.getContextUsage = async () => ({ usedTokens: 950, windowTokens: 1000, compactAtTokens: 800 });
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  chat.options.contextRotateTokens = 900;
  chat.options.toolBridge = { pendingFor: () => [{ callId: "call_pending" }] };
  await collect(chat.stream(session, { model: "m", messages: [{ role: "user", content: "hi" }] }, { modelId: "m", conversation: { sessionId: "s-no-rotate" } }));
  await collect(chat.stream(session, { model: "m", messages: [
    { role: "user", content: "hi" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "继续" },
  ] }, { modelId: "m", conversation: { sessionId: "s-no-rotate" } }));
  assert.equal(calls.create.length, 1, "挂起工具存在时应继续使用原 jam");
});

test("ChatUseCase：线程探测为忙时返回 503 且保留映射，不新建线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  conversations.get(key).needsProbe = true;
  chat.threadState = async () => "busy";
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } })), (error) => {
    assert.equal(error.kind, "upstream_unavailable");
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 0);
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.busy, false);
});

test("ChatUseCase：线程探测为 missing 时丢弃映射并新建线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  conversations.get(key).needsProbe = true;
  app.getJam = async () => { throw new CapyError("upstream_error", "missing", { status: 502, detail: "missing" }); };
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 2);
  assert.equal(calls.send.length, 0);
  assert.equal(conversations.get(key).jamId, "jam_1_2");
});

test("ChatUseCase：previous_response_id 线程不存在时丢弃并返回 400", async () => {
  const { app, calls } = makeApp();
  const registry = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const entry = registry.bind("k", {
    jamId: "jam_old",
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    sentCount: 0,
    prefixHash: "",
    toolHash: "",
    needsProbe: true,
    lastUsed: 1_700_000_000_000,
  });
  app.getJam = async () => { throw new CapyError("upstream_error", "missing", { status: 502, detail: "missing" }); };
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations: registry });
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", reuseEntry: entry, deltaInput: true, responseId: "resp_1" })), (error) => {
    assert.equal(error.kind, "invalid_request");
    assert.equal(error.status, 400);
    return true;
  });
  assert.equal(calls.send.length, 0);
  assert.equal(calls.create.length, 0);
  assert.equal(registry.get("k"), undefined);
});

test("ChatUseCase：Responses conversation 线程失败时复用同一线程重试", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime: makeRealtime(), conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { conversationId: "conv_1" },
    messages: [],
  });
  conversations.get(key).needsProbe = true;
  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "second" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.match(calls.send[0].input.text, /second/u);
});

test("ChatUseCase：Responses 首次请求失败不绑定响应 id，重试复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  let attempts = 0;
  const realtime = {
    async* stream() {
      attempts += 1;
      if (attempts === 1) {
        yield { type: "error", error: new CapyError("upstream_error", "boom") };
        return;
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const { chat } = makeChat({ app, realtime, conversations });
  const first = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true, responseId: "resp_1" }));
  assert.equal(first[0].type, "error");
  assert.equal(conversations.getResponse("resp_1"), undefined);
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { conversationId: "conv_1" },
    messages: [],
  });
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "first" }],
  }, { modelId: "m", conversation: { conversationId: "conv_1" }, deltaInput: true, responseId: "resp_2" }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
  assert.equal(conversations.getResponse("resp_2"), kept);
});

test("ChatUseCase：复用线程时模型 404 不当作线程丢失，保留映射待重试", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  app.sendMessage = async (jwt, orgId, jamId, input) => {
    calls.send.push({ jamId, input });
    throw new CapyError("model_not_found", "Capy 不认识模型", { status: 404 });
  };
  await assert.rejects(() => collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } })), /不认识模型/u);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);
});

test("ChatUseCase：原生工具通知超限后保留映射，重试复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  let attempts = 0;
  const realtime = {
    async* stream() {
      attempts += 1;
      if (attempts === 1) {
        for (let i = 0; i < 6; i += 1)
          yield { type: "native_tool", name: "execute", input: {} };
        yield { type: "done" };
        return;
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const { chat } = makeChat({ app, realtime, conversations });
  const tools = [{ type: "function", function: { name: "execute", parameters: { type: "object" } } }];
  const messages = [{ role: "user", content: "hi" }];
  const first = await collect(chat.stream(session, { model: "m", messages, tools }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(first[0].type, "error");
  assert.match(first[0].error.message, /Capy 内置工具通知累计 6 次.+最后一项为 execute.+同名通知 6 次/u);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.interrupt.length, 1);
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, { model: "m", messages, tools }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
});

test("ChatUseCase：原生工具后流报错保留映射，重试复用同一线程", async () => {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  let attempts = 0;
  const realtime = {
    async* stream() {
      attempts += 1;
      if (attempts === 1) {
        yield { type: "native_tool", name: "wait", input: { ids: ["op:1"] } };
        yield { type: "error", error: new CapyError("upstream_unavailable", "流中断") };
        return;
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const { chat } = makeChat({ app, realtime, conversations });
  const tools = [{ type: "function", function: { name: "execute", parameters: { type: "object" } } }];
  const messages = [{ role: "user", content: "hi" }];
  const first = await collect(chat.stream(session, { model: "m", messages, tools }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(first[0].type, "error");
  assert.match(first[0].error.message, /流中断/u);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.interrupt.length, 1);
  const key = conversationKeyOf({
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { sessionId: "s1" },
    messages: [],
  });
  const kept = conversations.get(key);
  assert.ok(kept);
  assert.equal(kept.jamId, "jam_1");
  assert.equal(kept.needsProbe, true);

  app.getJam = async () => ({ id: "jam_1", status: "idle", runStatus: "failed" });
  const retry = await collect(chat.stream(session, { model: "m", messages, tools }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.deepEqual(retry, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].jamId, "jam_1");
});

for (const explicit of [false, true]) {
  test(`延迟上传：${explicit ? "声明" : "派生"}会话重启并移动系统消息后仍按原始下标筛选`, async () => {
    const f = derivedFixture();
    const ranges = [];
    const attachments = [{ fileId: "first-image" }, { fileId: "last-image" }];
    const run = {
      ...explicit ? { conversationKey: "saved" } : {},
      uploadFiles: async start => {
        ranges.push(start);
        return [attachments[ranges.length - 1]];
      },
    };
    const history = f.history("看图 [图片: first.png]");
    await f.turn(history, "base", run);
    f.restart();
    await f.turn([{ role: "system", content: "changed" }, ...history, f.reply,
      { role: "user", content: "比较 [图片: last.png]" }], "next", run);
    assert.deepEqual(ranges, [0, 4]);
    assert.deepEqual(f.calls.create[0].input.files, [attachments[0]]);
    assert.deepEqual(f.calls.send[0].input.files, [attachments[1]]);
    assert.equal(f.calls.create.length, 1);
    assert.equal(f.calls.send.length, 1);
    assert.doesNotMatch(JSON.stringify(f.snapshot()), /first-image|last-image|first\.png|last\.png/u);
  });
}

test("延迟上传：有附件时即使轮换阈值已到也不轮换", async () => {
  const f = await rotationFixture();
  const file = { fileId: "new" };
  await collect(f.turn(f.history, { uploadFiles: async () => [file] }));
  assert.deepEqual(f.calls.send[0].input.files, [file]);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.entry.rotationHistoryComplete, false);
  assert.equal(f.rotations().at(-1).payload.reason, "incomplete_history");
  await f.checkOld();
});

test("延迟上传：慢上传跨过会话凭据缓存期限时，在发送前重新取用有效会话", async () => {
  const f = await probeFixture();
  f.entry.needsProbe = false;
  let elapsed = 0;
  let reads = 0;
  f.chat.options.clock.now = () => 1_700_000_000_000 + elapsed;
  const original = f.app.sessionJwt;
  f.app.sessionJwt = async (...args) => { reads++; return original(...args); };
  const file = { fileId: "large" };
  await collect(f.follow("history", { uploadFiles: async () => {
    elapsed = 60_000;
    return [file];
  } }));
  assert.equal(reads, 1);
  assert.equal(f.calls.send.length, 1);
  assert.deepEqual(f.calls.send[0].input.files, [file]);
  assert.equal(f.calls.get.length, 0);
});

for (const change of ["replace", "pending", "abort"]) {
  test(`延迟上传：上传期间发生 ${change}，旧请求不改写会话、不投递或中断`, async () => {
    const f = await probeFixture();
    f.entry.needsProbe = false;
    const controller = new AbortController();
    let pending = false;
    f.chat.options.toolBridge = { pendingFor: () => [], hasPending: () => pending };
    const saved = f.entry.prefixHash;
    const uploadFiles = async () => {
      assert.equal((await f.conversations.acquire(f.key)).busy, true);
      if (change === "replace") f.conversations.bind(f.key, { jamId: "replacement" });
      if (change === "pending") pending = true;
      if (change === "abort") controller.abort();
      return [{ fileId: "late" }];
    };
    await assert.rejects(collect(f.follow("history", { uploadFiles, signal: controller.signal })),
      change === "abort" ? { name: "AbortError" } : { status: change === "pending" ? 503 : 400 });
    assert.equal(f.entry.prefixHash, saved);
    assert.equal(f.entry.needsProbe, false);
    assert.equal(f.conversations.get(f.key).jamId, change === "replace" ? "replacement" : f.entry.jamId);
    assert.equal(f.conversations.get(f.key).busy, false);
    assert.deepEqual([f.calls.create.length, f.calls.send.length, f.calls.interrupt.length], [1, 0, 0]);
  });
}

for (const route of ["probe", "send"]) {
  test(`延迟上传：${route} 返回带文件错误标签的 404 不触发整段重建`, async () => {
    const f = await probeFixture();
    f.entry.needsProbe = route === "probe";
    const failure = new CapyError("upstream_error", "file unavailable", { status: 404, detail: "capy/FileNotFound" });
    f.app[route === "probe" ? "getJam" : "sendMessage"] = async () => { throw failure; };
    const ranges = [];
    await assert.rejects(collect(f.follow("history", { uploadFiles: async start => {
      ranges.push(start);
      return [];
    } })), error => error === failure);
    assert.deepEqual(ranges, route === "probe" ? [] : [1]);
    assert.equal(f.conversations.getResponse("previous"), f.entry);
    await f.checkRelease();
  });
}

test("延迟上传：流式准备后立即关闭，在发送前解锁并保留原响应引用", async () => {
  const f = await probeFixture();
  f.entry.needsProbe = false;
  const events = await f.chat.openAttachmentStream(session, { model: "m", messages: [
    { role: "user", content: "first" }, { role: "assistant", content: "ok" }, { role: "user", content: "new" },
  ] }, { conversationKey: f.key, uploadFiles: async () => [{ fileId: "new" }] });
  assert.equal(f.entry.busy, true);
  await events.return();
  assert.equal(f.conversations.getResponse("previous"), f.entry);
  await f.checkRelease();
});

test("附件按消息归属投递：新建线程发送全部附件，复用线程只发送本轮新增消息的附件", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  const oldFile = { fileId: "f_old", name: "old.png", mediaType: "image/png", sizeBytes: 4 };
  const newFile = { fileId: "f_new", name: "new.png", mediaType: "image/png", sizeBytes: 5 };
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi [图片: old.png]" }],
  }, {
    modelId: "m",
    conversation: { sessionId: "s1" },
    fileEntries: [{ messageIndex: 0, file: oldFile }],
  }));
  assert.equal(calls.create.length, 1);
  assert.deepEqual(calls.create[0].input.files, [oldFile], "新线程首条消息要带上全部附件");

  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi [图片: old.png]" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again [图片: new.png]" },
    ],
  }, {
    modelId: "m",
    conversation: { sessionId: "s1" },
    fileEntries: [{ messageIndex: 0, file: oldFile }, { messageIndex: 2, file: newFile }],
  }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.deepEqual(calls.send[0].input.files, [newFile], "复用线程只应投递本轮新增消息的附件");
});

test("附件按消息归属投递：复用线程本轮没有新附件时不传 files", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  const oldFile = { fileId: "f_old", name: "old.png", mediaType: "image/png", sizeBytes: 4 };
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi [图片: old.png]" }],
  }, { modelId: "m", conversation: { sessionId: "s1" }, fileEntries: [{ messageIndex: 0, file: oldFile }] }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi [图片: old.png]" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "just text" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" }, fileEntries: [{ messageIndex: 0, file: oldFile }] }));
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].input.files, undefined);
});

test("ChatUseCase：复用线程的新用户消息直接发原文，不再带 assistant 回声与列表包装", async () => {
  const { app, calls } = makeApp();
  const realtime = makeRealtime({ reply: "上一轮很长的回答…" });
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, realtime, conversations });
  await collect(chat.stream(session, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  await collect(chat.stream(session, {
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "上一轮很长的回答…" },
      { role: "user", content: "again" },
    ],
  }, { modelId: "m", conversation: { sessionId: "s1" } }));
  assert.equal(calls.create.length, 1);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].input.text, "again");
  assert.doesNotMatch(calls.send[0].input.text, /上一轮|\[user\]|发起了工具调用|CAPY/);
});

// 先通过真实 stream 绑定会话，避免手工拼装前缀、响应引用与持锁状态。
async function probeFixture() {
  const { app, calls } = makeApp();
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const { chat } = makeChat({ app, conversations, realtime: makeRealtime() });
  const key = "probe-key";
  const first = { role: "user", content: "first" };
  const next = { role: "user", content: "next" };
  const run = { modelId: "m", conversationKey: key };
  await collect(chat.stream(session, { model: "m", messages: [first] }, { ...run, responseId: "previous" }));
  const entry = conversations.getResponse("previous");
  assert.ok(entry && entry === conversations.get(key));
  entry.needsProbe = true;
  function follow(route = "history", extra = {}) {
    const messages = route === "history" ? [first, { role: "assistant", content: "ok" }, next]
      : route === "rewrite" ? [{ role: "user", content: "edited" }, next] : [next];
    const options = route === "previous" ? { reuseEntry: entry, deltaInput: true }
      : route === "delta" ? { conversation: { conversationId: key }, deltaInput: true } : {};
    return chat.stream(session, { model: "m", messages }, { ...run, ...options, ...extra });
  }
  async function checkRelease() {
    const lock = await conversations.acquire(key, { waitMs: 0 });
    assert.equal(lock.busy, false, "探测结束后同键应立即可用");
    assert.equal(lock.entry === entry, true);
    lock.release();
    assert.equal(calls.create.length, 1);
    assert.equal(calls.send.length, 0);
    assert.equal(calls.interrupt.length, 0);
  }
  return { app, calls, conversations, chat, key, entry, follow, checkRelease };
}

async function rotationFixture() {
  const base = await probeFixture();
  const { app, chat, entry, conversations, key } = base;
  entry.needsProbe = false;
  const events = [];
  const logger = { event: (name, payload) => events.push({ name, payload }) };
  const reads = { usage: 0, state: 0 };
  app.getContextUsage = async () => {
    reads.usage++;
    return { usedTokens: 950, windowTokens: 1000 };
  };
  app.getJam = async () => {
    reads.state++;
    return { status: "idle" };
  };
  Object.assign(chat.options, {
    contextRotateEnabled: false, contextRotateTokens: 900, logger,
    onJamRotated: (oldJamId, newJamId) => logger.event("jam_rotation_committed", { oldJamId, newJamId }),
    onJamRotationFailed: (oldJamId, newJamId) => logger.event("jam_rotation_failed", { oldJamId, newJamId }),
  });
  const first = { role: "user", content: "first" };
  const reply = { role: "assistant", content: "ok" };
  const next = { role: "user", content: "next" };
  const history = [first, reply, next];
  const turn = (messages = history, extra = {}, tools) =>
    chat.stream(session, { model: "m", messages, tools }, { conversationKey: key, responseId: "next-response", ...extra });
  const rotations = () => events.filter(({ name }) => name.startsWith("jam_rotation_"));
  const original = entry.jamId;
  const generation = entry.generation;
  async function checkOld() {
    assert.ok(conversations.get(key) === entry);
    assert.equal(entry.jamId, original);
    assert.equal(entry.generation, generation);
    assert.ok(conversations.getResponse("previous") === entry);
    assert.equal(entry.lastRotationAt, undefined);
    const lease = await conversations.acquire(key, { waitMs: 0 });
    assert.equal(lease.busy, false);
    lease.release();
  }
  return { ...base, reads, events, history, turn, rotations, checkOld, original, generation };
}

for (const [label, config, usage, warning, rotated] of [
  ["未配置", {}, { usedTokens: 900, windowTokens: 1000 }, false, false],
  ["只设轮换比例", { contextRotateRatio: 0.5 }, { usedTokens: 900, windowTokens: 1000 }, false, false],
  ["只设预警，无窗口", { contextWarnTokens: 800 }, { usedTokens: 800 }, true, false],
  ["只设预警，已过服务端阈值", { contextWarnRatio: 0.8 }, { usedTokens: 980, windowTokens: 1000, compactAtTokens: 900 }, true, false],
  ["预警低一", { contextWarnRatio: 0.8 }, { usedTokens: 799, windowTokens: 1000 }, false, false],
  ["绝对预警优先", { contextWarnTokens: 850, contextWarnRatio: 0.7 }, { usedTokens: 800, windowTokens: 1000 }, false, false],
  ["窗口缺失", { contextRotateEnabled: true }, { usedTokens: 980 }, false, false],
  ["占用缺失", { contextRotateTokens: 900 }, { windowTokens: 1000 }, false, false],
  ["达到预警", { contextRotateEnabled: true }, { usedTokens: 800, windowTokens: 1000 }, true, false],
  ["默认比例低一", { contextRotateEnabled: true }, { usedTokens: 949, windowTokens: 1000 }, true, false],
  ["达到默认比例", { contextRotateEnabled: true }, { usedTokens: 950, windowTokens: 1000 }, false, true],
  ["服务端优先", { contextRotateEnabled: true, contextRotateRatio: 0.5 }, { usedTokens: 850, compactAtTokens: 900, windowTokens: 1000 }, true, false],
  ["服务端无窗口", { contextRotateEnabled: true }, { usedTokens: 900, compactAtTokens: 900 }, false, true],
  ["绝对轮换优先", { contextRotateTokens: 900 }, { usedTokens: 899, windowTokens: 1000, compactAtTokens: 800 }, true, false],
  ["总开关关，绝对值达到", { contextRotateTokens: 900 }, { usedTokens: 900, compactAtTokens: 950 }, false, true],
]) {
  test("用量边界：" + label, async () => {
    const f = await rotationFixture();
    delete f.chat.options.contextRotateTokens;
    Object.assign(f.chat.options, config);
    f.app.getContextUsage = async () => { f.reads.usage++; return usage; };
    await collect(f.turn());
    const preflight = Boolean(config.contextWarnTokens || config.contextWarnRatio || config.contextRotateEnabled || config.contextRotateTokens);
    assert.equal(f.events.filter(e => e.name === "context_usage_warning").length, Number(warning));
    assert.deepEqual(f.reads, { usage: Number(preflight), state: Number(rotated) });
    assert.equal(f.calls.create.length, rotated ? 2 : 1);
    assert.equal(f.calls.send.length, rotated ? 0 : 1);
    assert.equal(f.conversations.get(f.key).busy, false);
  });
}

test("用量边界：真实轮换前后分属不同线程，不能计算占用差", async () => {
  const f = await rotationFixture();
  const run = { conversationKey: f.key };
  await collect(f.chat.stream(session, { model: "m", messages: f.history }, run));
  const sample = contextUsageSample({
    estimatedInput: 1, realtime: run.realUsage, before: run.contextBefore, jamId: f.conversations.get(f.key).jamId,
    after: { attempted: true, status: "ok", usage: { usedTokens: 50 } }, boundary: "done",
  });
  assert.deepEqual([sample.jamBefore, sample.jamAfter, sample.sameJam, sample.jamDelta, sample.reads], [950, 50, false, null, 2]);
  assert.doesNotMatch(JSON.stringify(sample), /jam_1/u);
});

test("用量观测：合法零值保留为零，不被当成缺失", () => {
  const sample = contextUsageSample({
    estimatedInput: 0,
    realtime: { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    before: { jamId: "jam_1", status: "ok", usage: { usedTokens: 0, windowTokens: 0, compactAtTokens: 0 } },
    after: { attempted: true, status: "ok", usage: { usedTokens: 0, windowTokens: 0, compactAtTokens: 0 } },
    jamId: "jam_1",
    boundary: "done",
    historyKind: "matched",
  });
  assert.deepEqual({
    jamBefore: sample.jamBefore,
    jamAfter: sample.jamAfter,
    jamDelta: sample.jamDelta,
    beforeWindowTokens: sample.beforeWindowTokens,
    beforeCompactAtTokens: sample.beforeCompactAtTokens,
    windowTokens: sample.windowTokens,
    compactAtTokens: sample.compactAtTokens,
  }, { jamBefore: 0, jamAfter: 0, jamDelta: 0, beforeWindowTokens: 0, beforeCompactAtTokens: 0, windowTokens: 0, compactAtTokens: 0 });
});

test("用量边界：高位持续超过冷却及重启不反复轮换，低于阈值后可重新触发", async () => {
  const f = await rotationFixture();
  let now = f.chat.options.clock.now();
  let saved;
  const store = { save: (accountKey, doc) => { saved = structuredClone({ accountKey, ...doc }); }, loadAll: () => [saved] };
  f.conversations.store = store;
  f.chat.options.clock = { now: () => now };
  const history = [...f.history];
  const sequence = [950, 950, 950, 899, 900];
  f.app.getContextUsage = async () => { f.reads.usage++; return { usedTokens: sequence.shift() }; };
  const next = async (elapsed, expectedJam, expectedReason) => {
    now += elapsed;
    const responseId = sequence.length === 1 ? "next-response" : "turn-" + history.length;
    await collect(f.turn([...history], { responseId }));
    const current = f.chat.options.conversations.get(f.key);
    assert.equal(current.busy, false);
    assert.equal(current.jamId, expectedJam);
    if (expectedReason) assert.equal(f.rotations().at(-1).payload.reason, expectedReason);
    history.push({ role: "assistant", content: "ok" }, { role: "user", content: "more-" + history.length });
  };
  await next(0, "jam_1_2");
  f.chat.options.conversations = new ConversationRegistry({ now: () => now, store });
  await next(59_999, "jam_1_2", "cooldown");
  await next(1, "jam_1_2", "awaiting_low");
  await next(1, "jam_1_2");
  f.chat.options.conversations = new ConversationRegistry({ now: () => now, store });
  await next(1, "jam_1_3");
  assert.equal(f.calls.create.length, 3);
  assert.equal(f.calls.send.length, 3);
  assert.deepEqual(f.reads, { usage: 5, state: 2 });
  assert.equal(f.chat.options.conversations.getResponse("previous"), undefined);
  assert.equal(f.chat.options.conversations.getResponse("next-response").jamId, "jam_1_3");
});

test("用量边界：上轮可验证但新问题超出预算，不能用已裁剪的历史轮换", async () => {
  const f = await rotationFixture();
  const [first, reply] = f.history;
  await collect(f.turn([first, reply, { role: "user", content: "question-" + "x".repeat(1_000_000) + "-end" }]));
  assert.equal(f.rotations().at(-1).payload.reason, "prompt_limit");
  assert.deepEqual(f.reads, { usage: 1, state: 0 });
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.send.length, 1);
  const prompt = f.calls.send[0].input.text;
  assert.ok(prompt.length <= 1_000_000 && prompt.startsWith("question-") && prompt.endsWith("-end") && prompt.includes("已省略"));
  await f.checkOld();
});

test("用量边界：冷却起点为零时仍能写入和恢复", async () => {
  const f = await rotationFixture();
  let saved;
  f.chat.options.clock = { now: () => 0 };
  f.conversations.store = { save: (accountKey, doc) => { saved = { accountKey, ...doc }; } };
  await collect(f.turn());
  const restored = new ConversationRegistry({ store: { loadAll: () => [saved] }, now: () => 1 });
  assert.equal(restored.get(f.key).lastRotationAt, 0);
  assert.equal(restored.get(f.key).rotationAwaitingLow, true);
});

test("用量边界：预检异常释放锁，限流不继续发送或补查", async () => {
  const f = await rotationFixture();
  const failure = new CapyError("rate_limited", "later", { status: 429 });
  f.app.getContextUsage = async () => { f.reads.usage++; throw failure; };
  await assert.rejects(collect(f.turn()), error => error === failure);
  assert.deepEqual(f.reads, { usage: 1, state: 0 });
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.send.length, 0);
  await f.checkOld();
});

test("用量边界：上轮回复被改写时不轮换，不把改写文本当作可重建依据", async () => {
  const f = await rotationFixture();
  const [first, reply, next] = f.history;
  const before = structuredClone(f.entry);
  await assert.rejects(collect(f.turn([first, { ...reply, content: "edited-answer" }, next])), historyConflict);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.send.length, 0);
  assert.deepEqual(f.rotations(), []);
  assert.deepEqual(f.entry, before);
  assert.deepEqual(f.reads, { usage: 0, state: 0 });
  await f.checkOld();
});

for (const mode of ["rotated", "rewind", "recovered", "aborted", "wrong-claim", "recovery-tool", "save-failed"]) {
  test("候选线程收尾：" + mode + " 只提交或回滚一次", async () => {
    const kind = mode === "rewind" ? "rewind" : ["recovered", "wrong-claim", "recovery-tool"].includes(mode) ? "recovered" : "rotated";
    const clock = { now: () => 5000 };
    const conversations = new ConversationRegistry({ now: clock.now });
    const messages = [{ role: "user", content: "first" }, { role: "assistant", content: "ok" }, { role: "user", content: "second" }];
    const digests = messageDigestsOf(messages);
    const source = conversations.bind("root", {
      accountKey: "test", jamId: "parent", heldTool: kind === "recovered",
      rewindPoints: [], prefixHash: hashMessages(messages.slice(0, 1)),
    });
    conversations.bindResponse("previous", source);
    const lease = await conversations.acquire(source.key);
    if (kind === "recovered") assert.ok(conversations.claimRecovery(source, "next", mode === "wrong-claim" ? "other" : "candidate"));
    const events = [];
    let writes = 0;
    conversations.store = { save() { writes++; if (mode === "save-failed") throw new Error("offline"); } };
    const transition = beginThreadTransition({
      kind, source, responseId: "next", messages, digests, historyComplete: kind !== "recovered", clientRoot: "",
      rewind: { point: { count: 2, hash: hashMessages(messages.slice(0, 2)) }, question: digests[2] },
      checkSource: () => assert.ok(lease.isCurrent()), hasPending: () => false,
      release: () => { events.push("released"); lease.release(); },
      options: {
        conversations, clock, logger: { event: name => events.push(name) },
        onJamRotated: () => events.push("rotated"),
        onJamRotationFailed: () => events.push("rotation_failed"),
        onJamRecoveryFailed: () => events.push("recovery_failed"),
      },
    });
    const finish = () => transition.finish("candidate", {
      completed: mode !== "aborted", heldTool: mode === "recovery-tool",
    }, bound => {
      assert.equal(conversations.getResponse("next"), bound);
      assert.equal(bound.jamId, "candidate");
      events.push("bound");
    });
    const success = mode === kind;
    if (success || mode === "aborted") finish();
    else assert.throws(finish, { kind: "upstream_unavailable" });
    const nextLease = await conversations.acquire(source.key);
    assert.equal(nextLease.busy, false);
    transition.fail("candidate");
    finish();
    assert.equal(nextLease.isCurrent(), true);
    nextLease.release();
    assert.equal(writes, success || mode === "save-failed" ? 1 : 0);
    assert.equal(conversations.getResponse("previous"), mode === "rotated" ? undefined : source);
    if (success) {
      assert.deepEqual(events, ["bound", "released", { rotated: "rotated", rewind: "rewind_committed", recovered: "bridge_recovery_committed" }[kind]]);
      const next = conversations.getResponse("next");
      assert.equal(next.rotationAwaitingLow, kind === "rotated");
      assert.equal(next.lastRotationAt, kind === "rotated" ? clock.now() : undefined);
      assert.equal(next.recoveryAttempt, undefined);
      assert.equal(next.rewindPoints?.length, kind === "rewind" ? 1 : undefined);
      assert.equal(next.rotationHistoryComplete, kind !== "recovered");
    } else {
      assert.deepEqual(events, [kind === "recovered" ? "recovery_failed" : "rotation_failed", "released"]);
      assert.equal(conversations.getResponse("next"), undefined);
      assert.equal(conversations.hasJam("candidate"), false);
    }
    if (kind === "recovered") assert.ok(source.recoveryAttempt);
  });
}

for (const conflict of ["已有线程", "迟到引用"]) {
  test("线程切换：轮换遇到" + conflict + "不接管其他映射或引用", async () => {
    const f = await rotationFixture();
    const other = f.conversations.bind("other", { jamId: "another-thread", accountKey: f.entry.accountKey });
    f.conversations.bindResponse("other-response", other);
    const create = f.app.createJam;
    f.app.createJam = async (...args) => {
      const thread = await create(...args);
      if (conflict === "已有线程") thread.id = other.jamId;
      else f.conversations.bindResponse("next-response", other);
      return thread;
    };
    const result = await collect(f.turn()).catch(error => [{ type: "error", error }]);
    assert.equal(result.at(-1).type, "error");
    assert.equal(result.at(-1).error.kind, "upstream_unavailable");
    assert.equal(f.conversations.getResponse("other-response"), other);
    assert.equal(f.conversations.getResponse("next-response"), conflict === "已有线程" ? undefined : other);
    assert.deepEqual(f.rotations().map(e => e.name), ["jam_rotation_start", "jam_rotation_failed"]);
    assert.notEqual(f.rotations().at(-1).payload.newJamId, other.jamId);
    assert.equal(f.calls.interrupt.some(c => c.jamId === other.jamId), false);
    assert.equal(f.calls.send.length, 0);
    await f.checkOld();
  });
}

test("线程切换：回退候选开始后出现同号引用时放弃分支", async () => {
  const f = await rewindFixture(0);
  const registry = f.registry();
  const parent = registry.getResponse("old");
  const create = f.options().app.createJam;
  f.options().app.createJam = async (...args) => {
    registry.bindResponse("late", parent);
    return create(...args);
  };
  const output = await f.turn(f.edited, "late");
  assert.equal(output.at(-1).type, "error");
  assert.equal(registry.getResponse("old"), parent);
  assert.equal(registry.getResponse("late"), parent);
  assert.equal(registry.entries.size, 1);
  assert.equal(parent.busy, false);
  assert.equal(f.calls.interrupt.some(c => c.jamId === parent.jamId), false);
});

test("轮换保护：带日志器启动，完整历史只创建一次，新响应绑定新代次", async () => {
  const f = await rotationFixture();
  f.entry.needsProbe = true;
  const events = await collect(f.turn());
  assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
  assert.deepEqual(f.rotations().map(e => e.name), ["jam_rotation_start", "jam_rotation_committed"]);
  assert.deepEqual(f.rotations()[0].payload, { oldJamId: f.original, usedTokens: 950, rotateAt: 900 });
  assert.deepEqual(f.reads, { usage: 1, state: 1 });
  assert.equal(f.calls.create.length, 2);
  assert.equal(f.calls.send.length, 0);
  assert.match(f.calls.create[1].input.message, /first[\s\S]*ok[\s\S]*next/);
  const current = f.conversations.get(f.key);
  assert.ok(current.generation > f.generation);
  assert.equal(current.jamId, "jam_1_2");
  assert.equal(current.busy, false);
  assert.equal(current.lastRotationAt, f.chat.options.clock.now());
  assert.ok(f.conversations.getResponse("next-response") === current);
  assert.equal(f.conversations.getResponse("previous"), undefined);
  await assert.rejects(collect(f.follow("previous")), { kind: "invalid_request" });
  assert.equal(f.calls.send.length, 0);
});

for (const state of ["busy", "waiting", "missing", "unknown"]) {
  test(`轮换保护：带日志器推迟 ${state}，不能继续发送或新建`, async () => {
    const f = await rotationFixture();
    f.chat.threadState = async () => state;
    await assert.rejects(collect(f.turn()), { kind: "upstream_unavailable" });
    assert.deepEqual(f.rotations().map(e => e.name), ["jam_rotation_deferred"]);
    assert.equal(f.rotations()[0].payload.state, state);
    assert.equal("checkpoint" in f.rotations()[0].payload, false);
    await f.checkRelease();
  });
}

for (const route of ["previous", "delta", "rewrite", "missing-reply", "duplicate", "over-budget"]) {
  test(`轮换保护：${route} 缺乏重建依据时不切换线程`, async () => {
    const f = await rotationFixture();
    // 两条增量路径不依赖日志器，也必须独立拦住丢历史的轮换。
    const incremental = route === "previous" || route === "delta";
    if (incremental) f.chat.options.logger = undefined;
    const [first, reply, next] = f.history;
    if (route === "over-budget") {
      reply.content = "a".repeat(1_000_000);
      f.entry.replyHash = replyDigest(reply);
    }
    const stream = route === "missing-reply" ? f.turn([first, next])
      : route === "duplicate" ? f.turn([first])
      : route === "over-budget" ? f.turn([first, reply, next])
      : f.follow(route, { responseId: "next-response" });
    if (route === "duplicate") {
      await assert.rejects(collect(stream), { status: 400, message: /相同输入/ });
      assert.equal(f.calls.create.length, 1);
      assert.equal(f.calls.send.length, 0);
      assert.equal(f.conversations.getResponse("next-response"), undefined);
      assert.deepEqual(f.rotations(), []);
      await f.checkOld();
      return;
    }
    await collect(stream);
    assert.equal(f.calls.create.length, 1);
    assert.deepEqual(f.calls.send.map(c => c.jamId), [f.original]);
    assert.ok(f.conversations.getResponse("next-response") === f.entry);
    if (!incremental) {
      assert.deepEqual(f.rotations().map(e => e.name), ["jam_rotation_deferred"]);
      assert.ok(f.rotations()[0].payload.reason);
    }
    await f.checkOld();
  });
}

for (const mode of ["before-create", "create", "cloud", "cancel", "return", "error", "stream-throw", "partial", "bind", "bind-throw", "late-pending"]) {
  test(`轮换保护：${mode} 失败只通知一次，保留旧映射与响应引用`, async () => {
    const f = await rotationFixture();
    const { chat, app, calls, conversations } = f;
    const controller = new AbortController();
    const failure = new CapyError("upstream_unavailable", "rotation failed");
    let late = false;
    const create = app.createJam;
    if (mode === "before-create") chat.options.ids.ulid = () => { throw failure; };
    if (mode === "create") app.createJam = async () => { throw failure; };
    if (mode === "cloud") app.createJam = async (...args) =>
      ({ ...await create(...args), primaryMachine: { kind: "cloud" } });
    if (mode === "error") chat.options.realtime.stream = async function* () { yield { type: "error", error: failure }; };
    if (mode === "stream-throw") chat.options.realtime.stream = async function* () { throw failure; };
    if (mode === "partial") chat.options.realtime.stream = async function* () { yield { type: "delta", text: "partial" }; };
    if (mode === "bind") conversations.replaceJamIfCurrent = () => false;
    if (mode === "bind-throw") conversations.replaceJamIfCurrent = () => { throw failure; };
    if (mode === "late-pending") {
      chat.options.toolBridge = { pendingFor: id => late && id === f.original ? [{ callId: "late" }] : [] };
    }
    const stream = f.turn(undefined, { signal: controller.signal });
    if (["before-create", "create", "cloud"].includes(mode)) {
      await assert.rejects(collect(stream), { kind: "upstream_unavailable" });
    } else if (mode === "return" || mode === "cancel") {
      assert.equal((await stream.next()).value.type, "delta");
      if (mode === "return") await stream.return();
      else {
        controller.abort();
        await assert.rejects(collect(stream), { name: "AbortError" });
      }
    } else {
      const result = [];
      for await (const event of stream) {
        result.push(event.type);
        if (event.type === "delta") late = true;
      }
      assert.equal(result.at(-1), "error");
      assert.ok(!result.includes("done"));
    }
    const failed = f.rotations();
    assert.deepEqual(failed.map(e => e.name), ["jam_rotation_start", "jam_rotation_failed"]);
    assert.deepEqual(failed[1].payload, {
      oldJamId: f.original, newJamId: ["before-create", "create"].includes(mode) ? "" : "jam_1_2",
    });
    assert.equal(conversations.getResponse("next-response"), undefined);
    assert.equal(calls.send.length, 0);
    assert.equal(calls.create.length, ["before-create", "create"].includes(mode) ? 1 : 2);
    assert.equal(calls.interrupt.some(c => c.jamId === f.original), false);
    assert.equal(chat.options.publicApi.calls, 0);
    await f.checkOld();
  });
}

test("轮换保护：首轮期间映射换主，不能覆盖或解开新条目的锁", async () => {
  const f = await rotationFixture();
  const stream = f.turn();
  assert.equal((await stream.next()).value.type, "delta");
  const winner = f.conversations.bind(f.key, { jamId: "winner" });
  const lock = await f.conversations.acquire(f.key);
  try {
    assert.deepEqual((await collect(stream)).map(e => e.type), ["error"]);
    assert.ok(f.conversations.get(f.key) === winner && lock.isCurrent());
    assert.equal(f.conversations.getResponse("next-response"), undefined);
    assert.equal(f.rotations().at(-1).name, "jam_rotation_failed");
  } finally {
    lock.release();
  }
});

for (const failBind of [false, true]) {
  test(`轮换保护：首次交付 held 工具时${failBind ? "绑定失败不交付" : "先绑定，下一轮结果直接结算"}`, async () => {
    const f = await rotationFixture();
    const hub = new ToolBridgeHub({ batchMs: 10, waitMs: 600_000 });
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: { file_path: { type: "string" } } } } }];
    const replies = [];
    const settled = Promise.withResolvers();
    let candidate;
    let subscriptions = 0;
    Object.assign(f.chat.options, {
      toolBridge: hub, nativeBridgePrimary: true,
      realtime: { async* stream({ onSubscribed }) {
        onSubscribed?.();
        if (++subscriptions > 1) {
          await settled.promise;
          yield { type: "delta", text: "finished" };
        }
        yield { type: "done" };
      } },
    });
    f.app.createJam = async (...args) => {
      const input = args[2];
      candidate = input.jamId;
      f.calls.create.push({ input });
      const held = hub.hold(candidate, {
        invocationId: "read-one", handler: "read", params: { path: "example.txt" },
        respond: () => { replies.push(true); settled.resolve(); },
      });
      assert.ok(held.held);
      return { id: candidate, primaryMachine: { kind: "device" }, ask: null };
    };
    if (failBind) f.conversations.replaceJamIfCurrent = () => false;
    const stream = f.turn(undefined, {}, tools);
    const { value } = await stream.next();
    if (failBind) {
      assert.equal(value.type, "error");
      await stream.return();
      assert.equal(hub.hasPending(candidate), false);
      assert.equal(f.conversations.getResponse("next-response"), undefined);
      assert.equal(f.rotations().at(-1).name, "jam_rotation_failed");
      await f.checkOld();
      return;
    }
    assert.equal(value.type, "tool");
    const current = f.conversations.getResponse("next-response");
    assert.ok(current && current === f.conversations.get(f.key));
    assert.equal(current.jamId, candidate);
    assert.equal(current.heldTool, true);
    assert.equal(current.busy, false);
    assert.equal(f.rotations().at(-1).name, "jam_rotation_committed");
    assert.equal(hub.hasPending(candidate), true);
    const result = await collect(f.turn([{ role: "tool", toolCallId: value.calls[0].id, content: "result" }],
      { reuseEntry: current, deltaInput: true, responseId: "after-tool" }, tools));
    await stream.return();
    assert.deepEqual(result.map(e => e.type), ["delta", "done"]);
    assert.equal(replies.length, 1);
    assert.equal(hub.hasPending(candidate), false);
    assert.equal(f.calls.create.length, 2);
    assert.equal(f.calls.send.length, 0);
    assert.deepEqual(f.reads, { usage: 1, state: 1 });
  });
}

test("轮换保护：写快照失败原样保留旧条目与响应，后续可重新切换并重启", async () => {
  const f = await rotationFixture();
  let saved;
  f.conversations.store = { save() { throw new Error("snapshot unavailable"); } };
  assert.equal((await collect(f.turn())).at(-1).type, "error");
  assert.equal(f.rotations().at(-1).name, "jam_rotation_failed");
  assert.equal(f.conversations.getResponse("next-response"), undefined);
  await f.checkOld();
  f.conversations.store.save = (accountKey, snapshot) => { saved = { accountKey, ...snapshot }; };
  await collect(f.turn());
  const restored = new ConversationRegistry({ now: f.chat.options.clock.now, store: { loadAll: () => [saved] } });
  const current = restored.get(f.key);
  assert.equal(current.jamId, "jam_1_3");
  assert.equal(current.rotationHistoryComplete, true);
  assert.equal(restored.getResponse("previous"), undefined);
  assert.ok(restored.getResponse("next-response") === current);
  assert.equal("msgDigests" in saved.entries[0], false);
  assert.equal("messages" in saved.entries[0], false);
  delete saved.entries[0].rotationHistoryComplete;
  const legacy = new ConversationRegistry({ now: f.chat.options.clock.now, store: { loadAll: () => [saved] } });
  assert.equal(legacy.get(f.key).rotationHistoryComplete, false);
  assert.equal(legacy.getResponse("next-response").jamId, current.jamId);
});

for (const route of ["previous", "delta", "rewrite"]) {
  test(`轮换保护：${route} 后即使前缀重新匹配也不把局部历史当作完整历史`, async () => {
    const f = await rotationFixture();
    await collect(f.follow(route));
    assert.equal(f.rotations().at(-1).payload.reason, route === "rewrite" ? "incomplete_history" : "incremental");
    const [first, reply, next] = f.history;
    const prefix = route === "rewrite" ? [{ ...first, content: "edited" }, next] : [first];
    await collect(f.turn([...prefix, reply, { ...next, content: "again" }]));
    assert.equal(f.rotations().at(-1).payload.reason, "incomplete_history");
    assert.equal(f.calls.send.length, 2);
    assert.equal(f.calls.create.length, 1);
    await f.checkOld();
  });
}

for (const changed of ["usage", "probe", "epoch"]) {
  test(`轮换保护：${changed} 期间出现新工具或原地换代，不能清理、发送或创建`, async () => {
    const f = await rotationFixture();
    let pending = false;
    f.chat.options.toolBridge = { pendingFor: () => pending ? [{ callId: "late" }] : [] };
    f.app.getContextUsage = async () => {
      if (changed === "epoch") f.entry.generation++;
      if (changed === "usage") pending = true;
      return { usedTokens: 950 };
    };
    f.app.getJam = async () => {
      f.reads.state++;
      if (changed === "probe") pending = true;
      return { status: "idle" };
    };
    await assert.rejects(collect(f.turn()), { kind: changed === "epoch" ? "invalid_request" : "upstream_unavailable" });
    assert.equal(f.reads.state, changed === "probe" ? 1 : 0);
    assert.equal(f.entry.rotationHistoryComplete, true);
    assert.equal(f.entry.needsProbe, false);
    await f.checkRelease();
  });
}

test("轮换保护：仅为轮换探测时不能自动中断 waiting，下一次空闲可切换", async () => {
  const f = await rotationFixture();
  f.app.getJam = async () => ({ status: "waiting", ask: null });
  await assert.rejects(collect(f.turn()), { kind: "upstream_unavailable" });
  await f.checkRelease();
  f.app.getJam = async () => ({ status: "idle" });
  await collect(f.turn());
  assert.equal(f.rotations().at(-1).name, "jam_rotation_committed");
});

test("轮换保护：关闭时不访问用量接口，未启用日志也不影响复用", async () => {
  const f = await rotationFixture();
  delete f.chat.options.contextRotateTokens;
  delete f.chat.options.logger;
  await collect(f.turn());
  assert.deepEqual(f.reads, { usage: 0, state: 0 });
  assert.equal(f.rotations().length, 0);
  assert.equal(f.calls.send.length, 1);
  await f.checkOld();
});

test("轮换保护：首轮只有推理且无最终正文，不能提交新映射", async () => {
  const f = await rotationFixture();
  f.chat.options.realtime.stream = async function* () {
    yield { type: "reasoning", text: "working" };
    yield { type: "done" };
  };
  assert.deepEqual((await collect(f.turn())).map(e => e.type), ["reasoning", "error"]);
  assert.equal(f.rotations().at(-1).name, "jam_rotation_failed");
  await f.checkOld();
});

function probeEvents(chat) {
  const events = [];
  chat.options.logger = { event(name, payload) { if (name === "reuse_probe") events.push(payload); } };
  return events;
}

for (const route of ["history", "previous", "rewrite"]) {
  test(`探测预算：${route} 确认远端运行时不换线程，空闲后只投递一次`, async (t) => {
    const f = await probeFixture();
    const events = probeEvents(f.chat);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let reads = 0;
    f.app.getJam = async () => {
      reads++;
      return { status: "failed", runStatus: "working" };
    };
    f.entry.heldTool = true;
    const failed = assert.rejects(collect(f.follow(route)), (e) => e.status === 503 && /运行/.test(e.message));
    for (let i = 0; i < 10; i++) {
      await new Promise(setImmediate);
      t.mock.timers.tick(250);
    }
    await failed;
    assert.equal(reads, 3);
    assert.equal(events.length, 1);
    assert.equal(events[0].reads, reads);
    assert.equal(events[0].state, "running");
    assert.ok(events[0].elapsedMs >= 0);
    await f.checkRelease();
    f.app.getJam = async () => ({ status: "idle" });
    await collect(f.follow(route));
    assert.equal(events.at(-1).reads, 1);
    assert.deepEqual(f.calls.send.map(c => c.jamId), ["jam_1"]);
    assert.equal(f.calls.create.length, 1);
  });
}

for (const [reason, detail] of [
  ["unknown", {}], ["unknown", null], ["unknown", { status: "new-state", runStatus: "idle" }],
  ["waiting", { status: "waiting", ask: { kind: "desktop" } }], ["waiting", { status: "waiting" }],
  ["offline", { status: "offline" }],
]) {
  test(`探测预算：${reason} 不抢占、不删除 held 映射或重发`, async () => {
    const f = await probeFixture();
    f.entry.heldTool = true;
    const events = probeEvents(f.chat);
    f.app.getJam = async () => detail;
    await assert.rejects(collect(f.follow()), { status: 503 });
    assert.equal(events[0].state, reason);
    assert.equal(events[0].reads, 1);
    await f.checkRelease();
  });
}

test("探测预算：本地设备确认离线不发探测，不中断、不创建", async () => {
  const f = await probeFixture();
  const events = probeEvents(f.chat);
  f.chat.options.device.peek = () => ({ id: "device_1", connected: false });
  f.app.getJam = async () => { throw new Error("unexpected read"); };
  await assert.rejects(collect(f.follow()), (e) => e.status === 503 && /离线/.test(e.message));
  assert.equal(events[0].state, "offline");
  assert.equal(events[0].reads, 0);
  await f.checkRelease();
});

test("探测预算：运行中取消立即打断退避，无后续读取", async (t) => {
  const f = await probeFixture();
  const events = probeEvents(f.chat);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const stopped = assert.rejects(collect(f.follow("history", { signal: controller.signal })), { name: "AbortError" });
  await new Promise(setImmediate);
  controller.abort();
  await new Promise(setImmediate);
  assert.equal(events[0]?.state, "aborted");
  await stopped;
  assert.equal(f.calls.get.length, 1);
  await f.checkRelease();
});

test("探测预算：真实应用适配器遇 429 只请求一次，保留退避提示", async () => {
  const f = await probeFixture();
  const events = probeEvents(f.chat);
  let requests = 0;
  const client = new CapyAppClient(async () => {
    requests++;
    return new Response("{}", { status: 429, headers: { "retry-after": "1" } });
  }, undefined, { currentVersion: async () => "0.14.0" });
  f.app.getJam = client.getJam.bind(client);
  await assert.rejects(collect(f.follow("previous")), e => e.status === 429 && e.retryAfterMs === 1000);
  assert.equal(requests, 1);
  assert.equal(events[0].reads, 1);
  assert.equal(events[0].state, "rate_limited");
  await f.checkRelease();
});

test("探测预算：额度拒绝不重试或误判缺失", async () => {
  const f = await probeFixture();
  const failure = new CapyError("insufficient_quota", "limit", { detail: "missing" });
  let reads = 0;
  f.app.getJam = async () => { reads++; throw failure; };
  await assert.rejects(collect(f.follow()), error => error === failure);
  assert.equal(reads, 1);
  await f.checkRelease();
});

test("探测预算：历史改写遇到在途工具时不换线程或吞掉待办", async () => {
  const f = await probeFixture();
  f.chat.options.toolBridge = { pendingFor: () => [{ callId: "held" }], hasPending: () => true };
  f.app.getJam = async () => ({ status: "idle" });
  await assert.rejects(collect(f.follow("rewrite")), { status: 503 });
  await f.checkRelease();
});

test("延迟清理：仅删除归属一致、明确终止、无待办且未重新绑定的目标", async () => {
  const entry = { jamId: "retired", orgId: session.orgId, accountKey: accountKey(session) };
  const deleted = [];
  const idle = { id: entry.jamId, status: "idle", ask: null };
  for (const scenario of ["owner", "mismatch", "waiting", "running", "unknown", "ask", "absent", "rebound", "pending", "switched", "idle"]) {
    let reads = 0;
    let referenced = false;
    let pending = false;
    let current = session;
    const detail = {
      mismatch: { ...idle, id: "another" },
      waiting: { ...idle, status: "waiting" },
      running: { ...idle, runStatus: "working" },
      unknown: { ...idle, status: "" },
      ask: { ...idle, ask: { kind: "desktop" } },
      absent: { id: entry.jamId, status: "idle" },
    }[scenario] ?? idle;
    const removed = await cleanupOwnedJam(scenario === "owner" ? { ...entry, accountKey: "other" } : entry, {
      signal: new AbortController().signal, sessionFor: () => current,
      conversations: { hasJam: () => referenced },
      toolBridge: { hasPending: () => pending, contextOf: () => null, sessionOf: () => null },
      chat: { async sessionJwt() {
        if (++reads === 2) {
          referenced = scenario === "rebound";
          pending = scenario === "pending";
          if (scenario === "switched") current = undefined;
        }
      } },
      app: {
        async getJam() { return detail; },
        async deleteJams(...args) { deleted.push(...args[2]); },
      },
    });
    assert.equal(removed, scenario === "idle", scenario);
    if (scenario === "owner") assert.equal(reads, 0);
  }
  assert.deepEqual(deleted, [entry.jamId]);
});

for (const route of ["history", "previous", "delta", "rewrite"]) {
  test(`探测异常释放锁：${route} 429 保留原错误和退避信息，下一轮可续聊`, async () => {
    const { app, calls, follow, checkRelease } = await probeFixture();
    const error = new CapyError("rate_limited", "slow", { retryAfterMs: 1234 });
    let reads = 0;
    app.getJam = async () => { reads++; throw error; };
    await assert.rejects(collect(follow(route)), (e) => e === error && e.status === 429 && e.retryAfterMs === 1234);
    assert.equal(reads, 1);
    await checkRelease();
    app.getJam = async () => ({ status: "idle" });
    await collect(follow(route));
    assert.equal(calls.create.length, 1);
    assert.equal(calls.send.length, 1);
  });
}

test("旧持锁者在同一条目重新取锁后不能再次解锁", async () => {
  const registry = new ConversationRegistry();
  const old = await registry.acquire("shared");
  registry.bindIfCurrent("shared", old.entry, { jamId: "same" });
  const current = await registry.acquire("shared");
  assert.equal(current.busy, false);
  old.release();
  assert.equal((await registry.acquire("shared")).busy, true);
  current.release();
  const next = await registry.acquire("shared");
  current.release();
  assert.equal((await registry.acquire("shared")).busy, true);
  next.release();
});

test("锁竞争失败的 previous 请求不能中断持有者的等待或释放其锁", async () => {
  const { app, calls, conversations, key, follow } = await probeFixture();
  const acquire = conversations.acquire.bind(conversations);
  const owner = await acquire(key);
  conversations.acquire = (id) => acquire(id, { waitMs: 0 });
  app.getJam = async () => ({ status: "waiting", ask: null });
  await assert.rejects(collect(follow("previous")), { status: 503 });
  assert.equal(calls.interrupt.length, 0);
  assert.equal(calls.send.length, 0);
  assert.equal((await acquire(key)).busy, true);
  owner.release();
});

test("旧引用在探测中被替换，不中断原线程或释放新条目的锁", async () => {
  const { app, calls, conversations, key, follow } = await probeFixture();
  let replacement;
  app.getJam = async () => {
    conversations.bind(key, { jamId: "replacement" });
    replacement = await conversations.acquire(key);
    return { status: "waiting", ask: null };
  };
  await assert.rejects(collect(follow("previous")), (error) => [400, 503].includes(error.status));
  assert.equal(calls.interrupt.length, 0);
  assert.equal(calls.send.length, 0);
  assert.equal(conversations.get(key).jamId, "replacement");
  assert.equal(conversations.get(key).busy, true);
  replacement.release();
});

test("并行探测看到的后台等待在设备就绪时已转人工，不能按旧状态中断", async () => {
  const { app, follow, checkRelease } = await probeFixture();
  let reads = 0;
  app.getJam = async () => ({ status: "waiting", ask: ++reads === 1 ? null : { kind: "confirm" } });
  await assert.rejects(collect(follow("previous")), { status: 503 });
  assert.equal(reads, 2);
  await checkRelease();
});

for (const route of ["history", "previous"]) {
  for (const status of [401, 403]) {
    test(`探测 ${route} 收到 ${status} 原样返回，不重试且释放锁`, async () => {
      const { app, follow, checkRelease } = await probeFixture();
      const failure = new CapyError(status === 401 ? "sign_in_required" : "region_unsupported", "denied");
      let reads = 0;
      app.getJam = async () => { reads++; throw failure; };
      await assert.rejects(collect(follow(route)), (e) => e === failure && e.status === status);
      assert.equal(reads, 1);
      await checkRelease();
    });
  }
  test(`探测 ${route} 遇网络异常，三次读取后保留原始原因并释放锁`, async (t) => {
    const { app, follow, checkRelease } = await probeFixture();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const cause = new Error("offline");
    let reads = 0;
    app.getJam = async () => { reads++; throw cause; };
    const failed = assert.rejects(collect(follow(route)), (e) => e.kind === "upstream_unavailable" && e.cause === cause);
    for (let i = 0; i < 2; i++) {
      await new Promise(setImmediate);
      t.mock.timers.tick(1000);
    }
    await failed;
    assert.equal(reads, 3);
    await checkRelease();
  });
  test(`探测 ${route} 取消后迟到的等待状态不触发中断或发送`, async () => {
    const { app, follow, checkRelease } = await probeFixture();
    const controller = new AbortController();
    app.getJam = async () => {
      controller.abort();
      return { status: "waiting", ask: null };
    };
    await assert.rejects(collect(follow(route, { signal: controller.signal })), { name: "AbortError" });
    await checkRelease();
  });
}

test("设备准备失败时，并行读取的迟到结果不得触发后台恢复", async () => {
  const { app, chat, follow, checkRelease } = await probeFixture();
  const delayed = Promise.withResolvers();
  app.getJam = () => delayed.promise;
  const failure = new Error("device offline");
  chat.options.device.ensure = async () => { throw failure; };
  await assert.rejects(collect(follow("previous")), (e) => e === failure);
  delayed.resolve({ status: "waiting", ask: null });
  await new Promise(setImmediate);
  await checkRelease();
});

test("无锁读取和已释放的锁都不能触发等待恢复", async () => {
  const { app, chat, calls, conversations, key, entry } = await probeFixture();
  app.getJam = async () => ({ status: "waiting", ask: null });
  assert.equal(await chat.threadState(undefined, session.orgId, entry.jamId), "waiting");
  const lease = await conversations.acquire(key);
  lease.release();
  await assert.rejects(chat.threadState(undefined, session.orgId, entry.jamId, undefined, undefined, { lease }), { status: 400 });
  assert.equal(calls.interrupt.length, 0);
});

test("有 pending 即使上下文已不可见也不能自动中断", async () => {
  const { app, chat, follow, checkRelease } = await probeFixture();
  app.getJam = async () => ({ status: "waiting", ask: null });
  chat.options.toolBridge = { pendingFor: () => [], hasPending: () => true };
  await assert.rejects(collect(follow()), { status: 503 });
  await checkRelease();
});

test("首个探测回调抛出时仍释放当前锁，不误触发发送或中断", async () => {
  const { app, chat, follow, checkRelease } = await probeFixture();
  app.getJam = async () => ({ status: "idle" });
  const failure = new Error("probe callback failed");
  chat.options.logger = { event(name) { if (name === "reuse_probe") throw failure; } };
  await assert.rejects(collect(follow()), (e) => e === failure);
  await checkRelease();
});

test("流提前 return 后立即可以再次获取锁", async () => {
  const { app, conversations, key, follow } = await probeFixture();
  app.getJam = async () => ({ status: "idle" });
  const iterator = follow();
  assert.equal((await iterator.next()).value.type, "delta");
  assert.equal((await conversations.acquire(key)).busy, true);
  await iterator.return();
  const lock = await conversations.acquire(key);
  assert.equal(lock.busy, false);
  lock.release();
});

test("旧流已发 done 后的 return 不会解开下一请求持有的同一把锁", async () => {
  const { app, conversations, key, follow } = await probeFixture();
  app.getJam = async () => ({ status: "idle" });
  const iterator = follow();
  assert.equal((await iterator.next()).value.type, "delta");
  assert.equal((await iterator.next()).value.type, "done");
  const next = await conversations.acquire(key);
  assert.equal(next.busy, false);
  await iterator.return();
  assert.equal((await conversations.acquire(key)).busy, true);
  next.release();
});

test("排队取锁期间已取消的普通请求不发送消息，取得锁后立即释放", async () => {
  const { app, entry, conversations, follow, checkRelease } = await probeFixture();
  entry.needsProbe = false;
  const controller = new AbortController();
  const acquire = conversations.acquire.bind(conversations);
  conversations.acquire = async (...args) => {
    const lease = await acquire(...args);
    controller.abort();
    return lease;
  };
  app.getJam = async () => ({ status: "idle" });
  await assert.rejects(collect(follow("history", { signal: controller.signal })), { name: "AbortError" });
  await checkRelease();
});

test("探测响应的 jam 身份不匹配时不触发自动中断", async () => {
  const { app, follow, checkRelease } = await probeFixture();
  app.getJam = async () => ({ id: "unrelated", status: "waiting", ask: null });
  await assert.rejects(collect(follow()), { status: 503 });
  await checkRelease();
});

test("明确的拒绝状态优先于错误详情中的 missing 文本，保留映射", async () => {
  const { app, follow, checkRelease } = await probeFixture();
  const failure = new CapyError("region_unsupported", "denied", { detail: "missing permission" });
  app.getJam = async () => { throw failure; };
  await assert.rejects(collect(follow("previous")), (error) => error === failure);
  await checkRelease();
});

test("ConversationRegistry：markHeldToolsDisposed 与 isHostRestartedHeld 区分换代宿主与存活旧宿主", () => {
  const dir = mkdtempSync(join(tmpdir(), "capy-conv-restart-"));
  try {
    const store = new FileConversationStore({ dir });
    const h = "a".repeat(32);
    const tr = {
      sentCount: 2,
      prefixHash: h,
      rootHash: "b".repeat(32),
      count: 1,
      batchHash: "c".repeat(32),
      timedOut: false,
    };
    const hostA = new ConversationRegistry({ store, pid: 1001, isOwnerExited: (pid) => pid === 9999 });
    const entryA = hostA.bind("k", {
      jamId: "jam_1", accountKey: "user_1@org_1", orgId: "org_1",
      sentCount: 2, prefixHash: h, heldTool: true, toolRecovery: tr,
    });
    assert.equal(entryA.ownerPid, 1001);
    assert.equal(entryA.hostClosed, undefined);
    assert.equal(hostA.isHostRestartedHeld(entryA), false);

    // 另一进程加载：旧宿主 1001 仍存活且未 dispose，不得判定为换代
    const hostBAlive = new ConversationRegistry({ store, pid: 2002, isOwnerExited: () => false });
    assert.equal(hostBAlive.isHostRestartedHeld(hostBAlive.get("k")), false);
    // 另一进程 dispose 时不会误标非本进程加载的 held 条目
    hostBAlive.markHeldToolsDisposed();
    const hostBStillAlive = new ConversationRegistry({ store, pid: 2003, isOwnerExited: () => false });
    assert.equal(hostBStillAlive.isHostRestartedHeld(hostBStillAlive.get("k")), false);

    // 旧宿主 1001 已强杀退出（isOwnerExited 返回 true）：新宿主可安全判定为换代
    const hostBDead = new ConversationRegistry({ store, pid: 2004, isOwnerExited: (pid) => pid === 1001 });
    const loadedDead = hostBDead.get("k");
    assert.equal(hostBDead.isHostRestartedHeld(loadedDead), true);

    // 旧宿主 1001 正常 dispose：落盘 hostClosed=true，新宿主即使不靠 PID 也可判定为换代
    hostA.markHeldToolsDisposed();
    const hostBClosed = new ConversationRegistry({ store, pid: 2005, isOwnerExited: () => false });
    const loadedClosed = hostBClosed.get("k");
    assert.equal(loadedClosed.hostClosed, true);
    assert.equal(hostBClosed.isHostRestartedHeld(loadedClosed), true);

    // 重绑清掉 heldTool 后，ownerPid / hostClosed 同步清理且不再命中换代判定
    hostBClosed.bindIfCurrent("k", loadedClosed, { jamId: "jam_2", heldTool: false });
    const cleared = hostBClosed.get("k");
    assert.equal(cleared.ownerPid, undefined);
    assert.equal(cleared.hostClosed, undefined);
    assert.equal(hostBClosed.isHostRestartedHeld(cleared), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("回退分支：普通取消或流中断不清空已有 rewindPoints，后续同长度改问仍可自动分叉", async () => {
  const { app, calls } = makeApp();
  app.getJam = async () => ({ status: "idle" });
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  let failOnce = true;
  const realtime = {
    async* stream() {
      if (calls.send.length === 1 && failOnce) {
        failOnce = false;
        throw new Error("socket closed mid-stream");
      }
      yield { type: "delta", text: "ok" };
      yield { type: "done" };
    },
  };
  const { chat } = makeChat({ app, realtime, conversations });
  const sys = { role: "system", content: "sys" };
  const u1 = { role: "user", content: "turn 1" };
  const a1 = { role: "assistant", content: "ok" };
  const u2 = { role: "user", content: "turn 2" };
  const a2 = { role: "assistant", content: "ok" };
  const u3Side = { role: "user", content: "suggest next prompt" };
  const u3Real = { role: "user", content: "turn 3 real question" };
  const run = () => ({ modelId: "m", conversation: { sessionId: "cancel-rewind-s1" } });

  // Turn 1 成功
  await collect(chat.stream(session, { model: "m", messages: [sys, u1] }, run()));
  // Turn 2 首次流中断（keepForError=true, 无已结算工具批）
  const failed = await collect(chat.stream(session, { model: "m", messages: [sys, u1, a1, u2] }, run()));
  assert.equal(failed.at(-1).type, "error");
  // Turn 2 重试成功
  await collect(chat.stream(session, { model: "m", messages: [sys, u1, a1, u2] }, run()));
  // Turn 3 附带请求成功，sentCount=6
  await collect(chat.stream(session, { model: "m", messages: [sys, u1, a1, u2, a2, u3Side] }, run()));
  // Turn 3 同长度换新问题（messages=6, sentCount=6, mismatchIndex=5）：必须命中 rewindPoints 自动分叉成功
  const forked = await collect(chat.stream(session, { model: "m", messages: [sys, u1, a1, u2, a2, u3Real] }, run()));
  assert.deepEqual(forked, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.equal(calls.create.length, 2, "同长度改问应自动创建分叉线程，不再报 400 no_rewind_points");
});
