import assert from "node:assert/strict";
import test from "node:test";
import { collectAttachments } from "../src/capy/application/attachments.mjs";
import {
  parseClientTools, PROXY_TOOL_NAME, ToolBridgeHub, UNRETURNED_TOOL_CAUTION,
} from "../src/capy/application/tool-bridge.mjs";
import { settleMatchedResults } from "../src/capy/application/tool-session.mjs";
import { parseChatRequest } from "../src/capy/protocol/openai.mjs";
import { parseResponsesRequest } from "../src/capy/protocol/responses.mjs";

const jam = "lifecycle";
const clientTools = [{ name: "bash", parameters: {
  type: "object", properties: { command: { type: "string" } }, required: ["command"],
} }];
const realtime = {
  async *stream({ signal }) {
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  },
};

function fixture(t, onTimeout) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const hub = new ToolBridgeHub({ waitMs: 1000, batchMs: 20 });
  const context = hub.register(jam, { clientTools, onTimeout });
  t.after(() => hub.cancel(jam));
  return { hub, context, tick: ms => t.mock.timers.tick(ms) };
}

function hold(hub, invocationId, respond) {
  const { callId } = hub.hold(jam, {
    invocationId, handler: "bash", params: { command: "echo " + invocationId }, respond,
  });
  assert.ok(callId);
  return hub.findByCallId(callId);
}

function assertDrained(context) {
  assert.equal(context.pending.size, 0);
  assert.deepEqual(context.roundCalls, []);
  assert.deepEqual(context.pendingEvents, []);
  assert.equal(context.batchTimer, null);
  assert.equal(context.toolTimer, null);
}

test("串行桥只清理失联队列项，超时扫描不会为未交付的废弃调用中断会话", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100 });
  const settled = [];
  let interrupts = 0;
  const hub = new ToolBridgeHub({ waitMs: 1000, abandonedResetGraceMs: 10,
    logger: { event: (_, fields) => { if (fields.phase === "settled") settled.push(fields); } } });
  const context = hub.register(jam, { clientTools, parallel: false, onTimeout: () => interrupts++ });
  t.after(() => hub.cancel(jam));
  const invoke = invocationId => hub.hold(jam, {
    invocationId, handler: "bash", params: { command: "echo test" }, respond: assert.fail,
  });
  invoke("first").detach();
  t.mock.timers.tick(9);
  assert.ok(invoke("early").refusal);
  t.mock.timers.tick(1);
  invoke("next").detach();
  assert.equal(settled.length, 1);
  t.mock.timers.tick(1000);
  assert.deepEqual(settled.map(e => [e.settlementReason, e.offered, e.pendingCount]),
    [["upstream_abandoned", false, 0], ["upstream_abandoned", false, 0]]);
  assert.equal(interrupts, 0);
  assert.equal(hub.contextOf(jam), context);
  assertDrained(context);
});

