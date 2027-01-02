import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { watchHostInput } from "../src/capy/adapters/host/http-gateway.mjs";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { SqliteConversationStore } from "../src/capy/adapters/capy/sqlite-conversation-store.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry, hashDigests, messageDigestsOf, sentHistoryOf } from "../src/capy/application/conversation.mjs";
import { declaredHistory } from "../src/capy/application/turn-history.mjs";
import { planTurnWithBranchPolicy } from "../src/capy/application/turn-decision.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { RESTART_RETURN_NOTICE, recoverStaleHeldTool } from "../src/capy/application/tool-recovery.mjs";
import { accountKey } from "../src/capy/domain/account.mjs";
import { PROMPT_CHAR_LIMIT } from "../src/capy/domain/chat.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

const session = { uid: "worker", orgId: "offline" };
const conversation = { sessionId: "private-session", subagentId: "executor" };
const root = "F:/project/private-root";
const deviceId = "private-device";
const scope = createHash("sha256").update(JSON.stringify([accountKey(session), session.orgId, deviceId])).digest("hex");
const conflict = { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态.*避免重复操作/u };
const tools = [{ type: "function", function: { name: "pwsh", parameters: { type: "object",
  properties: { command: { type: "string" } }, required: ["command"] } } }];
const user = content => ({ role: "user", content });
const question = user("请先核实进度");
const invocation = index => ({
  invocationId: "private-invocation-" + index, scope, root: "F:/private-worktree", handler: "bash",
  params: { command: "echo private-command-" + index },
});

