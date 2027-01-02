import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
  createNativeToolTracker, createToolBridgeLifecycle, nativeToolCallOf, nativeToolClientStatus,
  NATIVE_TOOL_LIMIT, settleMatchedResults, toolFollowUp, watchDeviceStall,
} from "../src/capy/application/tool-session.mjs";
import { buildTurnInput } from "../src/capy/application/turn-projection.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { latestToolReturn } from "../src/capy/application/tool-recovery.mjs";
import { turnEventOf } from "../src/capy/domain/thread-fsm.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { BRIDGEABLE } from "../src/capy/application/tool-mapping.mjs";
import { hashDigests } from "../src/capy/application/conversation.mjs";
import { CapyError, unconfirmedToolResult } from "../src/capy/domain/errors.mjs";

const result = toolCallId => ({ role: "tool", toolCallId, content: "result-" + toolCallId });
const pending = callId => ({ callId, deliveryId: "delivery-" + callId });
const user = content => ({ role: "user", content });
const image = data => user([
  { type: "text", text: "Attached image(s) from tool result:" },
  { type: "image_url", url: "data:image/png;base64," + data },
]);

function fixture({ continuation = true, interrupt, finalizeThread, toolBridgeActive = true } = {}) {
  const abort = new AbortController();
  const run = { signal: abort.signal };
  const turn = {};
  const trace = [];
  const logs = [];
  const logger = { event: (...args) => logs.push(args) };
  const ids = ["a", "b"];
  const context = {
    pending: new Map(ids.map(id => [id, pending(id)])),
    clientRoot: "demo", clientTools: [], offeredCallIds: new Set(ids),
  };
  const session = {
    queue: { closed: false }, realtime: {}, opened: true,
    waitSubscribed: async () => true,
    close() { trace.push("abort"); },
    push(event) { trace.push(["push", event]); },
  };
  const hub = {
    current: null,
    sessionFor(id, options) {
      assert.equal(id, "jam");
      assert.equal(options.realtime, session.realtime);
      this.current = session;
      return session;
    },
    sessionOf: () => hub.current,
    closeSession(id, expected) {
      assert.equal(id, "jam");
      assert.equal(expected, session);
      trace.push("close");
      if (this.current === expected) this.current = null;
    },
    contextOf: () => context,
    findByCallId: id => context.pending.get(id),
    pendingFor: () => [...context.pending.values()],
    delivery: (...args) => trace.push(args),
    settle(id, call, value) {
      assert.equal(id, "jam");
      trace.push(["settle", call, value]);
      return context.pending.delete(call);
    },
    fail(id, call, message) {
      assert.equal(id, "jam");
      trace.push(["fail", call, message]);
      context.pending.delete(call);
    },
    unregister: (id, message) => trace.push(["unregister", id, message]),
  };
  const bridge = createToolBridgeLifecycle({
    hub, jamId: "jam", toolBridgeActive, requestNo: 7, continuation, run, turn,
    nativeToolGuard: { unblock: id => trace.push(["unblock", id]) },
    hasPending: () => context.pending.size > 0,
    hasReservation: () => context.reserved,
    finalizeThread: finalizeThread ?? ((...args) => trace.push(["finalize", ...args])),
    interrupt: interrupt ?? (() => assert.fail("unexpected interrupt")),
  });
  const results = ids.map(result);
  const batch = {
    recheckReturn: () => trace.push("recheck"),
    returnBatch: { results, userTail: false }, deliveredCallIds: new Set(ids), deltaMessages: results,
    entry: {
      prefixHash: "prefix", sentCount: 3,
      toolRecovery: {
        prefixHash: "prefix", sentCount: 3, count: ids.length,
        batchHash: hashDigests(ids), rootHash: hashDigests([context.clientRoot]),
      },
    },
    bridgeClientRoot: "fallback", nativeBridgeEvents: true, declaredScope: true, incremental: false,
    clock: { now: () => 100 }, logger,
  };
  const open = () => bridge.openSession({ realtime: session.realtime });
  const settle = () => bridge.settleToolReturn(batch);
  return { abort, run, turn, trace, logs, logger, context, session, hub, bridge, batch, open, settle };
}

const upstream = new CapyError("rate_limited", "synthetic", { retryAfterMs: 123 });
for (const [reason, state] of [
  ["upstream_error", { subscriptionError: upstream }],
  ["auth_failed", { subscriptionError: { code: "realtime_auth_failed" } }],
  ["connect_timeout", { subscriptionError: { code: "realtime_connect_timeout" } }],
  ["connect_timeout", { opened: false, realtime: { connectTimeoutMs: 500 } }],
  ["connection_closed", { subscriptionError: { code: "realtime_closed" } }],
  ["connection_error", { subscriptionError: new Error("synthetic") }],
  ["session_closed", { closed: true }],
  ["stream_ended", { queue: { closed: true } }],
  ["ack_timeout", {}],
]) {
  test("订阅未确认仅记脱敏字段并保留原批 " + reason + (state.opened === false ? "（未握手）" : ""), async () => {
    const f = fixture();
    let now = 100;
    f.batch.clock.now = () => now;
    Object.assign(f.session, state, { waitSubscribed: async () => { now += 17; return false; } });
    f.open();
    await assert.rejects(f.settle(), error => {
      if (state.subscriptionError === upstream) {
        assert.equal(error, upstream);
        assert.equal(error.retryAfterMs, 123);
      } else {
        assert.ok(error instanceof CapyError);
        assert.equal(error.kind, "upstream_unavailable");
        assert.equal(error.cause, state.subscriptionError);
        assert.equal(error.message, "实时订阅未确认，工具结果尚未回填。请稍后重试回填，不要重复执行工具。");
      }
      return true;
    });
    f.bridge.detachAbort();
    f.bridge.finishBridge();
    assert.equal(f.bridge.preservePending, true);
    assert.equal(f.bridge.batchSettled, false);
    assert.deepEqual([...f.context.pending.keys()], ["a", "b"]);
    assert.deepEqual(f.trace, ["recheck", "close"]);
    assert.deepEqual(f.logs, [["bridge_subscription_failed", { request: 7, count: 2, reason, elapsedMs: 17 }]]);
  });
}

