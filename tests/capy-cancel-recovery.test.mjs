import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { SqliteConversationStore } from "../src/capy/adapters/capy/sqlite-conversation-store.mjs";
import { HeadlessDevice } from "../src/capy/adapters/capy/device-tunnel.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry } from "../src/capy/application/conversation.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { LATE_RETURN_NOTICE } from "../src/capy/application/tool-recovery.mjs";

const session = { orgId: "offline", uid: "worker" };
const tools = [{ type: "function", function: { name: "pwsh", parameters: {
  type: "object", properties: { command: { type: "string" } }, required: ["command"],
} } }];
const root = "F:/project/demo";
const user = content => ({ role: "user", content });
const question = user("当前有哪些不确定性？");
const base = [user("private-goal")];
const followup = { role: "assistant", content: LATE_RETURN_NOTICE };
const job = { ...user("private-notice"), source: { kind: "tool-jobs" } };
const finished = user("background job demo (pwsh: build) finished successfully. No new output.");
const asResult = ({ id }) => ({ role: "tool", toolCallId: id, content: "private-result" });
const invalid = { kind: "invalid_request" };
const blocked = { kind: "upstream_unavailable" };

// 只替换网络、时钟与云端。POST / GET / cancel 共用真实设备路由、帧写入与调用防重表。
function fixture(t, { Store, ttl, bytes, max, threadTtl, ledger = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "capy-p1-case-"));
  const previous = process.env.MAGPIE_CAPY_STATE_DIR;
  process.env.MAGPIE_CAPY_STATE_DIR = dir;
  const state = { time: Date.now(), status: "idle", seq: 0 };
  const now = () => state.time;
  const stores = [], frames = [], events = [], creates = [], reads = [], sends = [], interrupts = [];
  const logger = { event(name, fields) {
    events.push({ name, ...fields });
    state.observe?.(name, fields);
  } };
  const ledgerFile = join(dir, "ledger.json");
  const hub = new ToolBridgeHub({ now, logger, waitMs: 900_000, resultTtlMs: ttl, resultMaxBytes: bytes,
    invocationLedgerFile: ledger ? ledgerFile : undefined });
  hub.callSerial = 7;
  function registry() {
    const store = Store && new Store({ dir });
    if (store) stores.push(store);
    return new ConversationRegistry({ store, now, max, ttlMs: threadTtl });
  }
  const reg = registry();
  const device = new HeadlessDevice({ toolBridge: hub, logger, worktreeBase: dir, WebSocketImpl: class {} });
  function connect() {
    device.connectionId++;
    device.ws = { readyState: 1, send: frame => frames.push(frame) };
  }
  connect();
  t.after(() => {
    try {
      device.close();
      for (const id of hub.contexts.keys()) { hub.closeSession(id); hub.unregister(id); }
      for (const store of stores) store.close?.();
    } finally {
      if (previous === undefined) delete process.env.MAGPIE_CAPY_STATE_DIR;
      else process.env.MAGPIE_CAPY_STATE_DIR = previous;
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  let streamId = 0;
  async function request(method, path, record) {
    const target = device.openResponse(++streamId);
    const body = record ? Buffer.from(JSON.stringify(record)) : Buffer.alloc(0);
    await device.handleStream({ target, streamId, method, path: "/v1/invocations" + path,
      headers: { "x-capy-thread": state.jam }, chunks: [body], bytes: body.length });
    return target;
  }
  const payload = target => JSON.parse(frames.find(b => typeof b !== "string"
    && b.readUInt32BE(0) === target.streamId).subarray(4));
  const post = (i, query = "?wait=0") => request("POST", query, {
    invocationId: "private-inv-" + i, handler: "bash", params: { command: "echo private-args-" + i },
  });
  const get = (i, query = "") => request("GET", "/private-inv-" + i + query);
  const cancel = async i => {
    const target = await request("POST", "/private-inv-" + i + "/cancel");
    assert.deepEqual(payload(target), { status: "cancelled" });
  };
  const both = async () => { await cancel(8); await cancel(9); };
  const terminal = id => hub.invocations.terminalOf(state.jam, id);
  const app = {
    async createJam(_auth, _org, input, _signal, _client, opts) {
      creates.push(input);
      if (!state.jam) {
        state.jam = input.jamId;
        await post(8);
        await post(9);
      } else {
        assert.deepEqual(opts, { retry: false });
        const context = hub.contextOf(input.jamId);
        assert.equal(context.recoveryTextOnly, true);
        assert.equal(context.toolChoice, "none");
        assert.deepEqual(context.clientTools, []);
        await state.creating?.(input);
      }
      return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
    },
    async getJam(_auth, _org, id) {
      reads.push(id);
      await state.reading?.();
      return { id, status: state.status, ask: null };
    },
    async interruptJam(_auth, _org, id) { interrupts.push(id); },
    async sendMessage(_auth, _org, id, input) { sends.push([id, input]); },
  };
  const chat = new ChatUseCase({
    app, toolBridge: hub, conversations: reg, logger, nativeBridgePrimary: true, toolsEnabled: true,
    clock: { now }, ids: { uuid: () => "demo-" + ++state.seq, ulid: () => "demo-" + ++state.seq },
    device: { async ensure() { return { id: "device" }; } },
    realtime: { async *stream({ onSubscribed }) {
      const initial = !state.subscriptions;
      state.subscriptions = (state.subscriptions ?? 0) + 1;
      await state.subscribing?.();
      onSubscribed();
      await state.subscribed?.();
      if (!initial) yield { type: "delta", text: "ok" };
      yield { type: "done" };
    } },
  });
  chat.sessionJwt = async () => {};
  chat.withFreshJwt = async (_session, _signal, fn) => fn();
  async function turn(messages, extra = {}, params = {}) {
    const run = { conversationKey: "parent", clientWorkDir: root, ...extra };
    const output = [];
    for await (const e of chat.stream(session, { model: "m", messages, tools, ...params }, run)) {
      if (e.type === "error") throw e.error;
      output.push(e);
    }
    return { run, output, text: output.map(e => e.text ?? "").join("") };
  }
  async function seed() {
    const { output } = await turn(base, { responseId: "original" });
    const calls = output.find(e => e.type === "tool").calls;
    assert.equal(calls.length, 2);
    const parent = reg.getResponse("original");
    const echo = { role: "assistant", content: "", toolCalls: calls };
    const results = calls.map(asResult);
    const real = [...base, echo, ...results];
    return { calls, parent, echo, results, real, ask: [...real, question] };
  }
  return { hub, chat, reg, device, state, events, creates, sends, reads, interrupts, post, get, cancel, both,
    terminal, payload, connect, turn, seed, registry, ledgerFile, dir };
}

test("现场回放 8/9/10 在 146113/147056/147629ms 逐个取消，175s 回填仅确认，真实追问隔离一次", async t => {
  const f = fixture(t, { ledger: true });
  const { calls, real, parent } = await f.seed();
  const start = f.state.time;
  await f.post(10);
  const pending = f.hub.pendingFor(parent.jamId);
  assert.deepEqual(pending.map(p => p.clientState), ["offered", "offered", "queued"]);
  // 第 10 项仍在队列里，持续轮询到显式取消前的最后一个窗口。
  for (const elapsed of [30000, 60000, 90000, 120000]) {
    f.state.time = start + elapsed;
    assert.deepEqual(f.payload(await f.get(10, "?wait=0")), { status: "running" });
  }
  assert.equal(f.hub.pendingFor(parent.jamId).length, 3);
  for (const [i, elapsed] of [[8, 146113], [9, 147056], [10, 147629]]) {
    f.state.time = start + elapsed;
    await f.cancel(i);
  }
  const settled = f.events.filter(e => e.phase === "settled");
  assert.deepEqual(settled.map(e => [e.call, e.elapsedMs, e.offered, e.pendingCount, e.settlementReason]), [
    [8, 146113, true, 2, "upstream_cancel"], [9, 147056, true, 1, "upstream_cancel"],
    [10, 147629, false, 0, "upstream_cancel"],
  ]);
  assert.deepEqual(f.events.filter(e => e.phase === "buffered").map(e => e.call), [8, 9, 10]);
  assert.deepEqual(f.events.filter(e => e.name === "invocation_cancel").map(e =>
    [e.host, e.connectionId, e.call, e.hit, e.offered, e.settled]), [8, 9, 10].map(i => [f.hub.host, 1, i, true, i < 10, false]));
  f.state.time = start + 175000;
  assert.equal((await f.turn(real)).text, LATE_RETURN_NOTICE);
  assert.equal((await f.turn([...real, job])).text, LATE_RETURN_NOTICE);
  assert.equal((await f.turn([...real, followup, finished])).text, LATE_RETURN_NOTICE);
  assert.equal(f.creates.length, 1);
  assert.equal(f.state.subscriptions, 1);
  assert.equal(parent.recoveryAttempt, undefined);
  assert.deepEqual(f.reads, []);
  assert.equal(f.hub.hasPending(parent.jamId), false);
  assert.deepEqual(pending.map(p => f.terminal(p.callId).clientState), ["late_returned", "late_returned", "queued"]);
  const ask = [...real, followup, job, finished, question];
  const result = await f.turn(ask, { responseId: "child" });
  assert.equal(result.run.recoveryTextOnly, true);
  assert.equal(result.run.historyKind, "recovered");
  assert.deepEqual(f.reads, [parent.jamId]);
  assert.equal(f.creates.length, 2);
  assert.notEqual(f.reg.getResponse("child").jamId, parent.jamId);
  assert.match(f.creates[1].message, /当前有哪些不确定性/u);
  assert.doesNotMatch(f.creates[1].message, /private-|background job|tool_calls|pwsh|call_/u);
  await assert.rejects(f.turn(ask), invalid);
  assert.equal(f.creates.length, 2);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.interrupts, []);
  assert.equal(f.hub.callSerial, 10);
  const reply = f.payload(await f.get(8));
  assert.match(JSON.stringify(reply), /调用已取消/u);
  assert.doesNotMatch(JSON.stringify(reply), /private-result/u);
  assert.deepEqual(f.payload(await f.post(8)), reply);
  const record = f.terminal(calls[0].id);
  assert.equal(record.delivered && record.accepted, true);
  assert.equal(record.settlementReason, "upstream_cancel");
  assert.equal(record.invocationState, "cancelled");
  assert.equal(record.settledAt, start + 146113);
  assert.equal(f.hub.settle(parent.jamId, calls[0].id, { content: "overwrite" }), false);
  assert.equal(f.hub.callSerial, 10);
  assert.doesNotMatch(JSON.stringify(record), /private-|envelope|signature|params|command/u);
  const observable = f.events.filter(e => ["invocation_cancel", "invocation_poll", "bridge_delivery", "late_tool_return"].includes(e.name));
  assert.doesNotMatch(JSON.stringify(observable), /private-|demo-|call_|pwsh|project|command|token|invocationId/iu);
  assert.equal(observable.filter(e => e.phase === "matched").length, 0);
  assert.doesNotMatch(readFileSync(f.ledgerFile, "utf8"), /private-|call_|upstream_cancel|late_returned/u);
});

test("只取消一项时拒绝整批，第二项及后到项保持原对象，全部终结后方可恢复", async t => {
  const f = fixture(t);
  const { parent, calls, ask } = await f.seed();
  await f.post(10);
  const [, second, third] = f.hub.pendingFor(parent.jamId);
  const failAll = t.mock.method(f.hub, "failAll");
  await f.cancel(8);
  await assert.rejects(f.turn(ask), blocked);
  assert.equal(f.hub.findByCallId(calls[1].id), second);
  await f.cancel(9);
  await assert.rejects(f.turn(ask), blocked);
  assert.equal(f.hub.findByCallId(third.callId), third);
  assert.equal(third.settled, false);
  assert.equal(parent.recoveryAttempt, undefined);
  assert.equal(failAll.mock.callCount(), 0);
  await f.cancel(10);
  await f.turn(ask);
  assert.ok(failAll.mock.calls.every(c => c.arguments[0] !== parent.jamId));
  assert.deepEqual(f.interrupts, []);
});

test("reset 与断线只摘除响应目标，重连同号 GET 和重复 POST 接回一个调用", async t => {
  const f = fixture(t);
  f.state.jam = "jam";
  f.hub.register("jam", { clientTools: tools.map(tool => tool.function) });
  const a = await f.post(8, "");
  const [entry] = f.hub.pendingFor("jam");
  assert.equal(a.state, "attached");
  f.device.resetStream(a.streamId);
  assert.equal(a.state, "detached");
  const b = await f.get(8);
  f.device.retireConnection(f.device.ws);
  assert.equal(b.state, "detached");
  assert.equal(entry.invocationState, "pending");
  assert.equal(entry.waiters.length, 0);
  f.connect();
  const c = await f.get(8), d = await f.post(8, "");
  assert.equal(f.hub.callSerial, 8);
  assert.equal(f.hub.settle("jam", entry.callId, { content: "once" }), true);
  assert.equal(c.state, "written");
  assert.equal(d.state, "written");
  assert.deepEqual(f.payload(c), f.payload(d));
  assert.equal(f.terminal(entry.callId).clientState, "returned");
  assert.deepEqual(f.events.filter(e => e.name === "device_response_dropped").map(e => e.reason), ["reset", "retire"]);
});

test("hold / wait 仅到期返回 running，窗口有界且同一调用的轮询日志限频", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  f.state.jam = "jam";
  f.hub.register("jam", { clientTools: tools.map(tool => tool.function) });
  const a = await f.post(8, "?hold=99999&wait=0");
  t.mock.timers.tick(30000);
  assert.deepEqual(f.payload(a), { status: "running" });
  for (let i = 0; i < 3; i++) {
    const b = await f.get(8, "?wait=25000");
    t.mock.timers.tick(25000);
    assert.deepEqual(f.payload(b), { status: "running" });
  }
  const polls = f.events.filter(e => e.name === "invocation_poll");
  assert.deepEqual(polls.map(e => [e.method, e.wait, e.hold, e.waitMs, e.running]),
    [["POST", true, true, 30000, true], ["GET", true, false, 25000, true]]);
  assert.equal(f.hub.invocations.results.size, 0);
  assert.equal(f.hub.pendingFor("jam")[0].invocationState, "pending");
});

