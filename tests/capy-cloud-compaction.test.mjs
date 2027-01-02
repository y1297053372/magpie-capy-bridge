import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { RealtimeClient } from "../src/capy/adapters/capy/realtime-client.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry, hashMessages, messageDigestsOf } from "../src/capy/application/conversation.mjs";
import { resolveToolTrackStrategy } from "../src/capy/application/legacy-tool-envelope.mjs";
import { findPostSendCompaction } from "../src/capy/application/thread-ops.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";
import { streamThreadTurn, withTurnLease } from "../src/capy/application/turn-stream.mjs";
import { CapyError, publicErrorMessage } from "../src/capy/domain/errors.mjs";

const metadata = { throughEventId: "boundary", triggeredBy: "auto", tokensBefore: 400_012 };
const summary = { text: "PRIVATE_SUMMARY_MARKER" };
const message = { kind: "message", id: "sent" };
const compact = { kind: "compact", id: "compact-current", state: "committed", payload: { ...metadata, summary } };
const notification = { type: "compact", ...metadata };
const done = { type: "done" };
const answer = { type: "delta", text: "完整答复" };
const end = { type: "run-end", status: "idle" };
const llm = event => ({ type: "llm-event", event });
const reply = llm({ type: "tool-call", name: "message_user", input: { state: "final", text: answer.text } });
const frame = (delta, jamId = "thread") => ({ type: "delta", jamId, delta });
const silent = () => new Promise(() => {});

// 生产计时器不保活进程，静默的离线源也没有真实 socket。用模拟时钟推进截止时间。
async function collectAtDeadline(t, stream, ms) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reading = Array.fromAsync(stream);
  await nextTurn();
  t.mock.timers.tick(ms);
  return reading;
}

test("事件投影只保留 compact 元数据，error 投影和 sendMessage 回执不变", async () => {
  const client = new CapyAppClient(assert.fail);
  const failure = { code: "example", message: "failed", retryable: false };
  client.json = async (_, route, init) => {
    if (init.method === "POST") return { id: message.id, deduped: true, summary };
    assert.match(route, /\/events\?/u);
    return { items: [
      { ...compact, payload: { ...compact.payload, message: summary.text, code: "ignored" } },
      { id: "flat", kind: "compact", ...metadata, summary },
      { id: "draft", kind: "compact", payload: { state: "pending", summary } },
      { id: "bad", kind: "compact", payload: { triggeredBy: summary.text, tokensBefore: -1, throughEventId: {} } },
      { id: "failure", kind: "error", payload: { ...failure, ...metadata, summary } },
    ] };
  };
  assert.deepEqual(await client.getJamEvents("sample", "org", "thread"), [
    { id: compact.id, kind: "compact", state: "committed", payload: metadata },
    { id: "flat", kind: "compact", payload: metadata },
    { id: "draft", kind: "compact", state: "pending", payload: {} },
    { id: "bad", kind: "compact", payload: {} },
    { id: "failure", kind: "error", payload: failure },
  ]);
  assert.deepEqual(await client.sendMessage("sample", "org", "thread", { text: "question" }),
    { id: message.id, deduped: true });
});

test("只读核验要求本次 message 或显式旧 ID 集合，拒绝截断、未提交和失败终态", () => {
  const evidence = { id: compact.id, ...metadata };
  const old = { ...compact, id: "old" };
  assert.deepEqual(findPostSendCompaction([old, message, compact], message.id), evidence);
  assert.deepEqual(findPostSendCompaction([old, { kind: "error" }, compact], undefined, new Set([old.id])), evidence);
  assert.equal(findPostSendCompaction([old], undefined, new Set([old.id])), undefined);
  assert.equal(findPostSendCompaction([old]), undefined);
  assert.equal(findPostSendCompaction([old], message.id, new Set()), undefined);
  for (const events of [
    [old, message], [{ ...message, kind: "other" }, compact], [message, { ...compact, state: "pending" }],
    [message, compact, { kind: "error" }], [message, compact, { kind: "failed" }],
    [message, compact, { kind: "run", state: "failed" }],
    [message, compact, { kind: "run-end", status: "failed" }],
  ]) assert.equal(findPostSendCompaction(events, message.id), undefined);
});