// 两个宿主只共享磁盘。在真实提交、回填、租约、快照及账本路径上替换网络与时钟。
async function fixture(t, { Store = FileConversationStore, close = true, count = 2, identity = conversation,
  clientWorkDir = root, deltaInput = false, beforeOffer, early, normalCreate = false, initial } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "capy-restart-"));
  const invocationLedgerFile = join(dir, "ledger.json");
  const hosts = [], callbacks = [];
  const state = { time: Date.now(), serial: 0, seeding: early === "prior" };
  const now = () => state.time;
  const next = () => "demo-" + ++state.serial;
  t.after(() => {
    try {
      for (const { hub, store } of hosts) {
        for (const jam of hub.contexts.keys()) { hub.closeSession(jam); hub.unregister(jam); }
        store.close?.();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  function host(original = false) {
    const store = new Store({ dir });
    const registry = new ConversationRegistry({ store, now, pid: original ? 101 : 202,
      isOwnerExited: pid => pid === 101 && state.exited === true });
    const hub = new ToolBridgeHub({ invocationLedgerFile, now, batchMs: 1, waitMs: 600000, resultTtlMs: 60000 });
    const trace = [];
    function offer(jamId) {
      state.jam = jamId;
      for (let i = 0; i < count; i++) {
        const held = hub.hold(jamId, { ...invocation(i), respond: value => callbacks.push(value) });
        assert.ok(held.callId);
      }
      beforeOffer?.(hub, registry);
    }
    const app = {
      async createJam(_auth, _org, input, _signal, _client, opts) {
        trace.push(["create", input.message]);
        if (original) {
          if (!state.seeding) offer(input.jamId);
        } else if (!normalCreate) {
          assert.deepEqual(opts, { retry: false });
          assert.equal(hub.contextOf(input.jamId).recoveryTextOnly, true);
          assert.deepEqual(hub.contextOf(input.jamId).clientTools, []);
        }
        return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
      },
      async getJam(_auth, _org, id) {
        trace.push(["probe", id]);
        await state.probe?.();
        return { id, status: "idle", ask: null };
      },
      async sendMessage(_auth, _org, id, input) {
        trace.push(["send", id, input.text]);
        if (original && early === "prior") offer(id);
      },
      async interruptJam() { trace.push(["interrupt"]); },
    };
    const chat = new ChatUseCase({
      app, conversations: registry, toolBridge: hub, toolsEnabled: true, nativeBridgePrimary: true,
      clock: { now }, ids: { uuid: next, ulid: next },
      device: {
        peek() { return { id: state.deviceId ?? deviceId, connected: true }; },
        async ensure() { trace.push(["device"]); return { id: deviceId }; },
      },
      realtime: { async *stream({ onSubscribed }) {
        trace.push(["subscribe"]);
        onSubscribed();
        if (!original || state.seeding || state.returning) yield { type: "delta", text: "ok" };
        yield { type: "done" };
      } },
    });
    chat.sessionJwt = async () => {};
    chat.withFreshJwt = async (_session, _signal, fn) => fn();
    const stream = (messages, run = {}, extra = {}, preflight = false) =>
      chat.stream(session, { model: "m", messages, tools, ...extra }, {
        conversation: identity, clientWorkDir, deltaInput, ...run,
      }, preflight);
    async function turn(...args) {
      const out = await Array.fromAsync(stream(...args));
      const error = out.find(e => e.type === "error");
      if (error) throw error.error;
      return out;
    }
    const instance = { store, registry, hub, trace, turn, stream, chat, entry: () => registry.getResponse("original") };
    hosts.push(instance);
    return instance;
  }
  const first = host(true);
  const prefix = initial ?? [{ role: "system", content: "environment" }, user("private-goal")];
  if (state.seeding) {
    await first.turn(prefix, { responseId: "prior" });
    prefix.push({ role: "assistant", content: "ok" }, user("next"));
    state.seeding = false;
  }
  const reader = early && host();
  const prior = reader && reader.registry.getResponse("prior");
  if (early) assert.equal(reader.entry(), undefined);
  const card = (await first.turn(prefix, { responseId: "original" })).find(event => event.type === "tool");
  assert.equal(card.calls.length, count);
  const results = card.calls.map(({ id }, i) => ({ role: "tool", toolCallId: id, content: "private-output-" + i, isError: !i }));
  const input = [...prefix, { role: "assistant", content: "", toolCalls: card.calls }, ...results];
  if (close) first.registry.markHeldToolsDisposed();
  const read = () => readFileSync(invocationLedgerFile, "utf8");
  const write = raw => writeFileSync(invocationLedgerFile, raw);
  return { first, host, reader, prior, state, input, prefix, results, calls: card.calls, callbacks, read, write,
    rows: () => JSON.parse(read()).records, ask: [...input, question] };
}

for (const Store of [FileConversationStore, SqliteConversationStore]) {
  for (const early of ["empty", "prior"]) {
    test(Store.name + " 重叠重载，交付晚于新宿主启动，完整回填刷新一次 " + early, async t => {
      const f = await fixture(t, { Store, early, close: false });
      const b = f.reader;
      const old = f.first.entry();
      assert.equal(old.ownerPid, 101);
      assert.equal(old.hostClosed, undefined);
      assert.equal(old.toolRecovery.state, "offered");
      assert.ok(f.rows().every(r => r.delivery.offered && r.state === "pending"));
      f.state.exited = true;
      const run = { responseId: "ack", conversation, clientWorkDir: root };
      const events = await Array.fromAsync(b.chat.stream(session, { model: "m", messages: f.input, tools }, run));
      assert.equal(run.historyKind, "host_restart_return");
      assert.notEqual(run.historyTruncated, true);
      assert.deepEqual(events, [{ type: "delta", text: RESTART_RETURN_NOTICE }, { type: "done" }]);
      assert.equal(b.entry().ownerPid, undefined);
      assert.equal(b.entry().hostClosed, undefined);
      assert.equal(b.entry().jamId, old.jamId);
      if (early === "prior") {
        assert.equal(f.prior.dropped, true);
        assert.equal(b.registry.getResponse("prior"), b.entry());
        assert.equal(b.registry.isCurrentResponse("prior", b.entry(), conversation), false);
      }
      assert.equal(b.registry.isCurrentResponse("ack", b.entry(), conversation), true);
      assert.ok(f.rows().every(r => r.recovery && r.state === "completed"));
      await assert.rejects(b.turn(f.input), conflict);
      assert.deepEqual(b.trace, []);
      assert.deepEqual(f.callbacks, []);
    });
  }

  for (const mode of ["exit", "closed", "loaded"]) {
    test(Store.name + " 快速回填等待 drain 后重读退出证据 " + mode, async t => {
      const f = await fixture(t, { Store, early: "empty", close: false });
      const b = mode === "loaded" ? f.host() : f.reader;
      const before = f.read();
      const wait = t.mock.method(b.registry, "waitForOwner", async ms => {
        assert.ok(ms > 0);
        assert.equal(f.read(), before);
        assert.equal(b.entry()?.busy, mode === "loaded" ? false : undefined);
        if (mode === "closed") f.first.registry.retireHost();
        else f.state.exited = true;
      });
      assert.equal((await b.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
      assert.equal(wait.mock.callCount(), 1);
      assert.deepEqual(b.trace, []);
      assert.deepEqual(f.callbacks, []);
    });
  }

  test(Store.name + " 旧宿主仍活跃时有界等待，不覆盖本地或原桥，原宿主仍能结算", async t => {
    const f = await fixture(t, { Store, early: "empty", close: false });
    let waited = 0;
    t.mock.method(f.reader.registry, "waitForOwner", async ms => { waited += ms; });
    const before = f.read();
    await assert.rejects(f.reader.turn(f.input), conflict);
    assert.equal(waited, 2500);
    assert.equal(f.reader.registry.entries.size, 0);
    assert.equal(f.read(), before);
    assert.equal(f.first.hub.pendingFor(f.state.jam).length, 2);
    f.state.returning = true;
    await f.first.turn(f.input);
    assert.equal(f.callbacks.length, 2);
  });

  test(Store.name + " stdin 先结束，drain 后才写出的交付可安全退役并隔离追问", async t => {
    const stdin = new EventEmitter();
    let finishOther;
    const f = await fixture(t, { Store, early: "empty", close: false, beforeOffer(hub, registry) {
      finishOther = registry.beginRequest();
      watchHostInput(stdin, registry);
      stdin.emit("end");
      assert.equal(registry.retiring, true);
      assert.equal(hub.invocations.pending.size, 2);
    } });
    const entry = f.first.entry();
    try {
      assert.equal(entry.hostClosed, true, "另一条长流未结束也能退役新交付");
    } finally {
      finishOther();
    }
    assert.equal(f.first.hub.contextOf(entry.jamId), undefined);
    assert.equal(f.first.hub.invocations.pending.size, 0);
    assert.ok(f.rows().every(r => r.delivery.offered && r.state === "pending"));
    assert.equal((await f.reader.turn(f.ask, { responseId: "branch" })).at(-1).type, "done");
    assert.deepEqual(f.reader.trace.map(([kind]) => kind), ["probe", "create", "subscribe"]);
    assert.doesNotMatch(f.reader.trace[1][1], /private-|call_/u);
    assert.deepEqual(f.callbacks, []);
    assert.ok(f.reader.registry.isRecoveryJam(f.state.jam));
  });

  test(Store.name + " 等待期间出现本地租约时保留陈旧快照，释放后再核对", async t => {
    const f = await fixture(t, { Store, early: "prior", close: false });
    const b = f.reader;
    const before = f.read();
    const acquire = b.registry.acquire.bind(b.registry);
    let lease;
    t.mock.method(b.registry, "waitForOwner", async () => {
      lease = await acquire(f.prior.key);
      f.state.exited = true;
    });
    t.mock.method(b.registry, "acquire", key => acquire(key));
    try {
      await assert.rejects(b.turn(f.input), { status: 503 });
      assert.ok(lease.isCurrent());
      assert.equal(b.entry(), undefined);
      assert.equal(b.registry.getResponse("prior"), f.prior);
      assert.equal(f.read(), before);
    } finally {
      lease?.release();
    }
    assert.equal((await b.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
  });

  test(Store.name + " 重载后完整 pwsh 并行回填仅本地确认一次，旧引用、旧句柄和同号 POST 不复活", async t => {
    const f = await fixture(t, { Store });
    const b = f.host(), c = f.host();
    const entry = b.entry();
    const original = b.registry.responses.get("original").node;
    assert.ok(b.registry.isHostRestartedHeld(entry));
    assert.ok(b.registry.isRecoveryJam(entry.jamId));
    assert.equal(f.first.hub.contextOf(entry.jamId), undefined);
    assert.equal(f.first.hub.invocations.pending.size, 0);
    assert.equal(f.first.hub.settle(entry.jamId, f.calls[0].id, { content: "late" }), false);
    assert.ok(f.rows().every(row => row.state === "pending" && row.delivery.offered));
    const before = f.rows().map(row => row.delivery);
    const input = [...f.prefix, ...f.calls.map(call => ({ role: "assistant", content: "", toolCalls: [call] })),
      ...f.results.toReversed()];
    const out = await b.turn(input, { responseId: "ack", uploadFiles: assert.fail });
    assert.deepEqual(out, [{ type: "delta", text: RESTART_RETURN_NOTICE }, { type: "done" }]);
    assert.deepEqual(b.trace, []);
    assert.equal(entry.heldTool, false);
    assert.equal(entry.toolRecovery.state, "interrupted");
    assert.equal(b.registry.responses.get("original").node, original);
    assert.equal(b.registry.isCurrentResponse("original", entry, conversation), false);
    assert.equal(b.registry.isCurrentResponse("ack", entry, conversation), true);
    assert.deepEqual(f.rows().map(row => row.delivery), before);
    assert.ok(f.rows().every(row => row.state === "completed" && row.recovery));
    assert.doesNotMatch(f.read() + JSON.stringify(b.store.loadAll()), /private-|call_|echo |pwsh|F:\//u);
    for (const other of [c, b, f.host()]) {
      await assert.rejects(other.turn(input), conflict);
      assert.deepEqual(other.trace, []);
      const responses = [];
      const retry = other.hub.hold(entry.jamId, { ...invocation(0), respond: value => responses.push(value) });
      assert.equal(retry.cached, true);
      assert.equal(responses[0].error.code, "MachineServer.ResultUnavailable");
      assert.equal(other.hub.hold(entry.jamId, { ...invocation(0), params: {} }).conflict, true);
      assert.equal(other.hub.invocations.pending.size + other.hub.invocations.results.size, 0);
    }
    const fresh = f.host();
    const next = [...input, { role: "assistant", content: RESTART_RETURN_NOTICE }, question];
    const changed = structuredClone(next);
    changed.at(-3).isError = !changed.at(-3).isError;
    await assert.rejects(fresh.turn(changed), conflict);
    assert.equal((await fresh.turn(next)).at(-1).type, "done");
    const sent = fresh.trace.filter(([name]) => name === "send");
    assert.equal(sent.length, 1);
    assert.match(sent[0][2], /请先核实进度/u);
    assert.doesNotMatch(sent[0][2], /private-(?:output|goal|command|worktree|invocation)|call_/u);
    assert.deepEqual(f.callbacks, []);
  });

  test(Store.name + " 重启后 R + Q 仅认领一次隔离文字恢复，父工具不回写", async t => {
    const f = await fixture(t, { Store });
    const b = f.host();
    const out = await b.turn(f.ask, { responseId: "branch" });
    assert.equal(out.at(-1).type, "done");
    assert.ok(b.entry().recoveryAttempt);
    assert.notEqual(b.registry.getResponse("branch").jamId, f.state.jam);
    const created = b.trace.filter(([name]) => name === "create");
    assert.equal(created.length, 1);
    assert.ok(!b.trace.some(([kind]) => ["device", "send", "interrupt"].includes(kind)));
    assert.match(created[0][1], /请先核实进度/u);
    assert.doesNotMatch(created[0][1], /private-|call_|pwsh/u);
    assert.ok(f.rows().every(row => row.state === "completed" && row.recovery));
    const next = f.host();
    await assert.rejects(next.turn(f.ask), conflict);
    await assert.rejects(next.turn(f.input), conflict);
    assert.deepEqual(next.trace, []);
    assert.deepEqual(f.callbacks, []);
  });

  test(Store.name + " 重启后回填携带切换通知，仍须凭原批次确认或仅投递真实追问", async t => {
    const notice = user("[model changed: assistant turns above this point were generated by a; the session continues with b]");
    for (const ask of [false, true]) {
      const f = await fixture(t, { Store });
      const b = f.host();
      const input = [...(ask ? f.ask : f.input), notice];
      const out = await b.turn(input, { responseId: "return" });
      if (ask) {
        const created = b.trace.find(([kind]) => kind === "create");
        assert.match(created[1], /请先核实进度/u);
        assert.doesNotMatch(created[1], /model changed|private-|call_/u);
        assert.ok(b.entry().recoveryAttempt);
      } else {
        assert.equal(out[0].text, RESTART_RETURN_NOTICE);
        assert.deepEqual(b.trace, []);
      }
      assert.ok(f.rows().every(row => row.state === "completed" && row.recovery));
      await assert.rejects(b.turn(input), conflict);
      assert.deepEqual(f.callbacks, []);
    }
  });
}

for (const Store of [FileConversationStore, SqliteConversationStore]) {
  for (const closed of [false, true]) {
    for (const mode of ["append", "changed", "rewound", "rewound-changed"]) {
      test(Store.name + " 重载遗留 held 批次历史继续后另起分支 " + (closed ? "已关闭 " : "仅退出 ") + mode, async t => {
        const f = await fixture(t, { Store, close: closed, count: 1, normalCreate: true });
        const b = f.host();
        if (!closed) f.state.exited = true;
        const old = b.entry();
        assert.ok(b.registry.isHostRestartedHeld(old));
        const rewound = mode.startsWith("rewound");
        const history = [
          ...f.prefix,
          ...rewound ? [] : [
            { role: "assistant", content: "", toolCalls: f.calls },
            ...f.results,
          ],
          { role: "assistant", content: "other-model-answer" },
          user("other-model-question"),
          { role: "assistant", content: "", toolCalls: [{ id: "other-call", name: "pwsh", arguments: "{\"command\":\"echo other\"}" }] },
          { role: "tool", toolCallId: "other-call", content: "other-result" },
          { role: "assistant", content: "other-model-done" },
          user("switch back question"),
          user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]"),
        ];
        if (mode.includes("changed")) history[1] = user("private-goal-rewritten");
        const events = [];
        b.chat.options.logger = { event: (...args) => events.push(args) };
        const out = await b.turn(history, { responseId: "branch" });
        assert.equal(out.at(-1).type, "done");
        const branch = b.registry.getResponse("branch");
        assert.ok(branch);
        assert.notEqual(branch.jamId, old.jamId);
        assert.equal(b.registry.getResponse("original"), old);
        assert.equal(old.heldTool, true);
        assert.equal(old.toolRecovery.state, "offered");
        const created = b.trace.filter(([kind]) => kind === "create");
        assert.equal(created.length, 1);
        assert.match(created[0][1], /switch back question/u);
        assert.match(created[0][1], /other-result/u);
        assert.ok(!created[0][1].includes("private-output-0"));
        assert.ok(!created[0][1].includes("private-command-0"));
        const branchEvent = events.find(([name]) => name === "history_resume_branch");
        assert.ok(branchEvent);
        assert.equal(branchEvent[1].mode, "host_restart_held");
        assert.ok(branchEvent[1].reason);
        assert.equal(branchEvent[1].messages, history.length);
        assert.equal(branchEvent[1].sentCount, 2);
        assert.equal(branchEvent[1].stripped, rewound ? 0 : 1);
        assert.deepEqual(f.callbacks, []);
        const next = [...history, { role: "assistant", content: out.map(e => e.text).join("") }, user("next question")];
        await b.turn(next, { responseId: "next" });
        const sent = b.trace.filter(([kind]) => kind === "send");
        assert.equal(sent.length, 1);
        assert.equal(sent[0][1], branch.jamId);
        assert.equal(b.registry.getResponse("next"), branch);
        assert.match(sent[0][2], /next question/u);
        assert.ok(!sent[0][2].includes(f.calls[0].id));
        assert.deepEqual(f.callbacks, []);
      });
    }
  }

  test(Store.name + " 旧单项已回退且账本已淘汰，229→446 条、206 对工具历史仍可切回", async t => {
    const pairs = Array.from({ length: 206 }, (_, i) => [
      { role: "assistant", content: "", toolCalls: [{ id: "other-" + i, name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "other-" + i, content: "result-" + i },
    ]);
    const clock = n => user(`<system-reminder>Time sampled while preparing turn ${n}, step 1</system-reminder>`);
    const frames = Array(9).fill({ role: "developer", content: "context" });
    const initial = [user("start"), ...pairs.slice(0, 108).flat(), { role: "assistant", content: "previous answer" },
      ...frames.slice(1), clock(1), user("previous goal"), clock(2)];
    assert.equal(initial.length, 229);
    const f = await fixture(t, { Store, initial, close: false, count: 1, normalCreate: true });
    f.state.exited = true;
    f.write(JSON.stringify({ version: 1, records: [] }));
    const b = f.host(), before = f.read(), events = [];
    b.chat.options.logger = { event: (...args) => events.push(args) };
    const input = [...initial.slice(0, -1), clock(3), ...pairs.slice(108).flat(), ...frames, ...frames,
      { role: "assistant", content: "finished elsewhere" }, question,
      user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]")];
    assert.equal(input.length, 446);
    const digests = messageDigestsOf(input);
    const plan = planTurnWithBranchPolicy(b.entry(), {
      messages: input, digests, history: declaredHistory(input, digests, true), sameScope: true,
      restarted: true, branchPolicy: { branchReason: "host_restart_held", allowTrim: true },
    });
    assert.equal(plan.branchReason, "host_restart_held");
    assert.equal(plan.allowTrim, true);
    assert.ok(Object.isFrozen(plan));
    await b.turn(input, { responseId: "resumed" });
    assert.deepEqual(events.find(([name]) => name === "history_resume_branch")?.[1], {
      mode: "host_restart_held", reason: "memory_reply", messages: 446, sentCount: 229, stripped: 0,
    });
    const created = b.trace.find(([kind]) => kind === "create")[1];
    assert.match(created, /result-205/u);
    assert.doesNotMatch(created, /private-output|private-command/u);
    assert.equal(b.registry.getResponse("resumed").sentCount, 446);
    assert.equal(b.entry().heldTool, true);
    assert.equal(f.read(), before);
    assert.deepEqual(f.callbacks, []);
  });

  test(Store.name + " 旧单项已回退，229→447 条超长工具历史切回后按原始前缀续聊", async t => {
    const large = "x".repeat(11000);
    const pairs = Array.from({ length: 206 }, (_, i) => [
      { role: "assistant", content: "", toolCalls: [{ id: "other-" + i, name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "other-" + i, content: "result-" + i + (i < 112 ? "" : large) },
    ]);
    const clock = n => user(`<system-reminder>Time sampled while preparing turn ${n}, step 1</system-reminder>`);
    const initial = [user("start"), ...pairs.slice(0, 112).flat(), { role: "assistant", content: "previous answer" },
      clock(1), user("previous goal"), clock(2)];
    const f = await fixture(t, { Store, initial, count: 1, normalCreate: true });
    const b = f.host(), before = f.read(), events = [];
    b.chat.options.logger = { event: (...args) => events.push(args) };
    const input = [...initial.slice(0, -1), clock(3), ...pairs.slice(112).flat(),
      ...Array.from({ length: 14 }, (_, i) => [user("step-" + i), { role: "assistant", content: "done-" + i }]).flat(),
      question, user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]")];
    const digests = messageDigestsOf(input);
    const out = await b.turn(input, { responseId: "resumed" });
    assert.equal(out.at(-1).type, "done");
    assert.equal(events.find(([name]) => name === "fresh_branch_committed")?.[1].truncated, true);
    assert.deepEqual(events.find(([name]) => name === "history_resume_branch")?.[1], {
      mode: "host_restart_held", reason: "memory_reply", messages: 447, sentCount: 229, stripped: 0,
    });
    const created = b.trace.filter(([kind]) => kind === "create");
    assert.equal(created.length, 1);
    const prompt = created[0][1];
    assert.ok(prompt.length <= PROMPT_CHAR_LIMIT && prompt.includes("已省略中间"));
    assert.ok(prompt.includes("result-205") && prompt.includes("done-13") && prompt.includes(question.content));
    assert.ok(!prompt.includes(f.calls[0].id) && !prompt.includes("private-command") && !prompt.includes("private-output"));
    const branch = b.registry.getResponse("resumed");
    assert.equal(branch.sentCount, input.length);
    assert.equal(branch.prefixHash, hashDigests(digests));
    assert.deepEqual(branch.sentHistory, sentHistoryOf(input, digests, root));
    assert.equal(branch.toolHash, b.entry().toolHash);
    assert.equal(branch.filteredToolHistory, undefined);
    assert.equal(branch.rotationHistoryComplete, false);
    assert.equal(b.registry.isCurrentResponse("original", b.entry(), conversation), true);
    assert.equal(b.registry.isCurrentResponse("resumed", branch, conversation), true);
    await b.turn([...input, { role: "assistant", content: "ok" }, user("continue")], { responseId: "next" });
    assert.equal(b.registry.getResponse("next"), branch);
    assert.deepEqual(b.trace.filter(([kind]) => kind === "send").map(([, id]) => id), [branch.jamId]);
    assert.equal(b.entry().heldTool, true);
    assert.equal(f.read(), before);
    assert.deepEqual(f.callbacks, []);
  });

  test(Store.name + " 长分支先剥离旧批再裁剪，附件只取保留的用户块，重载缺失仍禁止重建", async t => {
    const f = await fixture(t, { Store, count: 1, normalCreate: true });
    const b = f.host(), before = f.read();
    const image = user([{ type: "text", text: "[From the result of read (tool call old):]" },
      { type: "text", text: "[附件: old-file]", attachmentDigest: "old" }]);
    const attached = user([{ type: "text", text: "background-" + "b".repeat(900) },
      { type: "text", text: "[附件: keep-file]", attachmentDigest: "keep" }]);
    const input = [{ role: "system", content: "s".repeat(PROMPT_CHAR_LIMIT) }, ...f.input.slice(1), image,
      attached, { role: "assistant", content: "a".repeat(900) }, attached,
      { role: "assistant", content: "finished elsewhere" }, question];
    let selected;
    await b.turn(input, { responseId: "branch", needsProbe: true, async uploadFiles(start, end, indexes) {
      selected = [start, end, [...indexes]];
      return [];
    } });
    assert.deepEqual(selected, [0, undefined, [input.length - 3, input.length - 1]]);
    const prompt = b.trace.find(([kind]) => kind === "create")[1];
    assert.ok(prompt.length <= PROMPT_CHAR_LIMIT && prompt.includes("[CAPY OMITTED#"));
    assert.ok(prompt.includes("keep-file") && prompt.includes("finished elsewhere") && prompt.includes(question.content));
    assert.ok(!/old-file|private-goal|private-output|private-command/u.test(prompt) && !prompt.includes(f.calls[0].id));
    const c = f.host(), branch = c.registry.getResponse("branch");
    assert.equal(branch.filteredToolHistory, true);
    assert.equal(branch.sentCount, input.length);
    assert.equal(branch.prefixHash, hashDigests(messageDigestsOf(input)));
    c.chat.options.app.getJam = async () => { throw new CapyError("upstream_error", "thread missing", { status: 404 }); };
    await assert.rejects(c.turn([...input, { role: "assistant", content: "ok" }, user("next")]), conflict);
    assert.ok(!c.trace.some(([kind]) => kind === "create"));
    assert.equal(f.read(), before);
    assert.equal((await c.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
    assert.deepEqual(f.callbacks, []);
  });

  test(Store.name + " 已配对仍拒绝旧批合组、拆组和只留下部分并行调用，原证明还能核对", async t => {
    for (const count of [1, 2]) {
      const f = await fixture(t, { Store, count, normalCreate: true });
      const b = f.host(), before = f.read();
      const card = toolCalls => ({ role: "assistant", content: "", toolCalls });
      const extra = { id: "extra", name: "pwsh", arguments: "{}" };
      const done = { role: "assistant", content: "done elsewhere" };
      const invalid = [
        [card([...f.calls, extra]), ...f.results, { role: "tool", toolCallId: extra.id, content: "extra" }],
        [card(f.calls), ...f.results, f.results[0]],
        [card(f.calls), ...f.results, { role: "tool", toolCallId: "unknown", content: "orphan" }],
      ];
      if (count === 2) invalid.push([card([f.calls[0]]), f.results[0]], f.calls.flatMap((c, i) => [card([c]), f.results[i]]));
      for (const part of invalid) {
        await assert.rejects(b.turn([...f.prefix, ...part, done, question], { responseId: "bad" }), conflict);
        await assert.rejects(b.turn([user("rewritten"), ...part, done, question]), { status: 409, retryable: false });
      }
      assert.equal(f.read(), before);
      assert.equal(b.registry.getResponse("bad"), undefined);
      assert.ok(!b.trace.some(([kind]) => ["create", "send"].includes(kind)));
      assert.equal((await b.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
      assert.deepEqual(f.callbacks, []);
    }
  });

  test(Store.name + " 死桥必须有新增答复和问题，不能回落到原线程，附件只按保留的用户下标上传", async t => {
    const f = await fixture(t, { Store, count: 1, normalCreate: true });
    const b = f.host(), before = f.read();
    const done = { role: "assistant", content: "done elsewhere" };
    const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
    const image = user([{ type: "text", text: "[From the result of read (tool call old):]" },
      { type: "text", text: "[附件: old-file]", attachmentDigest: "old" }]);
    const messages = [...f.input, image, done, question, notice];
    for (const tail of [[question], [done, notice], [{ ...done, content: " " }, question]]) {
      await assert.rejects(b.turn([...f.prefix, ...tail]), e => [400, 409].includes(e.status));
    }
    for (const run of [{ clientWorkDir: "F:/different" }, { currentClientRoot: () => "F:/different" },
      { files: [{}] }, { fileEntries: [{ messageIndex: -1, file: {} }] }]) {
      await assert.rejects(b.turn(messages, run), conflict);
    }
    assert.ok(!b.trace.some(([kind]) => ["probe", "create", "send"].includes(kind)));
    let selected;
    await b.turn(messages, { responseId: "branch", async uploadFiles(start, end, indexes) {
      selected = [start, end, [...indexes]];
      return [];
    } });
    assert.deepEqual(selected, [0, undefined, [1, 6, 7]]);
    const created = b.trace.find(([kind]) => kind === "create")[1];
    assert.doesNotMatch(created, /old-file|private-output|private-command/u);
    assert.equal(f.read(), before);
    assert.equal(b.entry().heldTool, true);
    assert.equal(b.registry.getResponse("branch").sentCount, messages.length);
    assert.deepEqual(f.callbacks, []);
  });

  test(Store.name + " 新分支等待上传或取票时旧桥重新活动，停止创建并保留旧记录", async t => {
    for (const phase of ["upload", "jwt"]) {
      const f = await fixture(t, { Store, count: 1, normalCreate: true });
      const b = f.host(), before = f.read();
      const active = () => b.hub.register(f.state.jam, { clientRoot: root });
      if (phase === "jwt") b.chat.withFreshJwt = async (_session, _signal, fn) => { active(); return fn(); };
      const input = [...f.input, { role: "assistant", content: "done elsewhere" }, question];
      await assert.rejects(b.turn(input, { responseId: "blocked", async uploadFiles() {
        if (phase === "upload") active();
        return [];
      } }), e => [409, 503].includes(e.status));
      assert.equal(b.registry.getResponse("blocked"), undefined);
      assert.equal(b.entry().heldTool, true);
      assert.equal(f.read(), before);
      assert.ok(!b.trace.some(([kind]) => ["create", "send"].includes(kind)));
    }
  });

  test(Store.name + " 过滤后的分支重载遇到探测或发送缺失，不能按原始前缀重建，旧证明仍可确认一次", async t => {
    for (const stage of ["probe", "send"]) {
      const f = await fixture(t, { Store, count: 1, normalCreate: true });
      const history = [...f.input, { role: "assistant", content: "completed elsewhere" }, question];
      const b = f.host(), before = f.read();
      await b.turn(history, { responseId: "branch", needsProbe: stage === "probe" });
      const c = f.host();
      const branch = c.registry.getResponse("branch");
      assert.equal(branch.filteredToolHistory, true);
      assert.equal(c.entry().filteredToolHistory, undefined);
      assert.equal(branch.rotationHistoryComplete, false);
      assert.equal(c.registry.isCurrentResponse("original", c.entry(), conversation), true);
      assert.equal(branch.needsProbe, stage === "probe");
      c.chat.options.app[stage === "probe" ? "getJam" : "sendMessage"] = async () => {
        throw new CapyError("upstream_error", "thread missing", { status: 404 });
      };
      const next = [...history, { role: "assistant", content: "ok" }, user("next")];
      await assert.rejects(c.turn(next, { responseId: "lost" }), conflict);
      assert.equal(c.registry.getResponse("lost"), undefined);
      assert.equal(c.registry.getResponse("branch"), branch);
      assert.ok(!c.trace.some(([kind]) => kind === "create"));
      assert.equal(f.read(), before);
      assert.equal((await c.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
      await assert.rejects(c.turn(f.input), conflict);
      assert.deepEqual(f.callbacks, []);
    }
  });

  test(Store.name + " 遗留工具批次无法按摘要隔离时不给新分支", async t => {
    const f = await fixture(t, { Store, close: false, count: 1, normalCreate: true });
    const b = f.host();
    f.state.exited = true;
    const history = [
      ...f.prefix,
      { role: "assistant", content: "", toolCalls: [{ ...f.calls[0], id: "other-tool-call" }] },
      ...f.results,
      { role: "assistant", content: "other-model-done" },
      user("switch back question"),
    ];
    const before = f.read();
    await assert.rejects(b.turn(history, { responseId: "bad" }), conflict);
    assert.equal(f.read(), before);
    assert.equal(b.registry.getResponse("bad"), undefined);
    assert.ok(!b.trace.some(([kind]) => ["create", "send"].includes(kind)));
    assert.deepEqual(f.callbacks, []);
  });

  test(Store.name + " 遗留工具批次侧仍有本地活动时保留拒绝", async t => {
    const f = await fixture(t, { Store, close: false, count: 1, normalCreate: true });
    const b = f.host();
    f.state.exited = true;
    b.hub.register(f.state.jam, { clientRoot: root });
    const history = [
      ...f.prefix,
      { role: "assistant", content: "", toolCalls: f.calls },
      ...f.results,
      { role: "assistant", content: "other-model-done" },
      user("switch back question"),
    ];
    await assert.rejects(b.turn(history, { responseId: "active" }), conflict);
    assert.equal(b.registry.getResponse("active"), undefined);
    assert.ok(!b.trace.some(([kind]) => ["create", "send"].includes(kind)));
  });

  test(Store.name + " 普通完整历史不覆盖仍在线的旧宿主，也不能借引用标记另起分支", async t => {
    const f = await fixture(t, { Store, close: false, count: 1, normalCreate: true });
    const b = f.host(), before = f.read();
    const messages = [...f.input, { role: "assistant", content: "done elsewhere" }, question];
    await assert.rejects(b.turn([...f.prefix, question]), conflict);
    await assert.rejects(b.turn(messages), conflict);
    f.state.exited = true;
    await assert.rejects(b.turn(messages, { hasPreviousResponseId: true }), conflict);
    assert.equal(f.read(), before);
    assert.equal(b.entry().heldTool, true);
    assert.ok(!b.trace.some(([kind]) => ["probe", "send", "create"].includes(kind)));
    assert.deepEqual(f.callbacks, []);
  });
}

test("宿主输入只监听结束和关闭，多实例共享、销毁和重复事件均不泄漏", () => {
  const watch = watchHostInput;
  const stdin = new EventEmitter();
  const registries = Array.from({ length: 20 }, () => new ConversationRegistry());
  const stop = registries.map(reg => watch(stdin, reg));
  for (const name of ["end", "close"]) assert.equal(stdin.listenerCount(name), 1);
  assert.equal(stdin.listenerCount("data"), 0);
  for (const remove of stop.slice(0, 10)) { remove(); remove(); }
  stdin.emit("close");
  stdin.emit("end");
  assert.equal(registries.filter(reg => reg.retiring).length, 10);
  assert.deepEqual(stdin.eventNames(), []);
  const last = watch(stdin, registries[0]);
  for (const remove of stop) remove();
  assert.equal(stdin.listenerCount("close"), 1);
  last();
  assert.deepEqual(stdin.eventNames(), []);
  for (const input of [undefined, null, {}, Object.assign(stdin, { isTTY: true })])
    watch(input, registries[0])();
  assert.equal(registries[0].retiring, false);
  watch(Object.assign(stdin, { isTTY: false, readableEnded: true }), registries[0])();
  assert.equal(registries[0].retiring, true);
  assert.deepEqual(stdin.eventNames(), []);
});

test("退出通知不能提前注销手中仍在使用或有额外等待者的批次", async t => {
  const f = await fixture(t, { close: false });
  const { registry, entry, hub } = f.first;
  const lease = await registry.acquire(entry().key);
  try {
    registry.retireHost();
    assert.equal(entry().hostClosed, undefined);
  } finally { lease.release(); }
  const waiter = hub.invocations.wait(hub.findByCallId(f.calls[0].id), assert.fail);
  registry.retireHost();
  assert.equal(entry().hostClosed, undefined);
  waiter.detach();
  registry.retireHost();
  assert.equal(entry().hostClosed, true);
  assert.equal((await f.host().turn(f.input))[0].text, RESTART_RETURN_NOTICE);
  assert.deepEqual(f.callbacks, []);
});

test("stdin 关闭时已接收的回填尚未取锁，旧宿主仍能完成原桥结算", async t => {
  const f = await fixture(t, { close: false });
  const a = f.first;
  const original = a.hub.findByCallId(f.calls[0].id);
  const finish = a.registry.beginRequest();
  try {
    a.registry.retireHost();
    a.registry.beginRequest()();
    assert.equal(a.entry().hostClosed, undefined);
    assert.equal(a.hub.findByCallId(f.calls[0].id), original);
    f.state.returning = true;
    await a.turn(f.input);
  } finally {
    finish();
  }
  assert.equal(f.callbacks.length, 2);
  assert.equal(a.entry().heldTool, false);
  assert.equal(a.entry().hostClosed, undefined);
});

test("等待期间只允许原行补写 hostClosed，不能替换持有进程或交付记录", async t => {
  const f = await fixture(t, { early: "empty", close: false });
  const before = f.read();
  t.mock.method(f.reader.registry, "waitForOwner", async () => {
    f.first.entry().ownerPid = 303;
    f.first.registry.markHeldToolsDisposed();
  });
  await assert.rejects(f.reader.turn(f.input), conflict);
  assert.equal(f.reader.entry(), undefined);
  assert.equal(f.read(), before);
});

test("已加载 held 快照有未提交修改时不能消费交付证明", async t => {
  const f = await fixture(t);
  const b = f.host();
  const before = f.read();
  b.entry().lastUsed++;
  await assert.rejects(b.turn(f.input), conflict);
  assert.equal(f.read(), before);
  assert.deepEqual(b.trace, []);
});

test("冷刷新只记录结果和调用数量，缺失交付证明时不刷新", async t => {
  const f = await fixture(t, { early: "empty" });
  const before = f.read();
  const events = [];
  f.reader.chat.options.logger = { event(name, fields) { if (name === "host_restart_snapshot") events.push(fields); } };
  f.write(JSON.stringify({ version: 1, records: [] }));
  await assert.rejects(f.reader.turn(f.input), conflict);
  assert.equal(f.reader.entry(), undefined);
  assert.deepEqual(events, []);
  f.write(before);
  assert.equal((await f.reader.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
  assert.deepEqual(events, [{ result: "refreshed", count: 2 }]);
});

test("尚未退出时取消快速回填，不持有租约也不占用证明", async t => {
  const f = await fixture(t, { early: "empty", close: false });
  const controller = new AbortController();
  const before = f.read();
  const wait = f.reader.registry.waitForOwner.bind(f.reader.registry);
  t.mock.method(f.reader.registry, "waitForOwner", (ms, signal) => {
    const pending = wait(ms, signal);
    controller.abort();
    return pending;
  });
  await assert.rejects(f.reader.turn(f.input, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(f.reader.registry.entries.size, 0);
  assert.equal(f.read(), before);
  assert.deepEqual(f.reader.trace, []);
});

for (const mode of ["dirty", "context", "reserved", "version", "damaged", "wrong-echo", "during-wait", "no-store"]) {
  test("冷回填不能跨越本地修改、活动或不可信快照 " + mode, async t => {
    const f = await fixture(t, { early: mode === "dirty" ? "prior" : "empty", close: false });
    const b = f.reader;
    const before = f.read();
    const base = structuredClone(b.registry.savedAccounts);
    if (mode === "dirty") f.prior.lastUsed++;
    if (mode === "context") b.hub.register(f.state.jam, { clientRoot: root });
    if (mode === "reserved") b.hub.invocations.begin(f.state.jam, { ...invocation(3), persist: false });
    if (mode === "version" || mode === "damaged") {
      const file = b.store.fileOf(accountKey(session));
      if (mode === "damaged") writeFileSync(file, "{");
      else writeFileSync(file, JSON.stringify({ ...b.store.readAccount(accountKey(session)), version: 2 }));
    }
    if (mode === "wrong-echo") f.input[2].toolCalls[0].arguments = "{}";
    if (mode === "no-store") b.registry.store = null;
    if (mode === "during-wait") {
      t.mock.method(b.registry, "waitForOwner", async () => {
        b.hub.register(f.state.jam, { clientRoot: root });
        f.state.exited = true;
      });
    } else f.state.exited = true;
    const pending = f.read();
    await assert.rejects(b.turn(f.input), { status: 409, retryable: false });
    assert.equal(b.entry(), undefined);
    assert.deepEqual(b.registry.savedAccounts, base);
    if (f.prior) assert.equal(b.registry.getResponse("prior"), f.prior);
    assert.equal(f.read(), pending);
    if (mode !== "reserved") assert.equal(pending, before);
    assert.deepEqual(b.trace, []);
    assert.deepEqual(f.callbacks, []);
  });
}

test("普通新问题不等待异进程退出，沿用本机快照冲突", async t => {
  const f = await fixture(t, { early: "empty", close: false });
  t.mock.method(f.reader.registry, "waitForOwner", assert.fail);
  const before = f.read();
  await assert.rejects(f.reader.turn([question]), { status: 400, message: /本机快照/u });
  assert.equal(f.reader.entry(), undefined);
  assert.equal(f.read(), before);
});

for (const identity of [{ clientFingerprint: "offline" }, { conversationId: "delta" }]) {
  test("派生或 conversation 冷回填仍须整批回声 " + Object.keys(identity)[0], async t => {
    const f = await fixture(t, { early: "empty", identity, deltaInput: Boolean(identity.conversationId) });
    await assert.rejects(f.reader.turn(f.results), conflict);
    assert.equal(f.reader.entry(), undefined);
    assert.equal((await f.reader.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
    assert.deepEqual(f.reader.trace, []);
  });
}

test("完整历史要求原始目标、调用名称和参数、逐个唯一结果，拒收不消费证明", async t => {
  const f = await fixture(t);
  const b = f.host();
  const before = f.read();
  for (const mutate of [
    input => { input[1].content = "different"; },
    input => { input[2].content = "different"; },
    input => { input[2].toolCalls[0].arguments = "{}"; },
    input => { input[2].toolCalls[0].name = "other"; },
    input => { input[2].toolCalls[0].id = input[3].toolCallId = "other"; },
    input => { input[2].toolCalls.reverse(); },
    input => { input[3].toolCallId = input[4].toolCallId; },
    input => { input[3].content = null; },
    input => { input.pop(); },
    input => { input.splice(2, 1); },
    input => { input.splice(0, 2); },
    input => { input.splice(3, 0, { role: "assistant", content: "" }); },
  ]) {
    const input = structuredClone(f.input);
    mutate(input);
    await assert.rejects(b.turn(input), conflict);
    await assert.rejects(b.turn([...input, question]), conflict);
  }
  assert.deepEqual(b.trace, []);
  assert.equal(f.read(), before);
  assert.equal(b.entry().toolRecovery.state, "offered");
  assert.equal((await b.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
});

test("宿主重启拒绝错 jam、作用域、桥代次、执行者、节点或工作目录，连同核对点一起改也不能绕过", async t => {
  const f = await fixture(t);
  const before = f.read();
  for (const mutate of [
    e => { e.jamId += "-other"; },
    e => { e.generation++; e.toolRecovery.generation++; },
    e => { e.revision++; e.toolRecovery.ownerRevision++; },
    e => { e.toolRecovery.scope = "incremental"; },
    e => { e.toolRecovery.bridgeEpoch = "a".repeat(32); },
    e => { e.toolRecovery.batchId = "b".repeat(32); },
    e => { e.toolRecovery.ownerResponseHash = "c".repeat(32); },
    e => { e.nodeId = "d".repeat(32); },
    e => { e.ownerHash = e.toolRecovery.ownerHash = "e".repeat(32); },
    e => { e.toolRecovery.state = "partial"; },
    e => { e.toolRecovery.state = "settling"; },
    e => { e.toolRecovery.state = "cancelled"; },
  ]) {
    const b = f.host();
    mutate(b.entry());
    await assert.rejects(b.turn(f.input), conflict);
    assert.deepEqual(b.trace, []);
  }
  const b = f.host();
  for (const run of [
    { clientWorkDir: "F:/other" },
    { currentClientRoot: () => "F:/other" },
    { conversation: { ...conversation, sessionId: "other" } },
    { conversation: { ...conversation, subagentId: "other" } },
    { responseId: "original" },
  ]) await assert.rejects(b.turn(f.input, run), conflict);
  f.state.deviceId = "different";
  await assert.rejects(b.turn(f.input), conflict);
  await assert.rejects(b.turn(f.ask), conflict);
  assert.equal(f.read(), before);
  assert.deepEqual(b.trace, []);
});

test("存活原宿主绝不抢单，旧桥未交付的并行项仍由原订阅交付", async t => {
  const f = await fixture(t, { close: false });
  const a = f.first, b = f.host();
  const late = a.hub.hold(f.state.jam, { ...invocation(2), respond: value => f.callbacks.push(value) });
  assert.ok(late.callId);
  const queued = a.hub.findByCallId(late.callId);
  assert.equal(queued.clientState, "queued");
  assert.equal(f.rows().at(-1).delivery, undefined);
  const fake = [...f.prefix, { role: "assistant", content: "", toolCalls: [queued.call] },
    { role: "tool", toolCallId: late.callId, content: "forged" }];
  a.registry.markHeldToolsDisposed();
  assert.equal(a.entry().hostClosed, undefined);
  await assert.rejects(b.turn(f.input), conflict);
  await assert.rejects(b.turn(fake), conflict);
  assert.equal(a.hub.pendingFor(f.state.jam).length, 3);
  assert.deepEqual(f.callbacks, []);
  const next = (await a.turn(f.input)).find(event => event.type === "tool");
  assert.deepEqual(next.calls.map(call => call.id), [late.callId]);
  assert.equal(f.callbacks.length, 2);
  assert.equal(f.rows().find(row => row.state === "pending").delivery.offered, true);
});

test("原宿主已退出但未 dispose，原批次可凭完整回声确认，缺少回声的 previous_response_id 仍拒收", async t => {
  const f = await fixture(t, { close: false, deltaInput: true, identity: { conversationId: "delta" } });
  f.state.exited = true;
  const b = f.host();
  const run = { reuseEntry: b.entry(), responseId: "return" };
  const extra = { previousResponseId: "original" };
  await assert.rejects(b.turn(f.results, run, extra), conflict);
  assert.equal((await b.turn(f.input, run, extra))[0].text, RESTART_RETURN_NOTICE);
  await assert.rejects(b.turn(f.input, run, extra), conflict);
  assert.deepEqual(b.trace, []);
  assert.deepEqual(f.callbacks, []);
});

test("旧桥仍有追加等待者或活跃订阅时不发布可接管标记，解绑后再注销原句柄", async t => {
  const f = await fixture(t, { close: false });
  const { hub, registry, entry } = f.first;
  const original = hub.findByCallId(f.calls[0].id);
  const waiter = hub.invocations.wait(original, assert.fail);
  registry.markHeldToolsDisposed();
  assert.equal(entry().hostClosed, undefined);
  assert.equal(hub.findByCallId(f.calls[0].id), original);
  await assert.rejects(f.host().turn(f.input), conflict);
  waiter.detach();
  hub.sessions.set(f.state.jam, { closed: false, close: assert.fail });
  registry.markHeldToolsDisposed();
  assert.equal(entry().hostClosed, undefined);
  await assert.rejects(f.host().turn(f.ask), conflict);
  hub.sessions.delete(f.state.jam);
  registry.markHeldToolsDisposed();
  assert.equal(entry().hostClosed, true);
  assert.equal(hub.invocations.hasLiveWaiter(original), false);
  assert.equal(hub.invocations.complete(original, {}), false);
  assert.equal((await f.host().turn(f.input))[0].text, RESTART_RETURN_NOTICE);
});

test("冷启动只读设备编号校验真实隧道作用域，不连接设备，未知或错号不能认领", async t => {
  const f = await fixture(t, { clientWorkDir: "" });
  const b = f.host();
  const device = b.chat.options.device;
  device.ensure = assert.fail;
  device.peek = () => ({ id: "", connected: false });
  for (const id of ["", "different"]) {
    device.storedId = async () => id;
    await assert.rejects(b.turn(f.input), conflict);
    await assert.rejects(b.turn(f.ask), conflict);
  }
  assert.deepEqual(b.trace, []);
  device.storedId = async () => deviceId;
  assert.equal((await b.turn(f.ask)).at(-1).type, "done");
  assert.deepEqual(b.trace.map(([name]) => name), ["probe", "create", "subscribe"]);
});

test("派生会话在同一目录按完整历史恢复，不凭短前缀或其他目录猜测", async t => {
  const f = await fixture(t, { identity: { clientFingerprint: "offline-client" } });
  const b = f.host();
  await assert.rejects(b.turn(f.input, { clientWorkDir: "F:/other" }), conflict);
  await assert.rejects(b.turn(f.results), conflict);
  assert.equal((await b.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
  assert.deepEqual(b.trace, []);
});

test("到期或被新代次替换的交付不可恢复，重复 POST 仍按原签名防重", async t => {
  const f = await fixture(t);
  const b = f.host();
  const before = f.read();
  f.state.time += 60000;
  await assert.rejects(b.turn(f.input), conflict);
  await assert.rejects(b.turn(f.ask), conflict);
  assert.equal(f.read(), before);
  const fresh = f.host().hub.invocations.begin(f.state.jam, invocation(0)).entry;
  assert.ok(fresh);
  await assert.rejects(b.turn(f.input), conflict);
  assert.equal(f.rows()[0].nonce, fresh.ledgerKey.nonce);
  assert.equal(f.rows()[0].delivery, undefined);
  assert.deepEqual(b.trace, []);
});

test("损坏、未知版本、错投递签名与无 manifest 旧表都不能确认或走追问旁路", async t => {
  const f = await fixture(t);
  const before = f.read();
  const b = f.host();
  const invalid = ["{", '{"version":2,"records":[]}', '{"version":1,"records":[]}'];
  for (const change of [
    r => { r.delivery.offered = false; },
    r => { r.delivery.deliveryId++; },
    r => { r.delivery.version++; },
    r => { r.delivery.rootHash = "c".repeat(64); },
    r => { r.scopeHash = "e".repeat(64); },
    r => { r.signature = "b".repeat(64); },
    r => { r.nonce = "f".repeat(24); },
    r => { r.state = "completed"; },
    r => { delete r.delivery; },
  ]) {
    const doc = JSON.parse(before);
    change(doc.records[0]);
    invalid.push(JSON.stringify(doc));
  }
  for (const raw of invalid) {
    f.write(raw);
    await assert.rejects(b.turn(f.input), conflict);
    await assert.rejects(b.turn(f.ask), conflict);
    assert.equal(f.read(), raw);
  }
  const legacy = JSON.parse(before);
  for (const row of legacy.records) {
    delete row.delivery;
    delete row.nonce;
    delete row.jamHash;
    delete row.scopeHash;
  }
  f.write(JSON.stringify(legacy));
  assert.equal(b.hub.invocations.begin(f.state.jam, invocation(0)).cached, true);
  await assert.rejects(b.turn(f.input), conflict);
  assert.deepEqual(b.trace, []);
  f.write(before);
  assert.equal((await b.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
});

for (const mode of ["context", "session", "waiter", "reservation", "other-process"]) {
  test("重启后已有活动时保留现场并返回 409 " + mode, async t => {
    const f = await fixture(t);
    const b = f.host();
    const jam = f.state.jam;
    const owner = mode === "other-process" ? f.host().hub : b.hub;
    if (mode === "context") owner.register(jam, { clientRoot: root });
    if (mode === "session") owner.sessions.set(jam, { closed: false, close: assert.fail });
    if (mode === "waiter" || mode === "reservation" || mode === "other-process") {
      const pending = owner.invocations.begin(jam, { ...invocation(3), respond: mode === "waiter" ? assert.fail : undefined }).entry;
      assert.ok(pending);
      if (mode === "waiter") owner.invocations.wait(pending, assert.fail);
    }
    const before = f.read();
    await assert.rejects(b.turn(f.input), conflict);
    await assert.rejects(b.turn(f.ask), conflict);
    assert.equal(f.read(), before);
    assert.deepEqual(b.trace, []);
    assert.equal(b.entry().toolRecovery.state, "offered");
    if (mode !== "other-process") {
      const lease = await b.registry.acquire(b.entry().key);
      try { assert.equal(recoverStaleHeldTool(b.chat.options, b.entry().key, b.entry()), false); }
      finally { lease.release(); }
    }
    if (mode === "session") owner.sessions.delete(jam);
  });
}

test("预检后新增预留，最终锁内重新检查，任何一项失败都不消费", async t => {
  const f = await fixture(t);
  const b = f.host(), other = f.host();
  const stream = b.stream(f.input, {}, {}, true);
  assert.equal((await stream.next()).done, false);
  const pending = other.hub.invocations.begin(f.state.jam, invocation(3)).entry;
  const before = f.read();
  await assert.rejects(stream.next(), conflict);
  assert.equal(f.read(), before);
  assert.equal(b.entry().busy, false);
  other.hub.invocations.release(pending);
  assert.equal((await b.turn(f.input))[0].text, RESTART_RETURN_NOTICE);
  assert.deepEqual(b.trace, []);
});

test("流前暂停期间修改原始回声、设备或客户端目录不能沿用旧核对结果", async t => {
  const f = await fixture(t);
  const b = f.host();
  const before = f.read();
  for (const change of ["history", "device", "root"]) {
    const messages = structuredClone(f.input);
    let current = root;
    f.state.deviceId = deviceId;
    const stream = b.stream(messages, { currentClientRoot: () => current }, {}, true);
    await stream.next();
    if (change === "history") messages[2].toolCalls[0].arguments = "{}";
    if (change === "device") f.state.deviceId = "other";
    if (change === "root") current += "/other";
    await assert.rejects(stream.next(), conflict);
    assert.equal(f.read(), before);
    assert.equal(b.entry().busy, false);
  }
});

test("追问探测期间出现新的宿主上下文，停止隔离创建和旧批次结算", async t => {
  const f = await fixture(t);
  const b = f.host();
  const before = f.read();
  f.state.probe = () => b.hub.register(f.state.jam, { clientRoot: root });
  await assert.rejects(b.turn(f.ask), conflict);
  assert.equal(f.read(), before);
  assert.equal(b.entry().recoveryAttempt, undefined);
  assert.ok(b.hub.contextOf(f.state.jam));
  assert.ok(!b.trace.some(([kind]) => ["create", "send", "subscribe", "interrupt"].includes(kind)));
});

test("账本写入失败不确认，恢复后可重新核对；会话提交失败时不能二次消费", async t => {
  const f = await fixture(t);
  const b = f.host();
  const before = f.read();
  const flush = t.mock.method(b.hub.invocations.ledger, "flush", () => false);
  await assert.rejects(b.turn(f.input), conflict);
  assert.equal(f.read(), before);
  assert.equal(b.entry().heldTool, true);
  flush.mock.restore();
  t.mock.method(b.store, "commit", () => false);
  await assert.rejects(b.turn(f.input), conflict);
  assert.ok(f.rows().every(row => row.state === "completed"));
  assert.equal(b.entry().heldTool, true);
  await assert.rejects(f.host().turn(f.input), conflict);
  await assert.rejects(f.host().turn(f.ask), conflict);
  assert.deepEqual(b.trace, []);
});

test("写入交付证明失败时不发卡片，也不留可恢复的交付单", async t => {
  let ledger;
  await assert.rejects(fixture(t, { beforeOffer(hub) {
    ledger = hub.invocations.ledger;
    t.mock.method(ledger, "flush", () => false, { times: 1 });
  } }), conflict);
  assert.ok(ledger.refresh());
  assert.ok([...ledger.records.values()].every(row => !row.delivery));
});