for (const timing of ["subscribing", "subscribed", "matched"]) {
  test("订阅回填竞态 " + timing + " 取消后不向失效对象 settle，保留未取消项", async t => {
    const f = fixture(t);
    const { parent, real, calls } = await f.seed();
    const settle = t.mock.method(f.hub, "settle");
    let cancelling;
    if (timing === "matched") {
      f.state.observe = (_name, fields) => {
        if (fields.phase === "matched" && fields.call === 8) cancelling = f.cancel(8);
      };
    } else f.state[timing] = () => f.cancel(8);
    await assert.rejects(f.turn(real), invalid);
    await cancelling;
    assert.equal(settle.mock.callCount(), 0);
    assert.equal(f.terminal(calls[0].id).settlementReason, "upstream_cancel");
    assert.equal(f.hub.findByCallId(calls[1].id).settled, false);
    assert.equal(f.hub.sessionOf(parent.jamId), null);
    assert.equal(parent.heldTool, true);
    assert.equal(parent.busy, false);
    assert.deepEqual(f.interrupts, []);
  });
}

test("120s 转后台、175s 回填且持续轮询时仍走正常订阅，漏回只结算当批", async t => {
  const f = fixture(t);
  const { parent, echo, results, calls } = await f.seed();
  f.state.time += 120000;
  await f.post(10);
  f.state.time += 30000;
  assert.deepEqual(f.payload(await f.get(10, "?wait=0")), { status: "running" });
  f.state.time += 25000;
  const { run, output } = await f.turn([...base, echo, results[0]]);
  assert.equal(run.historyKind, "tool");
  assert.equal(f.terminal(calls[0].id).settlementReason, "client_result");
  assert.equal(f.terminal(calls[1].id).settlementReason, "missing_result");
  const [next] = output.find(e => e.type === "tool").calls;
  assert.equal(f.hub.findByCallId(next.id).deliveryId, 10);
  assert.equal(parent.heldTool, true);
});