// 同一批消息可在消费者处理第一个 run-end 前全部到达。关闭连接会直接丢弃后面的帧。
function socketClient(onSubscribe) {
  const sockets = [];
  class Socket extends EventTarget {
    readyState = 1;
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(raw) {
      if (JSON.parse(raw).type === "subscribe") queueMicrotask(() => onSubscribe(this));
    }
    push(...frames) {
      for (const value of frames) {
        if (this.readyState === 1)
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
      }
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event("close"), { code: 1000 }));
    }
  }
  return { realtime: new RealtimeClient({ WebSocketImpl: Socket }), sockets };
}

test("实时 compact/compaction 只发内部事件，不串 jam、泄漏摘要或重置分步用量，普通订阅仍在 run-end 关闭", async () => {
  const { realtime, sockets } = socketClient(ws => ws.push(
    frame(llm({ type: "step-finish", usage: { outputTokens: 6 } })),
    frame(compact, "other"), frame({ ...compact, state: "pending" }),
    frame(compact), frame({ type: "compaction", ...metadata, summary }),
    frame(llm({ type: "reasoning-delta", kind: "compact", ...metadata, text: summary.text })),
    { ...frame(llm({ type: "text-delta", text: summary.text })), kind: "compact", ...metadata },
    { jamId: "thread", event: "compact", payload: compact.payload },
    frame(llm({ type: "finish", usage: { outputTokens: 6, inputTokens: 20 } })),
    frame(reply), frame(end), frame(compact),
  ));
  const events = await Array.fromAsync(realtime.stream({ jamId: "thread" }));
  assert.deepEqual(events, [
    { type: "usage", usage: { outputTokens: 6 } },
    notification, notification, notification, notification, notification,
    { type: "usage", usage: { inputTokens: 20 } }, answer, done,
  ]);
  assert.equal(sockets[0].readyState, 3);
});

const tools = [{ type: "function", function: {
  name: "bash", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
} }];
const hold = hub => hub.hold("thread", { handler: "bash", params: { command: "echo demo" } });

// 从复用决策之后进入生产流，使用真实租约、JWT 包装、JamSession、工具桥和会话提交。
function fixture(t, { realtime, bridge = false, history = [], receipt = { id: message.id, deduped: false } } = {}) {
  const hub = bridge ? new ToolBridgeHub({ batchMs: 1 }) : undefined;
  t.after(() => hub?.cancel("thread"));
  const conversations = new ConversationRegistry();
  const messages = [
    { role: "user", content: "first" }, { role: "assistant", content: "previous" },
    { role: "user", content: "question" },
  ];
  const entry = conversations.bind("key", {
    jamId: "thread", sentCount: 1, prefixHash: hashMessages(messages.slice(0, 1)), replyHash: "previous",
  });
  const controller = new AbortController();
  const calls = { sent: [], interrupted: [], probes: [], streams: [], logs: [] };
  const app = {
    async sessionJwt() { return "sample"; },
    async sendMessage(_, org, jamId) { calls.sent.push(jamId); return receipt; },
    async interruptJam(_, org, jamId) { calls.interrupted.push(jamId); },
    async getJamEvents(_, org, jamId, signal, clientId, retry) {
      calls.probes.push({ jamId, retry });
      return typeof history === "function" ? history(signal) : history;
    },
  };
  const options = {
    app, clock: { now: Date.now }, ids: { uuid: () => "client-key" }, conversations,
    toolBridge: hub, tools: new PromptToolBridge(), toolsEnabled: true,
    cloudCompactionWaitMs: 100, cloudCompactionProbeMs: 100,
    logger: { event(name, data) { calls.logs.push({ name, data }); } },
    realtime: typeof realtime === "function" ? {
      async* stream(params) {
        calls.streams.push(params.jamId);
        params.onSubscribed?.();
        yield* realtime(calls.streams.length, params, hub);
      },
    } : realtime,
  };
  const request = { model: "demo", messages, tools: bridge ? tools : undefined };
  const run = { signal: controller.signal, realUsage: {} };
  const session = { orgId: "org", clerk: { sessionId: "session" } };
  const chat = new ChatUseCase(options);
  const track = resolveToolTrackStrategy({ options, request, run });
  const reuse = {
    reused: true, entry, key: "key", reuseAllowed: true, historyKind: "matched", declaredScope: "scope",
    inputDigests: () => messageDigestsOf(messages), deltaMessages: messages.slice(-1),
    hasPending: id => hub?.hasPending(id), hasReservation: () => false,
  };
  const ctx = {
    chat, options, session, request, run, track, reuse, withJwt: chat.withFreshJwt.bind(null, session),
    modelId: request.model, attachmentTypes: new Map(), files: [], prompt: "question", continuation: false,
    ...track.delivery(bridge, false),
  };
  const stream = withTurnLease(ctx, async function* (acquire, release) {
    reuse.acquired = await acquire(reuse.key);
    ctx.release = release;
    yield* streamThreadTurn(ctx);
  });
  return { ctx, calls, stream, entry, controller, hub, conversations };
}