test("F5 直接工具图片经 Chat 和 Responses 回填后，同批 MCP 文本只报告一次新工具", async t => {
  const url = "data:image/png;base64,QUJD";
  const tools = parseClientTools([{ name: "read_image" }, { name: "lookup" }]);
  for (const protocol of ["chat", "responses"]) {
    const hub = new ToolBridgeHub();
    t.after(() => hub.cancel(jam));
    const context = hub.register(jam, { clientTools: tools });
    hub.markToolsReported(jam, ["lookup", PROXY_TOOL_NAME]);
    const replies = [];
    function enqueue(invocationId, handler, params) {
      const { callId } = hub.hold(jam, {
        invocationId, handler, params,
        respond({ result }) {
          replies.push({ invocationId, result, reported: context.reportedToolNames.has("new_search") });
        },
      });
      assert.ok(callId);
      return callId;
    }
    const image = enqueue("image", "read", { path: "sample.png" });
    const direct = enqueue("direct", "mcp_call", { name: "lookup", arguments: {} });
    const proxy = enqueue("proxy", "mcp_call", { name: PROXY_TOOL_NAME, arguments: { name: "lookup" } });
    const calls = hub.callsForDelivery(jam, hub.flushHeld(jam));
    assert.deepEqual(calls.map(call => call.id), [image, direct, proxy]);
    context.offeredCallIds = new Set([image, direct, proxy]);
    hub.register(jam, { clientTools: [...tools, { name: "new_search" }] });

    const request = protocol === "chat" ? parseChatRequest({
      model: "m",
      messages: [
        { role: "assistant", content: "", tool_calls: calls.map(({ id, name, arguments: args }) =>
          ({ id, type: "function", function: { name, arguments: args } })) },
        { role: "tool", tool_call_id: image, content: [{ type: "image_url", image_url: { url } }] },
        { role: "tool", tool_call_id: direct, content: "one" },
        { role: "tool", tool_call_id: proxy, content: "two" },
      ],
    }) : parseResponsesRequest({
      model: "m",
      input: [
        ...calls.map(({ id, name, arguments: args }) => ({ type: "function_call", call_id: id, name, arguments: args })),
        { type: "function_call_output", call_id: image, output: [{ type: "input_image", image_url: url }] },
        { type: "function_call_output", call_id: direct, output: "one" },
        { type: "function_call_output", call_id: proxy, output: "two" },
      ],
    });
    const { messages, attachments } = await collectAttachments(request.messages, { defer: true });
    assert.deepEqual(attachments, [], protocol);
    const results = messages.filter(message => message.role === "tool");
    const { settled, unwritten } = settleMatchedResults(hub, jam, hub.nextRequest(), results, messages);
    assert.deepEqual([...settled], [image, direct, proxy], protocol);
    assert.deepEqual(unwritten, [], protocol);
    assert.deepEqual(replies.map(r => [r.invocationId, r.reported]), [
      ["image", false], ["direct", true], ["proxy", true],
    ], protocol);
    assert.deepEqual(replies[0].result, {
      kind: "media", mediaKind: "image", name: "sample.png", mediaType: "image/png", bytes: "QUJD", isError: false,
    }, protocol);
    assert.match(replies[1].result.content[0].text, /^one\n\n\[客户端工具已更新\].*1 个工具：new_search。/u, protocol);
    assert.equal(replies[2].result.content[0].text, "two", protocol);
    assert.equal(JSON.stringify(replies).match(/\[客户端工具已更新\]/gu)?.length, 1, protocol);
    assertDrained(context);
  }
});

test("带追问和纯结果的实际结算、缓存及文件摘要完全一致，末项不受问题内容影响", t => {
  for (const [handler, params, content] of [
    ["bash", { command: "test" }, "failure\n[exit code: 2]"],
    ["bash", { command: "test" }, "success"],
    ["file_read", { path: "demo.txt" }, "original text\n"],
    ["read", { path: "demo.png" }, [{ type: "image_url", url: "data:image/png;base64,QQ==" }]],
  ]) {
    const settle = tail => {
      const hub = new ToolBridgeHub();
      t.after(() => hub.cancel(jam));
      hub.register(jam, { clientTools: [...clientTools, { name: "read" }, { name: "read_image" }] });
      const replies = [];
      const { callId } = hub.hold(jam, { handler, params, invocationId: "original", respond: value => replies.push(value) });
      const result = { role: "tool", toolCallId: callId, content };
      const messages = [{ role: "user", content: "old question" }, result, ...tail];
      const before = structuredClone(messages);
      const { followUp } = settleMatchedResults(hub, jam, 1, [result], messages);
      assert.deepEqual(messages, before);
      assert.deepEqual(followUp?.messages ?? [], tail);
      assert.equal(hub.waitForInvocation("original", value => replies.push(value)).cached, true);
      assert.equal(replies.length, 2);
      assert.deepEqual(replies[1], replies[0]);
      return replies[0].result;
    };
    const plain = settle([]);
    const combined = settle([{ role: "user", content: "explain this [exit code: 7]" }]);
    assert.deepEqual(combined, plain);
    if (handler === "bash") {
      const failed = content !== "success";
      assert.equal(combined.isError, failed);
      assert.equal(combined.exitCode, failed ? 2 : 0);
      assert.equal(combined.stdout, content);
    } else if (handler === "file_read") {
      assert.equal(combined.content.text, content);
      assert.equal(combined.sha.length, 64);
    } else {
      assert.equal(combined.kind, "media");
      assert.equal(combined.bytes, "QQ==");
    }
  }
});