test("无活动桥且未配置 hub 时可读取空上下文，收尾仍解除设备保护", () => {
  const unblocked = [];
  const bridge = createToolBridgeLifecycle({
    jamId: "jam", toolBridgeActive: false, turn: { guardSticky: false },
    nativeToolGuard: { unblock: id => unblocked.push(id) },
  });
  assert.equal(bridge.context, undefined);
  bridge.finishBridge();
  bridge.finishBridge();
  assert.deepEqual(unblocked, ["jam"]);
});

test("已打开或已结束的生命周期拒绝再次打开订阅", () => {
  const f = fixture({ continuation: false });
  f.open();
  const rejected = { kind: "invalid_request", status: 409, retryable: false, message: /工具可能已执行/u };
  assert.throws(f.open, rejected);
  assert.equal(f.hub.current, f.session);
  f.bridge.detachAbort();
  f.bridge.finishBridge();
  assert.throws(f.open, rejected);
  assert.equal(f.hub.current, null);
  assert.equal(getEventListeners(f.run.signal, "abort").length, 0);
  const unopened = fixture({ continuation: false });
  unopened.bridge.finishBridge();
  assert.throws(unopened.open, rejected);
  assert.equal(unopened.hub.current, null);
});

test("空 jamId 收尾幂等，既不访问工具桥也不解除设备保护", () => {
  const unused = new Proxy({}, { get: () => assert.fail("unexpected access") });
  const bridge = createToolBridgeLifecycle({
    jamId: "", toolBridgeActive: true, hub: unused, nativeToolGuard: unused, turn: {},
  });
  bridge.finishBridge();
  bridge.finishBridge();
  assert.equal(bridge.finished, true);
});

test("确认时订阅已替换，按旧实例关闭且不结算，时钟回拨不记负值", async () => {
  const f = fixture();
  const replacement = {};
  f.session.waitSubscribed = async () => {
    f.session.subscribed = true;
    f.hub.current = replacement;
    f.batch.clock.now = () => 50;
    return true;
  };
  f.open();
  await assert.rejects(f.settle(), { status: 503 });
  f.bridge.finishBridge();
  assert.equal(f.hub.current, replacement);
  assert.deepEqual(f.trace, ["recheck", "close"]);
  assert.deepEqual(f.logs, [["bridge_subscription_failed", { request: 7, count: 2, reason: "session_closed", elapsedMs: 0 }]]);
});

test("等待期间原批失效，复核错误优先于订阅故障", async () => {
  const f = fixture();
  const stale = new CapyError("invalid_request", "stale");
  f.session.waitSubscribed = async () => false;
  f.batch.recheckReturn = () => { throw stale; };
  f.open();
  await assert.rejects(f.settle(), error => error === stale);
  f.bridge.finishBridge();
  assert.deepEqual(f.trace, ["close"]);
  assert.deepEqual(f.logs, []);
  assert.equal(f.context.pending.size, 2);
});

test("订阅前和等待中取消都不结算，也不记订阅故障", async () => {
  const early = fixture();
  early.abort.abort();
  assert.throws(early.open, { name: "AbortError" });
  early.bridge.detachAbort();
  early.bridge.finishBridge();
  assert.deepEqual(early.trace, ["close"]);
  const f = fixture();
  const ack = Promise.withResolvers();
  f.session.waitSubscribed = () => ack.promise;
  f.open();
  assert.equal(f.bridge.queue, f.session.queue);
  assert.equal(getEventListeners(f.run.signal, "abort").length, 1);
  const waiting = f.settle();
  f.abort.abort();
  ack.resolve(true);
  await assert.rejects(waiting, { name: "AbortError" });
  f.bridge.detachAbort();
  f.bridge.finishBridge();
  assert.deepEqual(f.trace, ["abort", "close"]);
  assert.deepEqual(f.logs, []);
  assert.equal(f.context.pending.size, 2);
  assert.equal(getEventListeners(f.run.signal, "abort").length, 0);
});

test("emitHeldCalls 即使无需限幅也按计划交付，拒绝已撤回的声明", t => {
  const hub = new ToolBridgeHub();
  const jam = "emit-plan";
  t.after(() => hub.cancel(jam));
  const tools = [{ name: "lookup" }, { name: "removed" }];
  hub.register(jam, { clientTools: tools });
  const held = tools.map(({ name }) => hub.hold(jam, {
    handler: "mcp_call", params: { name, arguments: { query: "original" } },
  }));
  const [first, removed] = held.map(({ callId }) => hub.findByCallId(callId));
  const calls = hub.callsForDelivery(jam, hub.flushHeld(jam));
  hub.register(jam, { clientTools: [tools[0]] });
  const commits = [];
  const bridge = createToolBridgeLifecycle({
    hub, jamId: jam, run: {}, turn: {},
    finalizeThread(held, failed, batch) { commits.push(structuredClone(batch)); },
  });
  const events = calls.map(call => ({ ...call, name: "other", arguments: "{}" }));
  const { value } = bridge.emitHeldCalls(events, { clearFallbackTimers() {} }).next();
  const expected = [{ id: first.callId, name: first.plan.targetName, arguments: first.plan.encodedArgs }];
  assert.deepEqual(value.calls, expected);
  assert.deepEqual(commits, [expected]);
  assert.deepEqual(hub.contextOf(jam).offeredCallIds, new Set([first.callId]));
  assert.equal(removed.completion.settlementReason, "declaration_changed");
});