function assertContinued({ calls, entry, ctx, conversations }, source) {
  assert.deepEqual(calls.sent, ["thread"]);
  assert.deepEqual(calls.interrupted, []);
  assert.equal(conversations.get("key"), entry);
  assert.equal(entry.busy, false);
  assert.equal(entry.sentCount, 3);
  assert.equal(entry.prefixHash, hashMessages(ctx.request.messages));
  assert.deepEqual(calls.logs.filter(item => item.name.startsWith("cloud_compaction_")), [
    { name: "cloud_compaction_observed", data: { jamId: "thread", triggeredBy: "auto", tokensBefore: 400_012, source } },
    { name: "cloud_compaction_continued", data: { jamId: "thread" } },
  ]);
  assert.doesNotMatch(JSON.stringify(calls.logs), /PRIVATE_SUMMARY_MARKER/u);
}

test("附件失败不遮蔽压缩空边界，原订阅续流时迟到成功不能抢占新答复", async t => {
  const call = { id: "pending", name: "message_user" };
  const { realtime, sockets } = socketClient(ws => ws.push(
    frame(llm({ ...call, type: "tool-call", input: { state: "final", text: "不可见", files: ["file"] } })),
    frame(llm({ ...call, type: "tool-error", message: "failed" })),
    frame(compact), frame(end), frame({ type: "run-start" }),
    frame(llm({ ...call, type: "tool-result", result: { success: true } })), frame(reply), frame(end),
  ));
  const fx = fixture(t, { realtime, bridge: true });
  assert.deepEqual(await Array.fromAsync(fx.stream), [answer, done]);
  assert.equal(sockets.length, 1);
  assert.equal(fx.ctx.delivery.outcome.replyText, answer.text);
  assert.equal(fx.ctx.delivery.outcome.kind, "text");
  assert.equal(fx.calls.probes.length, 0);
  assertContinued(fx, "realtime");
});

test("唯一附件候选在正常 run-end 保留文字，不误报空答复或触发压缩核验", async t => {
  const { realtime } = socketClient(ws => ws.push(
    frame(llm({ ...reply.event, id: "only", input: { ...reply.event.input, files: ["file"] } })), frame(end),
  ));
  const fx = fixture(t, { realtime, bridge: true });
  assert.deepEqual(await Array.fromAsync(fx.stream), [answer, done]);
  assert.equal(fx.ctx.delivery.outcome.replyText, answer.text);
  assert.equal(fx.ctx.delivery.outcome.hasText, true);
  assert.equal(fx.calls.probes.length, 0);
  assert.equal(fx.calls.logs.find(l => l.data.action === "fallback").data.reason, "unconfirmed_text");
});

test("A 原订阅跨越空 run-end，紧接的 message_user 正文完整交付，回执和用量保留", async t => {
  const { realtime, sockets } = socketClient(ws => ws.push(
    frame(compact), frame(end), frame({ type: "run-start" }),
    frame(llm({ type: "step-finish", usage: { outputTokens: 7 } })),
    frame(reply), frame({ type: "run-end", status: "done" }),
  ));
  const receipt = { id: message.id, deduped: true };
  const fx = fixture(t, { realtime, bridge: true, receipt });
  assert.deepEqual(await Array.fromAsync(fx.stream), [answer, done]);
  assert.deepEqual(fx.ctx.sentReceipt, receipt);
  assert.deepEqual(fx.ctx.run.realUsage, { samples: 1, completionTokens: 7 });
  assert.equal(fx.calls.probes.length, 0);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].readyState, 3);
  assertContinued(fx, "realtime");
});

test("turn-end 先结算再收到空 run-end，不提前关闭续流或重置等待窗口", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { realtime, sockets } = socketClient(ws => {
    ws.push(frame(compact), frame({ type: "turn-end", outcome: "settled" }));
    t.mock.timers.tick(realtime.settleMs);
    ws.push(frame(end), frame(reply), frame(end));
  });
  const fx = fixture(t, { realtime });
  assert.deepEqual(await Array.fromAsync(fx.stream), [answer, done]);
  assert.equal(sockets.length, 1);
  assertContinued(fx, "realtime");
});