test("计时器只结算到期项，剩余并行项可以交付并正常回填", t => {
  const onTimeout = t.mock.fn();
  const { hub, context, tick } = fixture(t, onTimeout);
  const first = hold(hub, "early");
  tick(400);
  const second = hold(hub, "later");
  context.offeredCallIds = new Set([first.callId]);
  tick(599);
  assert.equal(context.pending.size, 2);
  tick(1);
  assert.equal(first.completion.settlementReason, "tool_timeout");
  assert.equal(first.completion.timedOutAfterMs, 1000);
  assert.match(first.completion.envelope.result.message, /工具 bash.*early.*等待超时/u);
  assert.equal(hub.settle(jam, first.callId, { content: "late" }), false);
  assert.equal(hub.contextOf(jam), context);
  assert.equal(context.pending.size, 1);
  assert.equal(hub.findByCallId(second.callId), second);
  assert.ok(context.toolTimer);
  assert.deepEqual(hub.flushHeld(jam, { includeQueued: true }), [second.call]);
  assert.equal(hub.settle(jam, second.callId, { content: "ok" }), true);
  assert.equal(second.completion.settlementReason, "client_result");
  assert.equal(second.completion.envelope.result.stdout, "ok");
  tick(1000);
  assert.equal(onTimeout.mock.callCount(), 0);
  assertDrained(context);
});

test("关闭订阅仅放回未消费且仍挂起的并行调用，旧订阅迟到退出不影响新订阅", async t => {
  const { hub, context, tick } = fixture(t);
  const old = hub.sessionFor(jam, { realtime });
  const first = hold(hub, "consumed");
  tick(20);
  const event = await old.queue[Symbol.asyncIterator]().next();
  assert.deepEqual(event.value.calls, [first.call]);
  old.push({ type: "delta", text: "old" });
  const removed = hold(hub, "removed");
  const waiting = hold(hub, "waiting");
  tick(20);
  hub.fail(jam, removed.callId, "cancelled", { reason: "upstream_cancel" });
  old.push({ type: "done" });
  hub.closeSession(jam, old);
  assert.equal(hub.contextOf(jam), context);
  assert.equal(context.pending.size, 2);
  const queued = [{ type: "held_tool", calls: [waiting.call] }];
  assert.deepEqual(context.pendingEvents, queued);
  const next = hub.sessionFor(jam, { realtime });
  await old.pump;
  hub.closeSession(jam, old);
  assert.equal(hub.sessionOf(jam), next);
  assert.equal(next.closed, false);
  assert.deepEqual(next.queue.items, queued);
  assert.deepEqual(context.pendingEvents, []);
  hub.unregister(jam);
  assert.equal(hub.sessionOf(jam), next);
  assertDrained(context);
});

test("上游取消保留原批次迟到核对证据，调用方取消只失败一次且不能伪造交付", t => {
  const { hub, context } = fixture(t);
  const failAll = t.mock.method(hub, "failAll");
  const complete = t.mock.method(hub.invocations, "complete");
  const respond = t.mock.fn();
  const offered = hold(hub, "offered", respond);
  hub.flushHeld(jam);
  const queued = hold(hub, "queued", respond);
  const deliveries = new Map([[offered.callId, { generation: offered.generation, deliveryId: offered.deliveryId }]]);
  context.offeredCallIds = new Set(deliveries.keys());
  context.recoveryOffer = {
    ids: context.offeredCallIds,
    markCancelled: t.mock.fn(() => { throw new Error("marker unavailable"); }),
  };
  assert.equal(hub.fail(jam, offered.callId, "cancel", { reason: "upstream_cancel" }), true);
  assert.equal(context.recoveryOffer.cancelled, true);
  assert.equal(context.recoveryOffer.markCancelled.mock.callCount(), 1);
  assert.equal(hub.invocations.cancelledBatch(jam, deliveries), false);
  hub.cancel(jam);
  hub.cancel(jam);
  assert.equal(failAll.mock.callCount(), 1);
  assert.equal(hub.settle(jam, offered.callId, { content: "late" }), false);
  assert.equal(hub.invocations.cancelledBatch(jam, deliveries, { markLate: true }), true);
  const record = hub.invocations.terminalOf(jam, offered.callId);
  assert.equal(record.settlementReason, "upstream_cancel");
  assert.equal(record.invocationState, "cancelled");
  assert.equal(record.clientState, "late_returned");
  assert.equal(queued.completion.offered, false);
  assert.equal(queued.completion.settlementReason, "caller_abort");
  assert.ok(queued.completion.envelope.result.message.includes(UNRETURNED_TOOL_CAUTION));
  assert.equal(complete.mock.callCount(), 2);
  assert.equal(respond.mock.callCount(), 2);
  assertDrained(context);
});