test("120s 转后台、175s 回填时无后续轮询的排队项已放弃，原交付仍正常结算", async t => {
  const f = fixture(t);
  const { parent, calls, real } = await f.seed();
  f.state.time += 120000;
  await f.post(10);
  const queued = f.hub.pendingFor(parent.jamId).at(-1);
  f.state.time += 55000;
  const { text, output } = await f.turn(real);
  assert.equal(text, "ok");
  assert.equal(output.some(event => event.type === "tool"), false);
  assert.equal(f.terminal(queued.callId).settlementReason, "upstream_abandoned");
  for (const call of calls) assert.equal(f.terminal(call.id).settlementReason, "client_result");
  assert.equal(f.hub.invocations.hasPendingForJam(parent.jamId), false);
  assert.deepEqual(f.interrupts, []);
});

test("900s 本地超时保持独立整批超时恢复和原线程发送语义", async t => {
  const f = fixture(t);
  const { parent, calls, ask } = await f.seed();
  f.state.time += 899999;
  f.hub.sweepToolTimeouts(parent.jamId);
  assert.equal(f.hub.pendingFor(parent.jamId).length, 2);
  f.state.time++;
  f.hub.sweepToolTimeouts(parent.jamId);
  await new Promise(resolve => setImmediate(resolve));
  const offer = f.chat.offersByEntry.get(parent);
  assert.equal(f.hub.invocations.allTimedOut(parent.jamId, offer.ids), true);
  assert.equal(f.hub.invocations.cancelledBatch(parent.jamId, offer.deliveries), false);
  assert.equal(f.terminal(calls[0].id).invocationState, "timed_out");
  assert.equal(f.terminal(calls[1].id).settlementReason, "tool_timeout");
  await f.turn(ask);
  assert.equal(f.creates.length, 1);
  assert.equal(f.sends[0][0], parent.jamId);
  assert.match(f.sends[0][1].text, /本地等待上限/u);
  assert.doesNotMatch(f.sends[0][1].text, /private-result/u);
});