test("多次入队合并交付按最终批次报告一次，媒体按计划和调用编号结算", t => {
  const hub = new ToolBridgeHub();
  const jam = "merged-plan";
  t.after(() => hub.cancel(jam));
  const tools = [{ name: "lookup" }, { name: "read_image" }];
  const context = hub.register(jam, { clientTools: tools });
  hub.markToolsReported(jam, ["lookup"]);
  const replies = [];
  const hold = (name, args = {}) => hub.hold(jam, {
    handler: "mcp_call", params: { name, arguments: args }, respond: ({ result }) => replies.push(result),
  }).callId;
  const imageId = hold("read_image", { path: "original.png" });
  const first = hold("lookup");
  const calls = hub.flushHeld(jam);
  const last = hold("lookup");
  const bridge = createToolBridgeLifecycle({ hub, jamId: jam, run: {}, turn: {}, finalizeThread() {} });
  bridge.emitHeldCalls([...calls, ...hub.flushHeld(jam)], { clearFallbackTimers() {} }).next();
  assert.equal(hub.findByCallId(imageId).plan.mediaMode, "image");
  const fresh = Array.from({ length: 41 }, (_, index) => ({ name: "new_" + index }));
  hub.register(jam, { clientTools: [...tools, ...fresh] });
  const batch = [imageId, first, last].map(result);
  const delta = [batch[0], image("AA=="), batch[1], image("AQ=="), batch[2]];
  settleMatchedResults(hub, jam, 1, batch, delta);
  assert.equal(replies[0].kind, "media");
  assert.equal(replies[0].bytes, "AA==");
  assert.equal(replies[0].name, "original.png");
  assert.match(replies[1].content[0].text, /客户端工具已更新/u);
  assert.equal(replies[2].content[0].text, batch[2].content);
  assert.equal(context.reportedToolNames.has("new_40"), false);
});

test("真实回填保留 isError 三态，明确成功的工具正文可以以 Error: 开头", t => {
  const hub = new ToolBridgeHub();
  const jam = "settle-status";
  t.after(() => hub.cancel(jam));
  hub.register(jam, { clientTools: [{ name: "lookup" }] });
  const replies = [];
  const results = [false, undefined, true].map((flag, i) => {
    const { callId } = hub.hold(jam, { handler: "mcp_call", params: { name: "lookup", arguments: {} },
      respond: ({ result }) => replies.push(result) });
    return { role: "tool", toolCallId: callId, content: i === 2 ? "ok" : "Error: literal text",
      ...flag !== undefined ? { isError: flag } : {} };
  });
  const calls = hub.callsForDelivery(jam, hub.flushHeld(jam));
  assert.equal(calls.length, 3);
  settleMatchedResults(hub, jam, 1, results, results);
  assert.deepEqual(replies.map(item => item.isError), [false, true, true]);
  assert.equal(replies[0].content[0].text, "Error: literal text");
});

test("toolFollowUp 复用原批事实，不重读追问，切片后仍按当前数组选择下标", () => {
  const results = [result("a"), result("b")];
  const echo = user(image("AA==").content.slice(1));
  let reads = 0;
  const follow = { role: "user", get content() { reads++; return "继续"; } };
  const messages = [user("目标"), results[0], results[1], echo, user(" "), follow];
  const facts = buildTurnInput(messages);
  const expected = toolFollowUp(results, messages);
  assert.deepEqual(expected, { indexes: new Set([5]), messages: [follow] });
  reads = 0;
  assert.deepEqual(toolFollowUp(results, messages, facts), expected);
  assert.equal(reads, 0);
  const delta = messages.slice(1);
  assert.deepEqual(toolFollowUp(results, delta, facts), { indexes: new Set([4]), messages: [follow] });
  assert.deepEqual(toolFollowUp(results, delta, facts.slice(1)), toolFollowUp(results, delta));
});

test("同一订阅确认并复核后只结算一次，合成图片按编号匹配，追问按原下标独立返回", async () => {
  const f = fixture();
  const ack = Promise.withResolvers();
  f.session.waitSubscribed = () => ack.promise;
  f.context.pending.get("a").image = true;
  const [a, b] = f.batch.returnBatch.results;
  b.isError = true;
  f.batch.deltaMessages = [a, image("AA=="), b, image("AQ=="), user("  one "), user(" "), user(" two")];
  f.batch.returnBatch.userTail = true;
  f.open();
  const waiting = f.settle();
  await assert.rejects(f.settle(), unconfirmedToolResult());
  assert.deepEqual(f.trace, []);
  assert.equal(f.bridge.preservePending, true);
  ack.resolve(true);
  const followUp = await waiting;
  assert.deepEqual([...followUp.indexes], [4, 6]);
  assert.deepEqual(followUp.messages, [user("  one "), user(" two")]);
  await assert.rejects(f.settle(), unconfirmedToolResult());
  assert.deepEqual(f.trace, [
    "recheck",
    ["matched", { request: 7, call: "delivery-a" }],
    ["settle", "a", { content: "result-a", isError: undefined, images: [{ mediaType: "image/png", data: "AA==" }] }],
    ["matched", { request: 7, call: "delivery-b" }],
    ["settle", "b", { content: "result-b", isError: true }],
  ]);
  assert.equal(f.bridge.preservePending, false);
  assert.equal(f.bridge.batchSettled, false);
});

for (const outcome of ["写回", "超时", "取消"]) {
  test("工具结果缓冲时追问等待实际写回，宽限期内" + outcome, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture();
    const completion = { delivered: false };
    f.context.pending.get("a").completion = completion;
    f.batch.returnBatch.userTail = true;
    f.batch.deltaMessages = [...f.batch.returnBatch.results, user("next")];
    f.batch.unwrittenResultGraceMs = 50;
    f.open();
    const waiting = f.settle();
    await new Promise(setImmediate);
    assert.equal(completion.listeners.size, 1);
    if (outcome === "写回") {
      completion.delivered = true;
      for (const callback of completion.listeners) callback();
      assert.deepEqual((await waiting).messages, [user("next")]);
    } else if (outcome === "超时") {
      t.mock.timers.tick(50);
      await assert.rejects(waiting, { status: 409, retryable: false });
    } else {
      f.abort.abort();
      await assert.rejects(waiting, { name: "AbortError" });
    }
    assert.equal(completion.listeners.size, 0);
    assert.equal(f.trace.filter(item => item[0] === "settle").length, 2);
    f.bridge.detachAbort();
    f.bridge.finishBridge();
  });
}