test("主动触发已清除的批次和超时回调，不能干预原桥下一批或同 jam 的新桥", t => {
  // 模拟回调已进入执行队列，clearTimeout 只能标记，仍可由测试强行触发。
  t.mock.method(globalThis, "setTimeout", fire => ({ fire, cleared: false }));
  t.mock.method(globalThis, "clearTimeout", timer => { timer.cleared = true; });
  let now = 0;
  const hub = new ToolBridgeHub({ now: () => now, waitMs: 1000 });
  const onTimeout = t.mock.fn();
  const old = hub.register(jam, { clientTools, onTimeout });
  const lateTimeout = old.onTimeout;
  hold(hub, "first");
  const firstBatch = old.batchTimer;
  const firstTimer = old.toolTimer;
  hub.flushHeld(jam);
  const prior = hold(hub, "prior");
  const { batchTimer, toolTimer } = old;
  firstBatch.fire();
  firstTimer.fire();
  assert.equal(old.batchTimer, batchTimer);
  assert.equal(old.toolTimer, toolTimer);
  assert.deepEqual(old.pendingEvents, []);
  hub.unregister(jam);
  assert.equal(batchTimer.cleared, true);
  assert.equal(toolTimer.cleared, true);
  assertDrained(old);

  const current = hub.register(jam, { clientTools, onTimeout });
  const session = hub.sessionFor(jam, { realtime });
  const fresh = hold(hub, "fresh");
  const currentTimer = current.toolTimer;
  const currentBatch = current.batchTimer;
  const sweep = t.mock.method(hub, "sweepToolTimeouts");
  const flush = t.mock.method(hub, "flushHeld");
  now = 1500; // 按 jam 查找会直接误杀已经到期的新调用。
  batchTimer.fire();
  toolTimer.fire();
  lateTimeout();
  assert.equal(sweep.mock.callCount(), 0);
  assert.equal(flush.mock.callCount(), 0);
  hub.expireTool(prior);
  hub.handleTimeout(jam, old);
  hub.sweepToolTimeouts(jam, old);
  hub.scheduleToolTimer(old);
  hub.scheduleBatch(old);
  assertDrained(old);
  assert.equal(hub.contextOf(jam), current);
  assert.equal(hub.sessionOf(jam), session);
  assert.equal(hub.findByCallId(fresh.callId), fresh);
  assert.equal(current.toolTimer, currentTimer);
  assert.equal(current.batchTimer, currentBatch);
  assert.equal(onTimeout.mock.callCount(), 0);
  assert.deepEqual(session.queue.items, []);
  currentBatch.fire();
  assert.deepEqual(session.queue.items[0].calls, [fresh.call]);
  currentTimer.fire();
  assert.equal(onTimeout.mock.callCount(), 1);
  assert.equal(session.closed, true);
  assertDrained(current);
});

test("入队日志同步取消时，原桥不残留待办、计时器或未结算的调用", t => {
  const { hub, context } = fixture(t);
  const respond = t.mock.fn();
  hub.logger = { event(_, data) {
    if (data.phase === "queued") hub.cancel(jam);
  } };
  const { callId } = hub.hold(jam, {
    invocationId: "queued", handler: "bash", params: { command: "echo queued" }, respond,
  });
  assert.equal(hub.invocations.terminalOf(jam, callId).settlementReason, "caller_abort");
  assert.equal(respond.mock.callCount(), 1);
  assert.equal(hub.findByCallId(callId), null);
  assert.equal(hub.contextOf(jam), undefined);
  assertDrained(context);
});