test("混合取消与超时终态不能充当任一完整恢复批次", async t => {
  const f = fixture(t);
  const { parent, ask } = await f.seed();
  await f.cancel(8);
  f.state.time += 900000;
  f.hub.sweepToolTimeouts(parent.jamId);
  await new Promise(resolve => setImmediate(resolve));
  const offer = f.chat.offersByEntry.get(parent);
  assert.equal(f.hub.invocations.allTimedOut(parent.jamId, offer.ids), false);
  assert.equal(f.hub.invocations.cancelledBatch(parent.jamId, offer.deliveries), false);
  await assert.rejects(f.turn(ask), invalid);
  assert.equal(f.creates.length, 1);
});

test("声明变化、注销、整批失败、调用方取消均有独立结算原因，拒绝非枚举观测值", async t => {
  for (const reason of ["declaration_changed", "unregister", "fail_all", "caller_abort", "tool_failure"]) {
    const hub = new ToolBridgeHub();
    const logs = [];
    hub.logger = { event: (_, data) => logs.push(data) };
    const context = hub.register("jam", { clientTools: tools.map(tool => tool.function) });
    const { callId } = hub.hold("jam", { invocationId: "one", handler: "bash", params: { command: "echo private-args" } });
    if (reason === "declaration_changed") {
      context.clientTools = [];
      assert.deepEqual(hub.callsForDelivery("jam", hub.flushHeld("jam")), []);
    } else if (reason === "unregister") hub.unregister("jam");
    else if (reason === "fail_all") hub.failAll("jam");
    else if (reason === "caller_abort") hub.cancel("jam");
    else hub.fail("jam", callId, "private-body", { reason: "private-label" });
    assert.equal(hub.invocations.terminalOf("jam", callId).settlementReason, reason);
    assert.equal(logs.find(e => e.phase === "settled").settlementReason, reason);
    assert.doesNotMatch(JSON.stringify(logs), /private-/u);
    hub.unregister("jam");
  }
});