test("漏回已交付的一项仅失败处理该项，后到的并行调用留在待办", async () => {
  const f = fixture();
  f.batch.returnBatch.results.pop();
  f.context.pending.set("late", pending("late"));
  f.open();
  await f.settle();
  assert.deepEqual([...f.context.pending.keys()], ["late"]);
  assert.equal(f.bridge.batchSettled, false);
  assert.deepEqual(f.trace.map(item => Array.isArray(item) ? item[0] : item), ["recheck", "matched", "settle", "fail"]);
  const [, id, message] = f.trace.at(-1);
  assert.equal(id, "b");
  assert.match(message, /工具可能已执行.*避免重复操作/u);
});

test("中途 settle 返回 false 拒绝继续，不清理其余待办或重交前一项", async () => {
  const f = fixture();
  const settle = f.hub.settle.bind(f.hub);
  f.hub.settle = (id, call, value) => call !== "b" && settle(id, call, value);
  f.open();
  await assert.rejects(f.settle(), { status: 409, retryable: false, message: /工具可能已执行/u });
  await assert.rejects(f.settle(), { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u });
  f.bridge.finishBridge();
  assert.equal(f.bridge.preservePending, true);
  assert.equal(f.bridge.batchSettled, false);
  assert.deepEqual([...f.context.pending.keys()], ["b"]);
  assert.deepEqual(f.trace, [
    "recheck", ["matched", { request: 7, call: "delivery-a" }],
    ["settle", "a", { content: "result-a", isError: undefined }],
    ["matched", { request: 7, call: "delivery-b" }], "close",
  ]);
});

test("整批结算后断流，尾随切换通知或运行环境更新仍可中断恢复，真实追问禁止重放", async () => {
  const switched = user("[model changed: assistant turns above this point were generated by alpha; the session continues with beta]");
  const runtime = { ...user("运行环境更新"), source: { kind: "runtime-context", version: 2 } };
  for (const tail of [[switched], [runtime], [switched, runtime], [switched, runtime, user("继续解释")]]) {
    const f = fixture();
    const messages = [...f.batch.returnBatch.results, ...tail];
    f.batch.deltaMessages = messages;
    f.batch.returnBatch = latestToolReturn(messages);
    assert.equal(f.batch.returnBatch.userTail, true);
    f.open();
    const followUp = await f.settle();
    const question = tail.length === 3;
    assert.deepEqual(followUp?.messages, question ? [user("继续解释")] : undefined);
    f.bridge.finishBridge();
    assert.equal(f.bridge.batchSettled, !question);
    assert.equal(turnEventOf({ keepForError: true, batchSettled: f.bridge.batchSettled }).type,
      question ? "cancel" : "interrupt");
  }
});

test("整批证据限主轨明确会话、完整输入和同目录核对点", async () => {
  for (const change of [
    f => { f.batch.nativeBridgeEvents = false; },
    f => { f.batch.declaredScope = false; },
    f => { f.batch.incremental = true; },
    f => { f.context.clientRoot = "changed"; },
    f => { f.batch.entry.toolRecovery.invalid = true; },
  ]) {
    const f = fixture();
    change(f);
    f.open();
    await f.settle();
    assert.equal(f.context.pending.size, 0);
    assert.equal(f.bridge.batchSettled, false);
  }
});

for (const race of ["无", "待办", "预留"]) {
  test("收尾在释放前复查整批证据，幂等清理且不碰新桥，新增" + race, async () => {
    const f = fixture();
    f.open();
    await f.settle();
    assert.equal(f.bridge.batchSettled, true);
    if (race === "待办") f.context.pending.set("late", pending("late"));
    if (race === "预留") f.context.reserved = true;
    f.trace.length = 0;
    f.bridge.finishBridge();
    assert.equal(f.bridge.batchSettled, race === "无");
    assert.equal(f.bridge.finished, true);
    const replacement = f.hub.current = {};
    f.bridge.detachAbort();
    f.abort.abort();
    f.bridge.finishBridge();
    assert.equal(f.hub.current, replacement);
    assert.deepEqual(f.trace, ["close", ["unregister", "jam", "工具桥已关闭"], ["unblock", "jam"]]);
  });
}

test("首次收尾前已有新订阅时只按旧实例尝试退订", () => {
  const f = fixture({ continuation: false });
  f.open();
  const current = f.hub.current = {};
  f.bridge.finishBridge();
  assert.equal(f.hub.current, current);
  assert.deepEqual(f.trace, ["close"]);
});

test("held 先清回退、标记探测、退订再提交，登记实际交付集合后才能产出", () => {
  const f = fixture({ continuation: false });
  const calls = [{ id: "b" }, { id: "a" }];
  let offered;
  Object.defineProperty(f.context, "offeredCallIds", {
    set(ids) { f.trace.push("ids"); offered = ids; },
  });
  const close = f.hub.closeSession.bind(f.hub);
  f.hub.closeSession = (...args) => {
    assert.equal(f.run.needsProbe, true);
    close(...args);
  };
  f.open();
  const nativeTools = { clearFallbackTimers() {
    assert.equal(f.run.needsProbe, undefined);
    f.trace.push("clear");
  } };
  const stream = f.bridge.emitHeldCalls(calls, nativeTools);
  assert.deepEqual(stream.next(), { value: { type: "tool", calls }, done: false });
  assert.equal(f.bridge.heldToolEmitted, true);
  assert.equal(f.turn.completedNormally, true);
  assert.deepEqual(offered, new Set(["b", "a"]));
  const replacement = f.hub.current = {};
  f.abort.abort();
  assert.equal(stream.next().done, true);
  f.bridge.finishBridge();
  f.bridge.finishBridge();
  assert.equal(f.hub.current, replacement);
  assert.deepEqual(f.trace, [
    "clear", "close", ["finalize", true, false, calls], "ids",
    ["offered", { request: 7, call: "delivery-b" }], ["offered", { request: 7, call: "delivery-a" }],
  ]);
});