for (const stage of ["respond", "onTimeout"]) {
  test(stage + " 同步换桥后，旧超时清理不得再通知、注销或关闭新订阅", t => {
    let replacement, next, fresh;
    const replace = () => {
      hub.unregister(jam);
      hub.closeSession(jam, old);
      replacement = hub.register(jam, { clientTools, onTimeout: nextTimeout });
      next = hub.sessionFor(jam, { realtime });
      fresh = hold(hub, "fresh");
    };
    const nextTimeout = t.mock.fn();
    const onTimeout = t.mock.fn(() => { if (stage === "onTimeout") replace(); });
    const { hub, context, tick } = fixture(t, onTimeout);
    const old = hub.sessionFor(jam, { realtime });
    hold(hub, "old", stage === "respond" ? replace : undefined);
    tick(1000);
    assert.equal(onTimeout.mock.callCount(), stage === "respond" ? 0 : 1);
    assert.equal(nextTimeout.mock.callCount(), 0);
    assert.equal(context.closed, true);
    assert.notEqual(replacement, context);
    assert.equal(hub.contextOf(jam), replacement);
    assert.equal(hub.sessionOf(jam), next);
    assert.equal(next.closed, false);
    assert.equal(hub.settle(jam, fresh.callId, { content: "ok" }), true);
  });
}

test("旧 onTimeout 异步收尾跨过换桥，新订阅仍能接收并逆序结算并行调用", async t => {
  const release = Promise.withResolvers();
  const onTimeout = t.mock.fn(async () => {
    await release.promise;
    // 模拟旧订阅异步退出后，按创建时捕获的对象执行迟到清理。
    await oldSession.pump;
    hub.closeSession(jam, oldSession);
    return hub.disposeContext(context, "tool_timeout");
  });
  const { hub, context, tick } = fixture(t, onTimeout);
  const oldSession = hub.sessionFor(jam, { realtime });
  const expired = hold(hub, "expired");
  tick(1000);
  assert.equal(onTimeout.mock.callCount(), 1);
  assert.equal(expired.completion.settlementReason, "tool_timeout");
  assert.equal(context.closed, true);
  assert.equal(oldSession.closed, true);

  const nextTimeout = t.mock.fn();
  const current = hub.register(jam, { clientTools, onTimeout: nextTimeout });
  const session = hub.sessionFor(jam, { realtime });
  const replies = [];
  const respond = envelope => replies.push(envelope.result.stdout);
  const first = hold(hub, "first", respond);
  release.resolve();
  assert.equal(await onTimeout.mock.calls[0].result, false);
  assert.equal(hub.contextOf(jam), current);
  assert.equal(hub.sessionOf(jam), session);
  assert.equal(hub.findByCallId(first.callId), first);

  const second = hold(hub, "second", respond);
  const third = hold(hub, "third", respond);
  tick(20);
  assert.equal(session.queue.items.length, 1);
  const { value: event } = await session.queue[Symbol.asyncIterator]().next();
  assert.equal(event.type, "held_tool");
  const calls = hub.callsForDelivery(jam, event.calls);
  assert.deepEqual(calls, [first.call, second.call, third.call]);
  current.offeredCallIds = new Set(calls.map(call => call.id));
  const results = [third, second, first].map(p => ({
    role: "tool", toolCallId: p.callId, content: p.invocationId,
  }));
  const { settled, unwritten } = settleMatchedResults(hub, jam, hub.nextRequest(), results, results);
  assert.deepEqual(settled, current.offeredCallIds);
  assert.deepEqual(unwritten, []);
  assert.deepEqual(replies, ["third", "second", "first"]);
  for (const pending of [first, second, third]) {
    assert.equal(pending.completion.settlementReason, "client_result");
    assert.equal(pending.completion.envelope.result.stdout, pending.invocationId);
  }
  tick(1000);
  assert.equal(nextTimeout.mock.callCount(), 0);
  assert.equal(hub.sessionOf(jam), session);
  assertDrained(current);
});