for (const [name, change] of [
  ["缺项", m => m.splice(2, 1)],
  ["重复", m => { m[3] = m[2]; }],
  ["错号", m => { m[2].toolCallId = "other"; }],
  ["篡改调用", m => { m[1].toolCalls[0].arguments = "{}"; }],
  ["篡改前缀", m => { m[0] = user("other"); }],
  ["混合合成占位", m => { m[2].error = { code: "TOOL_OUTCOME_UNKNOWN" }; }],
]) {
  test("显式取消后不接受" + name + "，也不消耗机会", async t => {
    const f = fixture(t);
    const { parent, ask, calls } = await f.seed();
    await f.both();
    const altered = structuredClone(ask);
    change(altered);
    await assert.rejects(f.turn(altered), invalid);
    assert.equal(parent.recoveryAttempt, undefined);
    assert.equal(f.terminal(calls[0].id).clientState, "offered");
    assert.equal(f.creates.length, 1);
    assert.deepEqual(f.sends, []);
    assert.deepEqual(f.reads, []);
  });
}

test("严格核对代次、桥、目录、增量和响应引用，纯快照与强制工具不能启动恢复", async t => {
  const f = fixture(t);
  const { parent, real, ask, calls } = await f.seed();
  await f.both();
  for (const [extra, params] of [
    [{ clientWorkDir: "other" }], [{ currentClientRoot: () => "other" }], [{ deltaInput: true }],
    [{ reuseEntry: parent }, { previousResponseId: "original" }], [{}, { previousResponseId: "original" }],
    [{}, { toolChoice: "required" }],
  ]) await assert.rejects(f.turn(ask, extra, params), invalid);
  const offer = f.chat.offersByEntry.get(parent);
  const delivery = offer.deliveries.get(calls[0].id);
  for (const [obj, key, value] of [[offer, "hub", {}], [parent, "generation", 999],
    [delivery, "generation", Symbol()], [delivery, "deliveryId", 999]]) {
    const prior = obj[key];
    obj[key] = value;
    await assert.rejects(f.turn(ask), invalid);
    obj[key] = prior;
  }
  const snapshot = user("<system-reminder>\nTime sampled while preparing turn 4, step 1\n</system-reminder>");
  assert.equal((await f.turn([...real, snapshot])).text, LATE_RETURN_NOTICE);
  assert.equal(parent.recoveryAttempt, undefined);
  assert.equal(f.creates.length, 1);
  assert.deepEqual(f.reads, []);
});