test("提交失败不登记 offered，也不宣告正常结束", () => {
  const f = fixture({ continuation: false, finalizeThread: () => { throw new Error("failed"); } });
  f.open();
  const stream = f.bridge.emitHeldCalls([{ id: "a" }], { clearFallbackTimers() {} });
  assert.throws(() => stream.next(), /failed/);
  assert.equal(f.bridge.heldToolEmitted, false);
  assert.ok(!f.turn.completedNormally);
  assert.deepEqual(f.trace, ["close"]);
  assert.deepEqual(f.context.offeredCallIds, new Set(["a", "b"]));
});

test("中断失败保留设备侧保护，移除监听后取消不再触及订阅", async () => {
  const attempts = [];
  const f = fixture({ continuation: false, interrupt: (id, signal) => {
    attempts.push([id, signal.aborted]);
    throw new Error("unconfirmed");
  } });
  f.open();
  f.bridge.detachAbort();
  assert.equal(getEventListeners(f.run.signal, "abort").length, 0);
  f.abort.abort();
  assert.equal(await f.bridge.interruptThread(), false);
  assert.deepEqual(attempts, [["jam", false]]);
  assert.equal(f.turn.interruptAttempted, true);
  assert.equal(f.turn.guardSticky, true);
  f.bridge.finishBridge();
  assert.deepEqual(f.trace, ["close", ["unregister", "jam", "工具桥已关闭"]]);
});

const notice = name => ({ type: "native_tool", name, input: { value: "sample" } });
const fallback = name => ({ ...notice(name), type: "native_tool_fallback" });
function tracking(options = {}) {
  const f = fixture({ continuation: false, interrupt: () => {} });
  f.open();
  const tracker = createNativeToolTracker({
    nativeBridgeEvents: true, toolBridgeActive: true, clientToolNames: new Set(["web_fetch"]),
    bridge: f.bridge, run: f.run, turn: f.turn, logger: f.logger, ...options,
  });
  return { ...f, tracker };
}

test("主轨可桥接通知免计数免回退，第六次计入时熔断并只记录允许字段", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = tracking();
  const { tracker } = f;
  assert.equal(NATIVE_TOOL_LIMIT, 5);
  for (const name of ["execute", "bash", "read", "write", "edit", "apply_patch", "mcp_call"])
    assert.equal(tracker.track(notice(name)), undefined);
  assert.equal(tracker.track(fallback("web_fetch")), undefined);
  assert.equal(tracker.count, 0);
  assert.equal(f.run.needsProbe, undefined);
  for (const name of ["web_fetch", "wait", "web_search", "wait", "web_fetch"])
    assert.equal(tracker.track(notice(name)), undefined);
  assert.equal(f.run.needsProbe, true);
  assert.equal(tracker.count, 5);
  t.mock.timers.tick(500);
  assert.deepEqual(f.trace, []);
  assert.deepEqual(f.logs, []);
  f.context.clientTools = [{ name: "web_fetch" }];
  const { guard } = tracker.track(notice("web_fetch"));
  const error = tracker.limitError(guard, await f.bridge.interruptThread());
  assert.equal(error.status, 503);
  assert.match(error.message, /累计 6 次.*同名通知 3 次/u);
  assert.deepEqual(f.logs, [["native_tool_guard_triggered", {
    tool: "web_fetch", count: 6, limit: 5, sameNameCount: 3, client: "declared", interrupt: "succeeded",
  }]]);
});

test("并发主轨各自累计，穿插所有可桥接通知后仍在第六次熔断", async () => {
  await Promise.all(Array.from({ length: 128 }, async (_, index) => {
    const run = {};
    const tracker = createNativeToolTracker({
      nativeBridgeEvents: true, toolBridgeActive: true, clientToolNames: new Set(), turn: {}, bridge: {}, run,
    });
    for (let i = 0; i < 6; i++) {
      for (const name of ["execute", ...BRIDGEABLE]) assert.equal(tracker.track(notice(name)), undefined);
      assert.equal(tracker.count, i);
      if (!i) assert.equal(run.needsProbe, undefined);
      await Promise.resolve();
      const result = tracker.track(notice((index + i) % 2 ? "web_fetch" : "web_search"));
      if (i < 5) assert.equal(result, undefined);
      else assert.deepEqual([result.guard.limit, result.guard.count, result.guard.sameNameCount], [5, 6, 3]);
    }
  }));
});

test("未识别的工具名称和输入不出现在熔断日志和公开提示中", () => {
  const { tracker, logs } = tracking();
  for (let i = 0; i < 5; i++) tracker.track(notice("demo_tool"));
  const { guard } = tracker.track(notice("demo_tool"));
  const error = tracker.limitError(guard, false);
  assert.deepEqual(logs, [["native_tool_guard_triggered", {
    tool: "other", count: 6, limit: 5, sameNameCount: 6, client: "undeclared", interrupt: "unconfirmed",
  }]]);
  assert.doesNotMatch(error.message + error.hint, /demo_tool|sample/u);
});

test("nativeToolClientStatus 只按当前桥有效声明、精确名称与工具限制判断", () => {
  const declared = { clientTools: [{ name: "demo" }] };
  for (const [context, expected] of [
    [null, "inactive"], [{ closed: true }, "inactive"], [{ recoveryTextOnly: true }, "inactive"],
    [{ clientTools: [{ name: "Demo" }] }, "undeclared"],
    [{ clientTools: [{ name: "demo" }, { name: "demo" }] }, "ambiguous"],
    [{ ...declared, toolChoice: "none" }, "restricted"],
    [{ ...declared, toolChoice: { function: { name: "other" } } }, "restricted"],
    [{ ...declared, toolChoice: { name: "demo" } }, "declared"], [declared, "declared"],
  ]) assert.equal(nativeToolClientStatus(context, "demo"), expected);
});