test("整批超时在回调重入、响应失败和通知异常时仍只完成每项一次", t => {
  const onTimeout = t.mock.fn(() => {
    hub.handleTimeout(jam);
    throw new Error("timeout observer failed");
  });
  const { hub, context } = fixture(t, onTimeout);
  const session = hub.sessionFor(jam, { realtime });
  const complete = t.mock.method(hub.invocations, "complete");
  const failAll = t.mock.method(hub, "failAll");
  const firstReply = t.mock.fn(() => {
    hub.handleTimeout(jam);
    throw new Error("response closed");
  });
  const secondReply = t.mock.fn();
  const first = hold(hub, "first", firstReply);
  const second = hold(hub, "second", secondReply);
  context.offeredCallIds = new Set([first.callId]);
  hub.handleTimeout(jam);
  hub.handleTimeout(jam);
  hub.finish(first, { kind: "failure" });
  assert.equal(onTimeout.mock.callCount(), 1);
  assert.equal(failAll.mock.callCount(), 0);
  assert.deepEqual(complete.mock.calls.map(call => call.arguments[0].callId), [first.callId, second.callId]);
  for (const reply of [firstReply, secondReply]) {
    assert.equal(reply.mock.callCount(), 1);
    const { result } = reply.mock.calls[0].arguments[0];
    assert.equal(result.kind, "failure");
    assert.ok(result.message.includes(UNRETURNED_TOOL_CAUTION));
  }
  assert.equal(first.completion.timedOutAfterMs, 1000);
  assert.equal(second.completion.timedOutAfterMs, undefined);
  assert.equal(hub.pendingByCall.size, 0);
  assert.equal(hub.invocations.pending.size, 0);
  assert.equal(hub.contextOf(jam), undefined);
  assert.equal(session.closed, true);
  assertDrained(context);
});

test("failAll 按快照结算，响应回调已结算的项和新增调用均不重复处理", t => {
  const { hub, context } = fixture(t);
  const complete = t.mock.method(hub.invocations, "complete");
  let fresh;
  const first = hold(hub, "first", () => {
    hub.settle(jam, second.callId, { content: "ok" });
    fresh = hold(hub, "fresh");
  });
  const second = hold(hub, "second");
  assert.equal(hub.failAll(jam, UNRETURNED_TOOL_CAUTION), 1);
  assert.equal(first.completion.envelope.result.message, UNRETURNED_TOOL_CAUTION);
  assert.equal(second.completion.settlementReason, "client_result");
  assert.equal(complete.mock.callCount(), 2);
  assert.equal(hub.contextOf(jam), context);
  assert.deepEqual(hub.flushHeld(jam), [fresh.call]);
  assert.ok(context.toolTimer);
  assert.equal(hub.settle(jam, fresh.callId, { content: "ok" }), true);
  assertDrained(context);
});

test("防重结果与终态投影保留细分原因，粗粒度状态和首次结算不变", t => {
  const { hub } = fixture(t);
  const cases = [
    ["missing_result", p => hub.fail(jam, p.callId, "missing", { reason: "missing_result" })],
    ["fail_all", () => hub.failAll(jam)],
    ["caller_abort", () => hub.cancel(jam)],
    ["unregister", () => hub.unregister(jam)],
    ["declaration_changed", () => {
      hub.register(jam, { clientTools: [] });
      hub.callsForDelivery(jam, hub.flushHeld(jam));
    }],
    ["tool_failure", p => hub.fail(jam, p.callId, "failed")],
    ["client_result", p => hub.settle(jam, p.callId, { content: "ok" })],
    ["upstream_cancel", p => hub.fail(jam, p.callId, "cancel", { reason: "upstream_cancel" }), "cancelled"],
    ["tool_timeout", p => hub.expireTool(p, "single"), "timed_out"],
  ];
  for (const [reason, end, state = "completed"] of cases) {
    hub.register(jam, { clientTools });
    const pending = hold(hub, reason);
    end(pending);
    assert.equal(hub.invocations.complete(pending, {}, { reason: "device_result" }), false);
    const { entry } = hub.invocations.lookup(reason, { jamId: jam });
    assert.equal(entry, pending.completion);
    for (const record of [pending, entry, hub.invocations.terminalOf(jam, pending.callId)]) {
      assert.equal(record.settlementReason, reason);
      assert.equal(record.invocationState, state);
    }
  }
});