test("只读探测不打断 running/waiting，failed 才隔离，分拆回声仅上传新问题附件", async t => {
  const f = fixture(t);
  const { parent, calls, results } = await f.seed();
  await f.both();
  const ask = [...base, ...calls.map(c => ({ role: "assistant", toolCalls: [c] })),
    ...results.reverse(), job, question, finished];
  for (const status of ["running", "waiting", "unknown"]) {
    f.state.status = status;
    await assert.rejects(f.turn(ask), blocked);
    assert.equal(parent.recoveryAttempt, undefined);
  }
  f.state.status = "failed";
  await f.turn(ask, { fileEntries: [
    { messageIndex: 0, file: { fileId: "old" } },
    { messageIndex: ask.indexOf(job), file: { fileId: "notice" } },
    { messageIndex: ask.indexOf(question), file: { fileId: "new" } },
  ] });
  assert.deepEqual(f.creates[1].files, [{ fileId: "new" }]);
  assert.deepEqual(f.interrupts, []);
  assert.equal(f.reads.length, 4);
});

test("探测期间新预留、附件上传期间新 pending 都中止恢复，不触碰父调用", async t => {
  const f = fixture(t);
  const { parent, ask } = await f.seed();
  await f.both();
  let claim;
  f.state.reading = () => { claim = f.hub.invocations.begin(parent.jamId,
    { invocationId: "reserved", handler: "bash", params: {} }); };
  await assert.rejects(f.turn(ask), blocked);
  assert.equal(claim.entry.settled, false);
  f.hub.invocations.release(claim.entry);
  f.state.reading = undefined;
  await assert.rejects(f.turn(ask, { uploadFiles: async () => { await f.post(10); return []; } }), blocked);
  assert.equal(f.hub.pendingFor(parent.jamId)[0].deliveryId, 10);
  assert.equal(parent.recoveryAttempt, undefined);
  assert.equal(f.creates.length, 1);
});

test("创建结果未知保留一次性占位，禁止重发或重建", async t => {
  const f = fixture(t);
  const { parent, ask } = await f.seed();
  await f.both();
  f.state.creating = () => { throw new Error("offline"); };
  await assert.rejects(f.turn(ask), /offline/u);
  assert.ok(parent.recoveryAttempt);
  await assert.rejects(f.turn(ask), invalid);
  assert.equal(f.creates.length, 2);
  assert.equal(parent.busy, false);
  assert.deepEqual(f.sends, []);
});