test("nativeToolCallOf 优先同名调用，兼容 execute 改写并拒绝无效输入", () => {
  const execute = new Set(["execute"]);
  const direct = new Set(["read", "execute"]);
  assert.deepEqual(nativeToolCallOf("read", { path: "demo" }, direct), { name: "read", arguments: '{"path":"demo"}' });
  assert.deepEqual(nativeToolCallOf("read", [], direct), { name: "read", arguments: "{}" });
  assert.equal(nativeToolCallOf("execute", { code: "  " }, execute), null);
  assert.equal(nativeToolCallOf("execute", null, execute), null);
  assert.equal(nativeToolCallOf("unknown", {}, execute), null);
  assert.equal(nativeToolCallOf("read", {}, new Set()), null);
  const mapped = nativeToolCallOf("execute", { code: "tools.capy.bash({})", flag: true }, execute);
  assert.deepEqual(JSON.parse(mapped.arguments), { code: "tools.shell({})", flag: true });
  assert.equal(JSON.parse(nativeToolCallOf("read", {}, execute).arguments).code, "return await tools.read({});");
});

test("兼容桥仅对不可桥接通知安排 150ms 回退，回退不重计且可批量清理", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { tracker, trace } = tracking({ nativeBridgeEvents: false });
  for (const name of ["execute", "read", "web_fetch"]) tracker.track(notice(name));
  t.mock.timers.tick(149);
  assert.deepEqual(trace, []);
  t.mock.timers.tick(1);
  assert.deepEqual(trace, [["push", fallback("web_fetch")]]);
  const { call } = tracker.track(trace[0][1]);
  assert.deepEqual(call, { name: "web_fetch", arguments: '{"value":"sample"}' });
  assert.equal(tracker.count, 3);
  tracker.track(notice("wait"));
  tracker.track(notice("web_search"));
  tracker.clearFallbackTimers();
  tracker.clearFallbackTimers();
  t.mock.timers.tick(300);
  assert.equal(trace.length, 1);
  assert.equal(tracker.count, 5);
});

test("回退遵守禁用、强制工具和 held 交付边界，无活动桥仍先尝试同名映射", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const toolChoice of ["none", { name: "other" }]) {
    const { tracker } = tracking({ nativeBridgeEvents: false, toolChoice });
    assert.equal(tracker.track(fallback("web_fetch")), undefined);
    assert.equal(tracker.count, 0);
  }
  const f = tracking({ nativeBridgeEvents: false });
  f.tracker.track(notice("web_fetch"));
  const push = t.mock.method(f.bridge, "push");
  f.bridge.emitHeldCalls([{ id: "a" }], f.tracker).next();
  t.mock.timers.tick(150);
  assert.equal(push.mock.callCount(), 0);
  assert.equal(f.tracker.track(fallback("web_fetch")), undefined);
  const direct = tracking({ nativeBridgeEvents: false, toolBridgeActive: false });
  for (let i = 0; i < 5; i++) direct.tracker.track(notice("other"));
  assert.equal(direct.tracker.track(notice("web_fetch")).call.name, "web_fetch");
  assert.equal(direct.turn.abandonThread, true);
  assert.deepEqual(direct.logs, []);
});

function watching(t, deviceOfflineGraceMs = 60, options = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const session = {};
  const logs = [];
  const state = { info: { id: "device", name: "demo", connected: false }, probes: 0, reads: 0, returns: 0 };
  const events = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      state.reads++;
      state.pending = Promise.withResolvers();
      return state.pending.promise;
    },
    return() {
      state.returns++;
      return Promise.resolve({ done: true });
    },
  };
  const stream = watchDeviceStall(events, session, {
    ...options, deviceOfflineGraceMs,
    device: { peek(current) {
      assert.equal(current, session);
      state.probes++;
      if (state.peekError) throw state.peekError;
      return state.info;
    } },
    logger: { event: (...args) => logs.push(args) },
  });
  const tick = async (ms = 20) => {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  return { stream, tick, logs, state, events };
}

test("无有效宽限配置时每 5 秒探测，确认离线满默认 30 秒才中止并回收迭代器", async t => {
  const { stream, tick, logs, state } = watching(t, 0);
  const first = stream.next();
  await tick(4999);
  assert.equal(state.probes, 0);
  await tick(1);
  for (let n = 0; n < 5; n++) await tick(5000);
  assert.equal(state.probes, 6);
  assert.equal(state.reads, 1);
  assert.deepEqual(logs, []);
  await tick(5000);
  const { value } = await first;
  assert.equal(value.type, "error");
  assert.equal(value.error.status, 503);
  assert.match(value.error.message, /demo.*已掉线/u);
  assert.deepEqual(logs, [["device_stall_aborted", { device: "demo" }]]);
  assert.equal((await stream.next()).done, true);
  assert.equal(state.returns, 1);
  state.pending.reject(new Error("late"));
  await tick(5000);
  assert.equal(state.probes, 7);
});

test("离线期间有尾部事件，透传后重新等待离线和静默双满宽限期", async t => {
  const { stream, tick, logs, state } = watching(t);
  const first = stream.next();
  for (let n = 0; n < 3; n++) await tick();
  const event = { type: "delta", text: "tail" };
  state.pending.resolve({ value: event, done: false });
  assert.equal((await first).value, event);
  const second = stream.next();
  for (let n = 0; n < 3; n++) await tick();
  assert.deepEqual(logs, []);
  assert.equal(state.reads, 2);
  await tick();
  assert.equal((await second).value.type, "error");
  await stream.return();
  assert.equal(state.returns, 1);
});

test("无编号占位不启动离线计时，短暂重连清零，缺名称时用设备编号", async t => {
  const { stream, tick, logs, state } = watching(t);
  state.info = { id: "", connected: false };
  const first = stream.next();
  for (let n = 0; n < 6; n++) await tick();
  assert.deepEqual(logs, []);
  state.info.id = "device";
  for (let n = 0; n < 3; n++) await tick();
  state.info.connected = true;
  await tick();
  state.info.connected = false;
  for (let n = 0; n < 3; n++) await tick();
  assert.deepEqual(logs, []);
  await tick();
  assert.equal((await first).value.type, "error");
  assert.deepEqual(logs, [["device_stall_aborted", { device: "device" }]]);
  await stream.return();
  assert.equal(state.returns, 1);
});