test("空边界后服务端正常关停，允许在原窗口续订一次，不触发实时连接退避", async t => {
  const { realtime, sockets } = socketClient(ws => {
    if (sockets.length === 1) {
      ws.push(frame(compact), frame(end));
      // 等消费方挂好下一次 next 后再关停，验证无值的 finish 也能唤醒读取。
      setImmediate(() => ws.close());
    } else {
      ws.push(frame(reply), frame(end));
    }
  });
  const fx = fixture(t, { realtime });
  assert.deepEqual(await Array.fromAsync(fx.stream), [answer, done]);
  assert.equal(sockets.length, 2);
  for (const ws of sockets) {
    assert.equal(ws.readyState, 3);
    for (const type of ["open", "close", "error", "message"])
      assert.equal(getEventListeners(ws, type).length, 0);
  }
  assert.equal(realtime.isAvailable(), true);
  assertContinued(fx, "realtime");
});

test("B 仅事件列表证实本轮压缩，单次订阅结束后只续订同一 jam，工具桥交付并保留回填点", async t => {
  const fx = fixture(t, {
    bridge: true, history: [message, compact],
    async *realtime(attempt, { signal }, hub) {
      if (attempt === 1) { yield done; return; }
      hold(hub);
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  const events = await Array.fromAsync(fx.stream);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "tool");
  assert.equal(events[0].calls[0].name, "bash");
  assert.equal(fx.entry.heldTool, true);
  assert.equal(fx.entry.toolRecovery.count, 1);
  assert.ok(fx.hub.contextOf("thread").offeredCallIds.has(events[0].calls[0].id));
  assert.deepEqual(fx.calls.streams, ["thread", "thread"]);
  assert.deepEqual(fx.calls.probes, [{ jamId: "thread", retry: { maxRetries: 0 } }]);
  assertContinued(fx, "events");
});

test("只读核验期间原连接已收到下一轮正文，查询完成后不丢失也不重复", async t => {
  const { realtime, sockets } = socketClient(ws => ws.push(frame(end)));
  const fx = fixture(t, { realtime, history() {
    sockets[0].push(frame(reply), frame(end));
    return [message, compact];
  } });
  assert.deepEqual(await Array.fromAsync(fx.stream), [answer, done]);
  assert.equal(sockets.length, 1);
  assert.equal(fx.calls.probes.length, 1);
  assertContinued(fx, "events");
});

for (const [label, history] of [
  ["C 旧压缩在投递之前", [compact, message]],
  ["本轮消息已被分页截断", [compact]],
  ["压缩后失败", [message, compact, { kind: "error" }]],
  ["F 普通空结束", []],
  ["只读探测超时", silent],
  ["只读探测失败", () => { throw new Error("offline"); }],
]) {
  test(label + "保持原空结束错误与中断行为", async t => {
    const fx = fixture(t, { history, realtime: () => [done] });
    fx.ctx.options.cloudCompactionProbeMs = 5;
    const events = history === silent ? await collectAtDeadline(t, fx.stream, 5) : await Array.fromAsync(fx.stream);
    assert.deepEqual(events.map(event => event.type), ["error"]);
    assert.equal(events[0].error.kind, "upstream_unavailable");
    assert.equal(events[0].error.retryable, true);
    assert.equal(fx.calls.probes.length, 1);
    assert.equal(fx.ctx.cloudCompaction, undefined);
    assert.deepEqual(fx.calls.streams, ["thread"]);
    assert.deepEqual(fx.calls.interrupted, ["thread"]);
    assert.equal(fx.entry.needsProbe, true);
  });
}

for (const bridge of [false, true]) {
  test("D 已确认压缩后静默超时，不中断、不推进、不允许自动重投，工具桥 " + bridge, async t => {
    const fx = fixture(t, { bridge, async *realtime() {
      yield { ...notification, summary };
      yield done;
      await silent();
    } });
    fx.ctx.options.cloudCompactionWaitMs = 5;
    const previous = fx.entry.prefixHash;
    const events = await collectAtDeadline(t, fx.stream, 5);
    assert.deepEqual(events.map(event => event.type), ["error"]);
    const { error } = events[0];
    assert.ok(error instanceof CapyError);
    assert.equal(error.kind, "upstream_error");
    assert.equal(error.status, 502);
    assert.equal(error.retryable, false);
    assert.equal(fx.ctx.delivery.outcome.phase, "failed");
    assert.equal(fx.ctx.delivery.outcome.upstreamEnded, true);
    assert.match(error.message, /上下文自动压缩.*原消息已送达.*避免重复提交/u);
    assert.equal(publicErrorMessage(error), error.message);
    assert.doesNotMatch(JSON.stringify([fx.calls, fx.ctx.cloudCompaction, error.message]), /PRIVATE_SUMMARY_MARKER/u);
    assert.deepEqual(fx.calls.sent, ["thread"]);
    assert.deepEqual(fx.calls.interrupted, []);
    assert.equal(fx.calls.probes.length, 0);
    assert.equal(fx.conversations.get("key"), fx.entry);
    assert.equal(fx.entry.sentCount, 1);
    assert.equal(fx.entry.prefixHash, previous);
    assert.equal(fx.entry.replyHash, "previous");
    assert.equal(fx.entry.needsProbe, true);
    assert.equal(fx.entry.busy, false);
  });

  test("E 续流等待期间主动取消，立即中断一次并归还租约，工具桥 " + bridge, async t => {
    const waiting = Promise.withResolvers();
    const fx = fixture(t, { bridge, async *realtime() {
      yield notification;
      yield done;
      waiting.resolve();
      await silent();
    } });
    const read = fx.stream.next();
    await waiting.promise;
    assert.equal(fx.ctx.delivery.phase, "waiting_compaction");
    fx.controller.abort();
    await assert.rejects(read, { name: "AbortError" });
    assert.equal(fx.ctx.delivery.outcome.phase, "cancelled");
    assert.deepEqual(fx.calls.sent, ["thread"]);
    assert.deepEqual(fx.calls.interrupted, ["thread"]);
    assert.equal(fx.entry.needsProbe, true);
    assert.equal(fx.entry.busy, false);
    assert.equal(fx.entry.sentCount, 1);
  });
}

test("连续两个空结束不重开等待窗口", async t => {
  const fx = fixture(t, { realtime: () => [notification, done] });
  const [event] = await Array.fromAsync(fx.stream);
  assert.equal(event.error.retryable, false);
  assert.deepEqual(fx.calls.streams, ["thread", "thread"]);
  assert.deepEqual(fx.calls.sent, ["thread"]);
  assert.deepEqual(fx.calls.interrupted, []);
  assert.equal(fx.calls.logs.filter(item => item.name === "cloud_compaction_observed").length, 1);
});

test("续订后连续三个 empty_run_end 仍在第一次空结束的截止时间收敛", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const boundary = { type: "empty_run_end" };
  const beforeDeadline = Promise.withResolvers();
  const fx = fixture(t, { async *realtime(attempt, { signal }) {
    if (attempt === 1) {
      yield notification;
      yield boundary;
      return;
    }
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(3);
      yield boundary;
    }
    beforeDeadline.resolve(signal);
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  } });
  fx.ctx.options.cloudCompactionWaitMs = 10;
  const reading = Array.fromAsync(fx.stream);
  const signal = await Promise.race([beforeDeadline.promise, reading]);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  const events = await reading;
  assert.deepEqual(events.map(event => event.type), ["error"]);
  assert.equal(events[0].error.retryable, false);
  assert.deepEqual(fx.calls.streams, ["thread", "thread"]);
  assert.deepEqual(fx.calls.sent, ["thread"]);
  assert.deepEqual(fx.calls.interrupted, []);
});