test("结果字节淘汰只保留核对信息，TTL 和容量淘汰后不可凭历史复活", async t => {
  const f = fixture(t, { ttl: 1000, bytes: 1 });
  const { parent, ask, calls, real } = await f.seed();
  await f.both();
  assert.equal(f.hub.invocations.bytes, 0);
  assert.equal((await f.turn(real)).text, LATE_RETURN_NOTICE);
  for (let i = 0; i < 256; i++) {
    const { entry } = f.hub.invocations.begin("other", { invocationId: "id" + i, handler: "demo", params: {} });
    f.hub.invocations.complete(entry, { status: "succeeded" });
  }
  assert.equal(f.hub.invocations.results.size, 256);
  assert.equal(f.terminal(calls[0].id), undefined);
  await assert.rejects(f.turn(ask), invalid);
  f.state.time += 1001;
  f.hub.invocations.prune();
  assert.equal(f.hub.invocations.results.size, 0);
  assert.equal(parent.recoveryAttempt, undefined);
});

for (const [backend, Store] of [["file", FileConversationStore], ["sqlite", SqliteConversationStore]]) {
  test(backend + " 跨进程并存写入不覆盖父子映射，重启后没有原桥或迟到恢复授权", async t => {
    const f = fixture(t, { Store, ledger: true });
    const { parent, ask, real } = await f.seed();
    await f.both();
    const before = f.registry();
    const other = new ChatUseCase({ ...f.chat.options, conversations: before, toolBridge: new ToolBridgeHub() });
    other.sessionJwt = f.chat.sessionJwt;
    other.withFreshJwt = f.chat.withFreshJwt;
    const iterator = other.stream(session, { model: "m", messages: real, tools }, { conversationKey: "parent", clientWorkDir: root });
    await assert.rejects(iterator.next(), invalid);
    assert.equal(other.options.toolBridge.hasPending(parent.jamId), false);
    f.state.creating = () => {
      const child = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", `
        import { ConversationRegistry } from "./src/capy/application/conversation.mjs";
        import { ${Store.name} } from "./src/capy/adapters/capy/${backend === "file" ? "" : "sqlite-"}conversation-store.mjs";
        const store = new ${Store.name}({ dir: process.env.MAGPIE_CAPY_STATE_DIR });
        const reg = new ConversationRegistry({ store });
        const parent = reg.getResponse("original");
        if (!parent?.recoveryAttempt) throw new Error("missing claim");
        reg.bind("peer", { accountKey: parent.accountKey, orgId: parent.orgId, jamId: "other", modelId: "m" });
        store.close?.();
      `], { encoding: "utf8", env: { ...process.env, MAGPIE_CAPY_STATE_DIR: f.dir, MAGPIE_CAPY_STORE: backend } });
      assert.equal(child.status, 0, child.stderr);
    };
    await f.turn(ask, { responseId: "child" });
    const restored = f.registry();
    const old = restored.getResponse("original"), child = restored.getResponse("child");
    assert.equal(old.jamId, parent.jamId);
    assert.equal(old.generation, parent.generation);
    assert.equal(old.recoveryAttempt, parent.recoveryAttempt);
    assert.notEqual(child.jamId, old.jamId);
    assert.equal(child.heldTool, false);
    assert.equal(restored.get("peer").jamId, "other");
    assert.doesNotMatch(JSON.stringify(restored.store.loadAll()), /private-|call_|upstream_cancel|late_returned/u);
    f.chat.options.conversations = restored;
    await assert.rejects(f.turn(ask), invalid);
    assert.equal(f.creates.length, 2);
    assert.deepEqual(f.sends, []);
  });

  test(backend + " TTL 和容量压力保留活跃父桥及响应引用，仍可真实回填", async t => {
    const f = fixture(t, { Store, threadTtl: 1000, max: 1 });
    const { parent, real, calls } = await f.seed();
    f.state.time += 2000;
    f.reg.sweep();
    assert.equal(f.reg.getResponse("original"), parent);
    f.reg.bind("extra", { jamId: "other", accountKey: parent.accountKey, orgId: "offline" });
    assert.equal(f.reg.get("parent"), parent);
    assert.equal(f.reg.entries.size, 1);
    assert.equal(f.hub.pendingFor(parent.jamId).length, 2);
    await f.turn(real);
    assert.equal(f.terminal(calls[1].id).settlementReason, "client_result");
    assert.equal(parent.heldTool, false);
  });
}