test("设备探测抛错打断连续离线计时，后续事件仍正常透传", async t => {
  const { stream, tick, logs, state } = watching(t);
  const first = stream.next();
  for (let n = 0; n < 3; n++) await tick();
  state.peekError = new Error("unavailable");
  await tick();
  state.peekError = null;
  for (let n = 0; n < 3; n++) await tick();
  assert.equal(state.probes, 7);
  assert.deepEqual(logs, []);
  const event = { type: "delta", text: "resumed" };
  state.pending.resolve({ value: event, done: false });
  assert.equal((await first).value, event);
  await stream.return();
  assert.equal(state.returns, 1);
});

for (const exit of ["异常", "提前退出", "自然结束"]) {
  test("看门狗停止探测并只调用一次 iterator.return " + exit, async t => {
    const { stream, tick, logs, state } = watching(t);
    const first = stream.next();
    if (exit === "异常") {
      const cause = new Error("source");
      state.pending.reject(cause);
      await assert.rejects(first, error => error === cause);
    } else if (exit === "提前退出") {
      state.pending.resolve({ value: { type: "usage" }, done: false });
      assert.equal((await first).value.type, "usage");
      await stream.return();
    } else {
      state.pending.resolve({ done: true });
      assert.equal((await first).done, true);
    }
    await stream.return();
    await tick(100);
    assert.equal(state.probes, 0);
    assert.equal(state.returns, 1);
    assert.deepEqual(logs, []);
  });
}

const abortError = error => error instanceof DOMException && error.name === "AbortError";
// 不推进定时器。静默读和异步 return 都不应阻止本轮事件循环内完成取消。
const withinTurn = promise => Promise.race([
  promise,
  new Promise(resolve => setImmediate(resolve, "still waiting")),
]);

test("预取消不读取首帧，return 同步失败也保留 AbortError", async t => {
  const signal = AbortSignal.abort(new Error("stop"));
  const { stream, tick, state, events, logs } = watching(t, 60, { signal });
  events.return = () => { state.returns++; throw new Error("close"); };
  await assert.rejects(withinTurn(stream.next()), abortError);
  await tick(100);
  assert.equal(state.reads, 0);
  assert.equal(state.returns, 1);
  assert.equal(state.probes, 0);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.deepEqual(logs, []);
});

test("静默中取消立即唤醒，挂起的 return 和迟到的两次拒绝均安全收敛", async t => {
  const controller = new AbortController();
  const { signal } = controller;
  const { stream, tick, state, events, logs } = watching(t, 60, { signal });
  const close = Promise.withResolvers();
  events.return = () => { state.returns++; return close.promise; };
  const first = stream.next();
  for (let i = 0; i < 3; i++) await tick();
  assert.equal(getEventListeners(signal, "abort").length, 1);
  controller.abort("cancel");
  await assert.rejects(withinTurn(first), abortError);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.equal(state.returns, 1);
  state.pending.reject(new Error("late read"));
  close.reject(new Error("late close"));
  await tick(100);
  assert.equal(state.probes, 3);
  assert.equal(state.reads, 1);
  assert.equal((await stream.next()).done, true);
  assert.deepEqual(logs, []);
});

test("离线宽限从注入时钟的零点起算，定时器推进不替代时钟", async t => {
  let now = 0;
  const { stream, tick, state, logs } = watching(t, 60, { clock: { now: () => now } });
  const first = stream.next();
  await tick();
  now = 59;
  for (let i = 0; i < 4; i++) await tick();
  assert.deepEqual(logs, []);
  now = 60;
  await tick();
  assert.equal((await withinTurn(first)).value?.error?.kind, "upstream_unavailable");
  assert.deepEqual(logs, [["device_stall_aborted", { device: "demo" }]]);
  await stream.return();
  assert.equal(state.returns, 1);
});

test("取消与离线到期在同一轮发生时优先取消，不发掉线错误", async t => {
  const controller = new AbortController();
  const { stream, tick, state, logs } = watching(t, 60, { signal: controller.signal });
  const first = stream.next();
  for (let i = 0; i < 3; i++) await tick();
  t.mock.timers.tick(20);
  controller.abort();
  await assert.rejects(withinTurn(first), abortError);
  assert.equal(state.returns, 1);
  assert.deepEqual(logs, []);
});

for (const exit of ["结束", "拒绝", "提前退出", "两帧之间取消"]) {
  test("看门狗释放本次读取的 abort 监听且保留外部监听 " + exit, async t => {
    const controller = new AbortController();
    const { signal } = controller;
    const external = () => {};
    signal.addEventListener("abort", external);
    const { stream, state, tick } = watching(t, 60, { signal });
    const first = stream.next();
    if (exit === "结束") {
      state.pending.resolve({ done: true });
      assert.equal((await first).done, true);
    } else if (exit === "拒绝") {
      state.pending.reject(new Error("read"));
      await assert.rejects(first, /read/);
    } else {
      state.pending.resolve({ done: false, value: { type: "usage" } });
      assert.equal((await first).value.type, "usage");
      if (exit === "两帧之间取消") {
        controller.abort();
        await assert.rejects(withinTurn(stream.next()), abortError);
      } else {
        await stream.return();
      }
    }
    assert.deepEqual(getEventListeners(signal, "abort"), [external]);
    await tick(200);
    assert.equal(state.reads, 1);
    assert.equal(state.returns, 1);
    assert.equal(state.probes, 0);
  });
}

test("预取消优先于首次时钟读取失败，不启动探测", async t => {
  const signal = AbortSignal.abort();
  const { stream, state } = watching(t, 60, { signal, clock: { now: () => assert.fail("不应读取时钟") } });
  await assert.rejects(stream.next(), abortError);
  assert.equal(state.returns, 1);
  assert.equal(state.reads, 0);
});