for (const probe of [true, false]) {
  test((probe ? "取消核验后 getJamEvents" : "续流超时后 iterator.next") + " 的迟到拒绝不会触发 unhandledRejection", async t => {
    const unhandled = [];
    const capture = reason => unhandled.push(reason);
    process.on("unhandledRejection", capture);
    t.after(() => process.off("unhandledRejection", capture));
    const started = Promise.withResolvers();
    const late = Promise.withResolvers();
    const fx = fixture(t, {
      history(signal) {
        started.resolve(signal);
        return late.promise;
      },
      async *realtime(_, { signal }) {
        if (!probe) yield notification;
        yield done;
        if (!probe) {
          started.resolve(signal);
          await late.promise;
        }
      },
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const reading = fx.stream.next();
    const signal = await started.promise;
    if (probe) {
      fx.controller.abort();
      await assert.rejects(reading, { name: "AbortError" });
    } else {
      t.mock.timers.tick(fx.ctx.options.cloudCompactionWaitMs);
      assert.equal((await reading).value.error.retryable, false);
      await fx.stream.return();
    }
    assert.equal(signal.aborted, true);
    assert.equal(getEventListeners(signal, "abort").length, 0);
    late.reject(new Error("late failure"));
    await nextTurn();
    assert.deepEqual(unhandled, []);
    assert.deepEqual(fx.calls.interrupted, probe ? ["thread"] : []);
    assert.equal(fx.entry.busy, false);
  });
}

test("只读查询期间取消会终止查询并按主动取消收尾", async t => {
  const probing = Promise.withResolvers();
  const fx = fixture(t, { realtime: () => [done], history(signal) {
    probing.resolve(signal);
    return silent();
  } });
  const read = fx.stream.next();
  const signal = await probing.promise;
  fx.controller.abort();
  await assert.rejects(read, { name: "AbortError" });
  assert.equal(signal.aborted, true);
  assert.deepEqual(fx.calls.interrupted, ["thread"]);
  assert.equal(fx.entry.busy, false);
});

test("首次空结束之后的 failed 仍由 jamFailure 按真实终态映射", async t => {
  const fx = fixture(t, {
    realtime: () => [notification, done, { type: "failed" }],
    history: [{ kind: "error", payload: { code: "quota", message: "额度不足" } }],
  });
  fx.ctx.options.app.getJam = async () => ({ status: "failed" });
  const [event] = await Array.fromAsync(fx.stream);
  assert.equal(event.error.kind, "insufficient_quota");
  assert.equal(fx.calls.probes.length, 1);
  assert.deepEqual(fx.calls.interrupted, ["thread"]);
});

test("新线程忽略内部压缩通知，普通正文不触发只读查询和续订", async t => {
  const fx = fixture(t, { realtime: () => [notification, answer, done] });
  Object.assign(fx.ctx.reuse, { reused: false, checks: {}, startGeneration: fx.entry.generation, deviceId: "device" });
  fx.ctx.options.ids.ulid = () => "new";
  fx.ctx.options.app.createJam = async () => ({ id: "new", primaryMachine: { kind: "device" }, ask: null });
  assert.deepEqual(await Array.fromAsync(fx.stream), [answer, done]);
  assert.deepEqual(fx.calls.sent, []);
  assert.equal(fx.calls.probes.length, 0);
  assert.deepEqual(fx.calls.streams, ["new"]);
});

test("F 仅推理没有最终答复仍报错，不交付伪造正文", async t => {
  const reasoning = { type: "reasoning", text: "thought" };
  const fx = fixture(t, { realtime: () => [reasoning, done] });
  const events = await Array.fromAsync(fx.stream);
  assert.deepEqual(events.map(event => event.type), ["reasoning", "error"]);
  assert.equal(events[1].error.kind, "upstream_error");
  assert.match(events[1].error.message, /未收到最终答复/u);
  assert.deepEqual(fx.calls.interrupted, []);
});

for (const duringWait of [false, true]) {
  test("F 真实 error 原样交付，不触发额外核验，已进入续流 " + duringWait, async t => {
    const error = new CapyError("insufficient_quota", "额度不足");
    const fx = fixture(t, { realtime: () => [notification, ...duringWait ? [done] : [], { type: "error", error }] });
    const events = await Array.fromAsync(fx.stream);
    assert.deepEqual(events, [{ type: "error", error }]);
    assert.equal(events[0].error, error);
    assert.equal(fx.calls.probes.length, 0);
    assert.deepEqual(fx.calls.interrupted, ["thread"]);
  });
}

test("已挂起工具在空结束优先交付，不启动压缩查询或等待", async t => {
  const fx = fixture(t, { bridge: true, async *realtime(_, params, hub) {
    hold(hub);
    yield done;
  } });
  const [event] = await Array.fromAsync(fx.stream);
  assert.equal(event.type, "tool");
  assert.equal(fx.entry.heldTool, true);
  assert.equal(fx.calls.probes.length, 0);
  assert.deepEqual(fx.calls.interrupted, []);
});

for (const exclusion of ["缺少有效回执", "recoveryTextOnly", "compaction_summary"]) {
  test(exclusion + " 不启动续流", async t => {
    const fx = fixture(t, { realtime: () => [notification, done], receipt: { id: exclusion === "缺少有效回执" ? " " : message.id } });
    if (exclusion === "recoveryTextOnly") fx.ctx.run.recoveryTextOnly = true;
    if (exclusion === "compaction_summary") fx.ctx.reuse.historyKind = exclusion;
    const [event] = await Array.fromAsync(fx.stream);
    assert.equal(event.error.kind, "upstream_unavailable");
    assert.equal(fx.calls.probes.length, 0);
    assert.deepEqual(fx.calls.streams, ["thread"]);
    assert.deepEqual(fx.calls.interrupted, ["thread"]);
  });
}