test("探测中时钟异常也清理定时器和监听，静默源的 return 不阻塞报错", async t => {
  let calls = 0;
  const clock = { now() { if (calls++) throw new Error("clock"); return 0; } };
  const { signal } = new AbortController();
  const { stream, tick, events, state } = watching(t, 60, { signal, clock });
  events.return = () => { state.returns++; return new Promise(() => {}); };
  const waiting = stream.next();
  t.mock.timers.tick(20);
  await assert.rejects(withinTurn(waiting), /clock/);
  await tick(200);
  assert.equal(state.returns, 1);
  assert.equal(state.probes, 1);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

function silentChat(deviceStallClock) {
  const read = Promise.withResolvers(), started = Promise.withResolvers();
  const trace = [];
  const source = {
    [Symbol.asyncIterator]() { return this; },
    next() { started.resolve(); return read.promise; },
    async return() { trace.push("return"); throw new Error("late close"); },
  };
  const chat = new ChatUseCase({
    clock: { now: () => 1000 }, deviceStallClock, deviceOfflineGraceMs: 60, ids: { uuid: () => "turn", ulid: () => "turn" },
    device: { ensure: async () => ({ id: "device" }), peek: () => ({ id: "device", connected: false }) },
    app: {
      createJam: async () => ({ id: "jam", primaryMachine: { kind: "device" }, ask: null }),
      interruptJam: async () => trace.push("interrupt"),
    },
    logger: { event: name => trace.push(name) },
    realtime: { stream: () => source },
    publicApi: { async *streamThread() { trace.push("fallback"); } },
  });
  chat.sessionJwt = async () => undefined;
  const controller = new AbortController();
  const stream = chat.stream({ uid: "user", orgId: "org" },
    { model: "model", messages: [user("问题")] }, { signal: controller.signal });
  return { controller, trace, stream, read, started: started.promise };
}

test("ChatUseCase 静默首帧中取消直达预读迭代器，只中断一次且不回退公开流", async () => {
  const { controller, trace, stream, read, started } = silentChat({ now: () => 0 });
  const first = stream.next();
  await started;
  controller.abort();
  await assert.rejects(withinTurn(first), abortError);
  assert.deepEqual(trace, ["return", "interrupt"]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  read.reject(new Error("late read"));
  await new Promise(setImmediate);
  assert.deepEqual(trace, ["return", "interrupt"]);
});

test("ChatUseCase 的静默探测使用注入时钟，掉线关闭订阅后不重发", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const { controller, trace, stream, read, started } = silentChat({ now: () => now });
  const first = stream.next();
  await started;
  t.mock.timers.tick(20);
  now = 60;
  t.mock.timers.tick(20);
  const event = await withinTurn(first);
  try {
    assert.equal(event.value?.error?.kind, "upstream_unavailable");
    assert.match(event.value.error.message, /已掉线/);
    assert.equal((await stream.next()).done, true);
    assert.deepEqual(trace, ["device_stall_aborted", "return", "interrupt"]);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally {
    controller.abort();
    read.resolve({ done: true });
    await first.catch(() => {});
  }
});

test("静态业务时钟不冻结默认掉线宽限，定时器和 Date 一起推进", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { stream, started, read, controller, trace } = silentChat();
  const first = stream.next();
  await started;
  try {
    for (let n = 0; n < 4; n++) {
      t.mock.timers.tick(20);
      await new Promise(setImmediate);
    }
    const outcome = await withinTurn(first);
    assert.equal(outcome.value?.error?.kind, "upstream_unavailable");
    assert.equal((await stream.next()).done, true);
    assert.deepEqual(trace, ["device_stall_aborted", "return", "interrupt"]);
  } finally {
    controller.abort();
    read.resolve({ done: true });
    await first.catch(() => {});
  }
});

for (const mode of ["事件", "结束", "拒绝"]) {
  test("静默读取与取消同轮到达，优先取消且收尾失败不覆盖它 " + mode, async t => {
    const controller = new AbortController();
    const { signal } = controller;
    const { stream, tick, state, events, logs } = watching(t, 60, { signal });
    events.return = () => {
      state.returns++;
      if (mode === "事件") throw new Error("sync close");
      return Promise.reject(new Error("async close"));
    };
    const first = stream.next();
    if (mode === "拒绝") state.pending.reject(new Error("read"));
    else state.pending.resolve({ done: mode === "结束", value: { type: "delta" } });
    await Promise.resolve();
    controller.abort(new Error("stop"));
    await assert.rejects(withinTurn(first), abortError);
    await tick(1000);
    assert.equal(state.probes, 0);
    assert.equal(state.returns, 1);
    assert.equal(getEventListeners(signal, "abort").length, 0);
    assert.deepEqual(logs, []);
  });
}

test("读取初始时钟时同步取消，不等待静默的首帧", async t => {
  const controller = new AbortController();
  const { signal } = controller;
  const { stream, state, tick } = watching(t, 60, {
    signal, clock: { now() { controller.abort(); return 0; } },
  });
  await assert.rejects(withinTurn(stream.next()), abortError);
  await tick(100);
  assert.equal(state.reads, 0);
  assert.equal(state.returns, 1);
  assert.equal(state.probes, 0);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("自然结束后等待 return 期间取消能唤醒，迟到的收尾失败不泄漏", async t => {
  const controller = new AbortController();
  const { signal } = controller;
  const { stream, state, events, tick } = watching(t, 60, { signal });
  const close = Promise.withResolvers(), closing = Promise.withResolvers();
  events.return = () => { state.returns++; closing.resolve(); return close.promise; };
  const first = stream.next();
  state.pending.resolve({ done: true });
  await closing.promise;
  controller.abort();
  await assert.rejects(withinTurn(first), abortError);
  close.reject(new Error("late close"));
  await tick(100);
  assert.equal(state.probes, 0);
  assert.equal(state.returns, 1);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("末帧收尾回调同步取消并拒绝时保留 AbortError", async t => {
  const controller = new AbortController();
  const { signal } = controller;
  const { stream, state, events, tick } = watching(t, 60, { signal });
  events.return = () => {
    state.returns++;
    controller.abort();
    return Promise.reject(new Error("close"));
  };
  const first = stream.next();
  state.pending.resolve({ done: true });
  await assert.rejects(withinTurn(first), abortError);
  await tick(100);
  assert.equal(state.returns, 1);
  assert.equal(state.probes, 0);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});
