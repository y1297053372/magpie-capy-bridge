import test from "node:test";
import assert from "node:assert/strict";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { accountKey } from "../src/capy/domain/account.mjs";
import { missingRecoveryThread, prepareTurnReuse } from "../src/capy/application/turn-reuse.mjs";
import { ConversationRegistry, hashDigests, messageDigestsOf, replyDigest, sentHistoryOf } from "../src/capy/application/conversation.mjs";
import { rememberOffer, settledHistory } from "../src/capy/application/tool-recovery.mjs";
import { threadUnavailable } from "../src/capy/application/thread-state.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";
import { PROMPT_CHAR_LIMIT } from "../src/capy/domain/chat.mjs";

const user = content => ({ role: "user", content });
const answer = content => ({ role: "assistant", content });
const question = user("开头"), echo = answer("答复"), next = user("追问");
const context = { role: "developer", content: "更新" };
const card = { ...answer(""), toolCalls: [{ id: "a", name: "demo", arguments: "{}" }] };
const result = { role: "tool", toolCallId: "a", content: "工具输出" };
const root = "F:/project/demo";

test("工具超时中断使用有界信号，底层请求不响应时仍清除 timeoutInterrupts", async () => {
  const signals = [];
  let onTimeout;
  const abortObserved = new Promise(resolve => {
    signals.resolve = resolve;
  });
  const options = {
    timeoutInterruptMs: 10,
    clock: { now: () => 0 },
    app: {
      async sessionJwt(_session, signal) {
        signals.push(signal);
        return ["j", "w", "t"].join("");
      },
      interruptJam(_jwt, _org, _jam, signal) {
        signals.push(signal);
        signal.addEventListener("abort", signals.resolve, { once: true });
        return new Promise(() => {});
      },
    },
    toolBridge: {
      register(_jamId, context) {
        onTimeout = context.onTimeout;
        return context;
      },
    },
  };
  const chat = new ChatUseCase(options);
  chat.registerBridgeContext("jam", {
    orgId: "org", clientId: "client", clerk: { sessionId: "session", clientJwt: "client-jwt" },
  }, { tools: [] }, [], "");
  const keepAlive = new Promise(resolve => setTimeout(resolve, 50));
  onTimeout();
  await abortObserved;
  await keepAlive;
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
  assert.equal(signals[0].aborted, true);
  assert.equal(chat.timeoutInterrupts.size, 0);
});

function fixture(messages = [question, echo, next], sent = [question]) {
  const events = [], steps = [], deliveries = [];
  const controller = new AbortController();
  const digests = messageDigestsOf(sent);
  const entry = {
    key: "key", jamId: "jam", generation: 4, accountKey: "account", orgId: "org", modelId: "model",
    useHeadless: true, targetKey: "", sentCount: sent.length, msgDigests: digests, prefixHash: hashDigests(digests),
    sentHistory: sentHistoryOf(sent, digests, root), rotationHistoryComplete: true,
    replyHash: replyDigest(echo), lastUsed: 1000,
  };
  const f = { entry, steps, events, deliveries, controller, now: 1000, state: "idle" };
  const lease = { entry, busy: false, isCurrent: () => !f.stale };
  const hub = {
    hasPending: () => Boolean(f.pending), pendingFor: () => f.pending ?? [],
    invocations: { hasPendingForJam: () => f.reserved },
    delivery: (...args) => deliveries.push(args),
  };
  const registry = {
    keyForDeclared: scope => ({ key: scope }),
    keyForDerived: derived => derived.snapshot.scope,
    matchesDisk: () => !f.diskConflict,
    dropIfCurrent(key, candidate) {
      assert.equal(candidate, entry);
      steps.push("drop");
      candidate.dropped = true;
      return true;
    },
    canFork: () => true, canRecover: () => true, responses: new Map(),
  };
  const options = {
    conversations: registry, realtime: {}, toolBridge: hub,
    clock: { now: () => f.now }, ids: { uuid: () => "turn" },
    logger: { event: (...args) => events.push(args) },
    device: {
      ensure: async () => { steps.push("ensure"); return { id: "device" }; },
      peek: () => f.deviceInfo,
    },
  };
  const run = { signal: controller.signal, conversationKey: "key", responseId: "response" };
  const input = {
    session: { orgId: "org", clientId: "client" }, options, run, account: "account", modelId: "model",
    request: { messages }, requestNo: 7, bridgeClientRoot: root, realtimeAvailable: true,
    timeoutInterrupts: new Set(), offersByEntry: new WeakMap(),
    resolveTarget: async () => { steps.push("target"); return f.target; },
    acquire: async key => {
      steps.push("acquire");
      f.key = key;
      return entry.dropped ? { entry: { key, jamId: "", generation: 0 }, isCurrent: () => true } : lease;
    },
    release: () => steps.push("release"),
    readThreadDetail: async () => { steps.push("prefetch"); return { detail: { status: "idle" } }; },
    threadState: async (_jwt, org, id, signal, client, params) => {
      steps.push("probe");
      assert.deepEqual([org, id, client], ["org", "jam", "client"]);
      assert.equal(params.lease, f.key ? lease : null);
      f.probe = params;
      f.signal = signal;
      if (!params.prefetched) params.probe.reads++;
      await f.duringProbe?.();
      return f.state;
    },
  };
  return Object.assign(f, { input, run, hub, registry, options, lease, prepare: () => prepareTurnReuse(input) });
}

test("missingRecoveryThread 提示先核实且不可重试，每次创建独立错误", () => {
  const error = missingRecoveryThread();
  assert.ok(error instanceof CapyError);
  assert.notEqual(error, missingRecoveryThread());
  assert.equal(error.kind, "invalid_request");
  assert.equal(error.retryable, false);
  assert.match(error.message, /找不到原会话.*新会话.*工具可能已执行/);
});

test("无映射时保留占位锁，匹配前缀和答复后才允许按完整历史轮换", async () => {
  const fresh = fixture([question]);
  fresh.lease.entry = { generation: 0 };
  const created = await fresh.prepare();
  assert.equal(created.entry, null);
  assert.equal(created.acquired, fresh.lease);
  assert.equal(created.startGeneration, 0);
  assert.equal(created.historyComplete, true);
  for (const mode of ["full", "attachment", "wrong-reply", "shift"]) {
    const f = fixture();
    if (mode === "attachment") f.run.fileEntries = [{ messageIndex: 2, file: {} }];
    if (mode === "wrong-reply") f.entry.replyHash = replyDigest(answer("其他"));
    if (mode === "shift") f.input.request.messages.unshift(context);
    const prepared = await f.prepare();
    assert.equal(prepared.entry, f.entry);
    assert.equal(prepared.reused, true);
    assert.equal(prepared.startGeneration, 4);
    assert.equal(prepared.historyKind, mode === "shift" ? "system_shift" : "matched");
    assert.deepEqual(prepared.deltaMessages, [echo, next]);
    assert.equal(prepared.historyComplete, mode === "full");
    assert.equal(prepared.inputDigests(), prepared.inputDigests());
    assert.deepEqual(f.steps, ["target", "ensure", "acquire"]);
  }
});

test("声明会话选支有歧义或等锁期间改变，保留原映射并拒绝投递", async () => {
  for (const changed of [false, true]) {
    const f = fixture();
    let selections = 0;
    f.registry.keyForDeclared = scope => {
      assert.equal(scope, "key");
      if (!changed) return { reason: "branch_ambiguous" };
      return { key: ++selections === 1 ? scope : "other" };
    };
    await assert.rejects(f.prepare(), { status: 400, message: changed ? /等待期间会话分支已变化/ : /存在多个会话分支/ });
    assert.deepEqual(f.events, changed ? [] : [["history_resume_blocked", { reason: "branch_ambiguous", messages: 3 }]]);
    assert.equal(f.steps.includes("acquire"), changed);
    assert.equal(f.entry.dropped, undefined);
  }
});

for (const via of ["previous_response_id", "conversation"]) {
  test(via + " 禁用复用、缺少注册表、实时不可用分别保留原错误", async () => {
    for (const [mode, status, message] of [
      ["disabled", 400, /复用已关闭/], ["absent", 400, /复用当前不可用/], ["offline", 503, /需要实时通道/],
    ]) {
      const f = fixture();
      if (via === "previous_response_id") f.run.reuseEntry = f.entry;
      else Object.assign(f.run, { deltaInput: true, conversation: { conversationId: "id" } });
      if (mode === "disabled") f.options.reuseEnabled = false;
      if (mode === "absent") delete f.options.conversations;
      if (mode === "offline") f.input.realtimeAvailable = false;
      await assert.rejects(f.prepare(), { status, message });
      assert.deepEqual(f.steps, []);
    }
  });

  test(via + " 未取得锁时不清理 held 工具，探测缺失时不重放增量", async () => {
    for (const busy of [true, false]) {
      const f = fixture([next]);
      Object.assign(f.run, { deltaInput: true, conversation: { conversationId: "id" } });
      if (via === "previous_response_id") f.run.reuseEntry = f.entry;
      Object.assign(f.entry, { heldTool: true, needsProbe: true });
      f.lease.busy = busy;
      f.state = "missing";
      await assert.rejects(f.prepare(), { status: busy ? 503 : 400, message: busy ? /本地会话已有请求/ : new RegExp(via) });
      assert.equal(f.steps.includes("drop"), !busy);
      assert.equal(f.steps.at(-1), "release");
      if (busy) {
        assert.deepEqual(f.events, [["reuse_busy", { jamId: "jam", heldTool: true }]]);
        assert.ok(!f.steps.includes("probe"));
      }
    }
  });
}

test("引用不接受其他账号、组织、空线程或已丢弃条目，等锁期间更换对象或代次也拒绝", async () => {
  for (const change of [{ accountKey: "other" }, { orgId: "other" }, { jamId: "" }, { dropped: true }]) {
    const f = fixture();
    f.run.reuseEntry = Object.assign(f.entry, change);
    await assert.rejects(f.prepare(), /previous_response_id 对应的线程当前不可复用/);
    assert.deepEqual(f.steps, []);
  }
  for (const change of ["generation", "jamId", "identity", "dropped"]) {
    const f = fixture();
    f.run.reuseEntry = f.entry;
    f.input.acquire = async () => {
      if (change === "identity") f.lease.entry = { ...f.entry };
      else f.entry[change] = change === "generation" ? 5 : "changed";
      return f.lease;
    };
    await assert.rejects(f.prepare(), /previous_response_id 对应的线程已失效/);
    assert.deepEqual(f.steps, ["release"]);
  }
});

test("引用接受纯增量及完整前缀，超出五分钟才并行预读，复用同一份摘要和读数", async () => {
  for (const stale of [false, true]) {
    const f = fixture(stale ? [question, next] : [next]);
    f.run.reuseEntry = f.entry;
    f.now += 300_000 + Number(stale);
    f.input.compaction = { digests: messageDigestsOf(f.input.request.messages) };
    f.duringProbe = () => { f.now += 9; f.probe.probe.recovered = true; };
    const prepared = await f.prepare();
    assert.equal(prepared.inputDigests(), f.input.compaction.digests);
    assert.deepEqual(prepared.deltaMessages, [next]);
    assert.equal(prepared.reused, true);
    assert.equal(prepared.incremental, true);
    assert.equal(prepared.historyComplete, false);
    assert.equal(prepared.recoveredWaiting, stale);
    assert.deepEqual(f.steps, stale ? ["acquire", "prefetch", "ensure", "probe"] : ["acquire", "ensure"]);
    assert.deepEqual(f.events, stale ? [["reuse_probe", {
      jamId: "jam", state: "idle", reads: 1, elapsedMs: 9, recovered: true, heldTool: false,
      needsProbe: false, pending: 0, messages: 2, sentCount: 1,
    }]] : []);
  }
});

test("无键引用缺失只标记自身，外部设备不预读或准备无头设备", async () => {
  const f = fixture([next]);
  f.run.reuseEntry = Object.assign(f.entry, { key: "", useHeadless: false, needsProbe: true, target: { deviceId: "other" } });
  f.state = "missing";
  await assert.rejects(f.prepare(), /当前不可复用/);
  assert.deepEqual(f.steps, ["probe", "release"]);
  assert.equal(f.entry.dropped, true);
});

test("只含上下文的显式引用不准备设备，新会话也不发送快照", async () => {
  for (const previous of [true, false]) {
    const f = fixture([context]);
    if (previous) f.run.reuseEntry = f.entry;
    else f.lease.entry = {};
    await assert.rejects(f.prepare(), /仅收到上下文快照/);
    assert.ok(!f.steps.includes("probe"));
    assert.equal(f.steps.includes("ensure"), !previous);
  }
});

for (const [status, state] of [[401, "denied"], [402, "denied"], [403, "denied"], [429, "rate_limited"], [503, "read_error"]]) {
  test("探测异常按状态码分类并原样抛出 " + status, async () => {
    const f = fixture();
    f.entry.needsProbe = true;
    const failure = Object.assign(new Error("合成错误"), { status });
    f.duringProbe = () => { f.now--; throw failure; };
    await assert.rejects(f.prepare(), e => e === failure);
    assert.deepEqual(f.events, [["reuse_probe", {
      jamId: "jam", state, reads: 1, elapsedMs: 0, recovered: false,
      heldTool: false, needsProbe: true, pending: 0, messages: 3, sentCount: 1,
    }]]);
  });
}

test("探测超时保留原因，外部取消优先于同时到期的探测", async t => {
  for (const external of [false, true]) {
    const f = fixture();
    f.entry.needsProbe = true;
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout", ms => {
      assert.equal(ms, 6000);
      return deadline.signal;
    });
    const failure = new Error("读失败");
    f.duringProbe = () => {
      deadline.abort();
      if (external) f.controller.abort("stop");
      assert.equal(f.signal.aborted, true);
      throw failure;
    };
    await assert.rejects(f.prepare(), external ? { name: "AbortError" }
      : { kind: "upstream_timeout", message: "读取会话状态超时，请稍后重试", cause: failure });
    timeout.mock.restore();
    assert.equal(f.events[0][1].state, external ? "aborted" : "timeout");
    assert.equal(f.entry.dropped, undefined);
  }
});

test("探测返回前丢锁、映射被替换或取消，不采纳旧结果", async () => {
  for (const mode of ["stale", "replaced", "aborted"]) {
    const f = fixture();
    f.entry.needsProbe = true;
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    f.duringProbe = () => { started.resolve(); return gate.promise; };
    const pending = f.prepare();
    await started.promise;
    if (mode === "stale") f.stale = true;
    if (mode === "replaced") f.lease.entry = { ...f.entry };
    if (mode === "aborted") f.controller.abort();
    gate.resolve();
    await assert.rejects(pending, mode === "aborted" ? { name: "AbortError" } : /会话引用已失效/);
    assert.equal(f.events[0][1].state, mode === "aborted" ? "aborted" : "read_error");
    assert.equal(f.entry.dropped, undefined);
  }
});

test("只在持锁且无待办或预留时自愈，仍在运行与新增工具都不拆桥", async () => {
  for (const mode of ["running", "pending", "reserved", "stale-held"]) {
    const f = fixture();
    Object.assign(f.entry, { needsProbe: true, heldTool: true, busy: true });
    f.hub.failAll = () => f.steps.push("fail");
    f.state = "busy";
    f.duringProbe = () => {
      if (mode === "running") f.probe.probe.running = true;
      if (mode === "pending") f.pending = [{ callId: "late" }];
      if (mode === "reserved") f.reserved = true;
    };
    if (mode === "stale-held") {
      const prepared = await f.prepare();
      assert.equal(prepared.reused, false);
      assert.equal(prepared.selfHealed, true);
      assert.equal(f.entry.dropped, true);
      assert.ok(f.steps.indexOf("drop") < f.steps.indexOf("fail"));
    } else {
      await assert.rejects(f.prepare(), { status: 503, message: threadUnavailable(mode === "running" ? "running" : "busy").message });
      assert.equal(f.events[0][1].state, mode === "running" ? "running" : "busy");
      assert.equal(f.events[0][1].pending, Number(mode === "pending"));
      assert.equal(f.entry.dropped, undefined);
      assert.ok(!f.steps.includes("fail"));
    }
  }
});

test("来源校验始终读取当前占位锁，磁盘冲突与已取消信号阻止后续操作", async () => {
  const f = fixture();
  const prepared = await f.prepare();
  const { assertCurrent, checkDisk, checkRecoverySource, deviceOffline } = prepared.checks;
  assertCurrent(f.entry);
  const replacement = { ...f.entry, generation: 5 };
  prepared.acquired = { entry: replacement, busy: false, isCurrent: () => true };
  assert.throws(() => assertCurrent(f.entry), /会话引用已失效/);
  assertCurrent(replacement);
  f.deviceInfo = { id: "other", connected: false };
  assert.equal(deviceOffline(), false);
  f.deviceInfo.id = "device";
  assert.equal(deviceOffline(), true);
  f.diskConflict = true;
  assert.throws(checkDisk, /本机快照不一致/);
  f.controller.abort();
  assert.throws(() => checkRecoverySource(replacement), { name: "AbortError" });
});

test("恢复和压缩切换在提交前复查待办、预留、中断、桥实例和响应编号", async () => {
  const f = fixture();
  const { checks } = await f.prepare();
  const { checkSwitchSource, checkRecoverySource, checkInterruptedSource } = checks;
  for (const check of [checkSwitchSource, checkRecoverySource, checkInterruptedSource]) {
    check(f.entry);
    f.reserved = true;
    assert.throws(() => check(f.entry), /待回填/);
    f.reserved = false;
    f.input.timeoutInterrupts.add("jam");
    assert.throws(() => check(f.entry), /待回填/);
    f.input.timeoutInterrupts.clear();
  }
  for (const method of ["contextOf", "sessionOf"]) {
    f.hub[method] = () => ({});
    assert.throws(() => checkRecoverySource(f.entry), /待回填/);
    delete f.hub[method];
  }
  f.hub.invocations.ledger = { file: "fixture" };
  f.hub.invocations.legacyRecoveryReady = () => false;
  assert.throws(() => checkInterruptedSource(f.entry), /待回填/);
  f.registry.responses.set("response", {});
  assert.throws(() => checkSwitchSource(f.entry), /响应引用已存在/);
  f.registry.keyForDeclared = () => ({ key: "other" });
  assert.throws(() => checkSwitchSource(f.entry), /待回填/);
});

test("压缩票据限定一次只读探测，重复认领或探测中新增预留均拒绝", async () => {
  for (const mode of ["ok", "attempted", "pending", "limit"]) {
    const f = fixture();
    const claim = { release: () => f.steps.push("release-claim") };
    const compaction = f.input.compaction = { sessionId: "demo" };
    f.options.compactionBridge = {
      claimSwitch(input) {
        assert.equal(input.entry, f.entry);
        assert.equal(input.sessionId, "demo");
        return mode === "attempted" ? null : claim;
      },
      wasAttempted: () => true,
    };
    if (mode === "attempted") {
      await assert.rejects(f.prepare(), { message: /已尝试发送此压缩回合/, hint: "" });
      assert.ok(!f.steps.includes("probe"));
    } else if (mode === "limit") {
      f.input.request.messages.push(user("x".repeat(PROMPT_CHAR_LIMIT)));
      const prepared = await f.prepare();
      assert.equal(compaction.claim, undefined);
      assert.equal(prepared.historyKind, "matched");
      assert.equal(f.steps.at(-1), "release-claim");
    } else {
      f.duringProbe = () => { f.reserved = mode === "pending"; };
      if (mode === "pending") await assert.rejects(f.prepare(), /待回填/);
      else {
        const prepared = await f.prepare();
        assert.equal(prepared.switchClaim, claim);
        assert.equal(prepared.historyKind, "compacted");
        assert.equal(prepared.historyComplete, false);
        assert.match(prepared.shortPrompt, /追问/);
      }
      assert.equal(f.probe.readOnly, true);
      assert.equal(f.probe.singleRead, true);
      assert.equal(compaction.claim, claim);
    }
  }
});

test("历史与恢复阻塞只记录分类和计数，保留已知原因、提示与未知角色脱敏", async () => {
  const f = fixture();
  const { historyBlocked, rejectRecovery } = (await f.prepare()).checks;
  for (const [reason, message] of [
    ["snapshot_only", /仅收到上下文快照/], ["memory_no_question", /仅收到上下文快照/],
    ["tail_limit", /最新用户回合/], ["memory_limit", /最新用户回合/], ["memory_tail", /最新用户回合/],
    ["memory_root", /原会话的工作目录/], ["memory_missing", /缺少原记忆快照/],
    ["memory_prefix", /核对记忆更新前/], ["memory_reply", /核对上次答复/],
    ["memory_unavailable", /未确认的操作/], ["already_attempted", /已尝试发送恢复问题/],
    ["claim_failed", /未能保存恢复记录/], ["root_mismatch", /上次交付工具/],
    ["branch_unavailable", /回退前的答复/],
  ]) {
    assert.throws(() => historyBlocked(f.entry, reason, { role: "unknown", index: 0 }), {
      status: 400, message, ...["already_attempted", "claim_failed", "root_mismatch"].includes(reason) ? { hint: "" } : {},
    });
    assert.deepEqual(f.events.at(-1), ["history_resume_blocked", {
      reason, messages: 3, sentCount: 1, rewindPoints: 0, checkpoint: false, mismatchIndex: 0, mismatchRole: "other",
    }]);
  }
  f.entry.toolRecovery = { interrupted: {} };
  assert.throws(() => historyBlocked(f.entry, "no_question"), /本地结算/);
  assert.throws(() => historyBlocked(f.entry, "history_mismatch"), /中断前的完整历史/);
  assert.throws(() => rejectRecovery(f.entry, "history_count", { priorCount: 2, prefixCount: 3 }), { status: 400 });
  assert.deepEqual(f.events.at(-1), ["bridge_recovery_blocked", {
    reason: "history_count", legacy: false, messages: 3, sentCount: 1, priorCount: 2, prefixCount: 3,
  }]);
});

test("弱会话通过已交付调用定位原桥，多来源、工作目录不符和等锁换桥都拒绝", async () => {
  for (const mode of ["mixed", "no-key", "replaced", "ok"]) {
    const messages = [question, card, result];
    if (mode === "mixed") messages.push({ ...result, toolCallId: "b" });
    const f = fixture(messages);
    delete f.run.conversationKey;
    f.entry.heldTool = true;
    const pending = { callId: "a", jamId: "jam" };
    const bridge = { pending: new Map([["a", pending]]), offeredCallIds: new Set(["a"]), clientRoot: root };
    f.hub.findByCallId = id => id === "a" ? pending : { jamId: "other" };
    f.hub.contextOf = () => bridge;
    f.input.bridgeClientRoot = "";
    f.registry.keyForDerived = (derived, hasPending, jamId) => {
      assert.equal(jamId, "jam");
      assert.equal(hasPending(jamId), false);
      f.entry.derived = { scope: derived.snapshot.scope, count: 1, hash: f.entry.prefixHash };
      if (mode === "replaced") f.entry.jamId = "changed";
      return mode === "no-key" ? undefined : "key";
    };
    if (mode === "ok") {
      const prepared = await f.prepare();
      assert.equal(prepared.returnBatch.results[0], result);
      assert.deepEqual(prepared.deliveredCallIds, new Set(["a"]));
      assert.deepEqual(f.steps, ["target", "acquire", "ensure"]);
      assert.deepEqual(f.deliveries, [["returned", { request: 7, count: 1 }]]);
      assert.equal(bridge.pending.get("a"), pending);
    } else {
      const reason = { mixed: /多个会话/, "no-key": /历史或工作目录不匹配/, replaced: /会话已变化/ };
      await assert.rejects(f.prepare(), reason[mode]);
      assert.ok(!f.steps.includes("ensure"));
      assert.deepEqual(f.deliveries, []);
    }
  }
});

test("实时不可用拒绝回填，缺少原桥不探测、不准备设备，交付日志只含计数", async () => {
  const f = fixture([result]);
  f.input.realtimeAvailable = false;
  await assert.rejects(f.prepare(), { kind: "upstream_unavailable", message: /实时通道暂时不可用/ });
  assert.deepEqual(f.steps, []);
  f.input.realtimeAvailable = true;
  f.run.reuseEntry = f.entry;
  f.entry.heldTool = true;
  await assert.rejects(f.prepare(), /工具可能已执行/);
  assert.deepEqual(f.steps, ["acquire"]);
  assert.deepEqual(f.deliveries, [
    ["returned", { request: 7, count: 1 }], ["unconfirmed", { request: 7, count: 1 }],
  ]);
});

test("超时恢复只取后续问题，复用前后都须核对原桥和中断状态", async () => {
  for (const mode of ["ok", "interrupt", "missing", "expired"]) {
    const f = fixture([question, card, result, context, next]);
    f.entry.heldTool = true;
    f.hub.contextOf = () => ({ clientRoot: root });
    rememberOffer(f.input.offersByEntry, f.hub, f.entry, card.toolCalls, "prior");
    delete f.hub.contextOf;
    f.hub.invocations.allTimedOut = () => true;
    if (mode === "interrupt") f.input.timeoutInterrupts.add("jam");
    if (mode === "missing") f.state = "missing";
    if (mode === "expired") f.duringProbe = () => f.input.offersByEntry.delete(f.entry);
    if (mode === "ok") {
      const prepared = await f.prepare();
      assert.deepEqual(prepared.deltaMessages, [next]);
      assert.deepEqual(prepared.timedOutRecovery.indexes, new Set([4]));
      assert.equal(prepared.timedOutRecovery.includesPrefix, true);
      assert.equal(prepared.returnBatch, undefined);
      f.input.timeoutInterrupts.add("jam");
      assert.throws(() => prepared.checks.recheckRecovery(f.entry), { status: 503 });
    } else {
      const reason = { interrupt: /会话正在处理中/, missing: /找不到原会话/, expired: /工具可能已执行/ };
      await assert.rejects(f.prepare(), reason[mode]);
    }
    assert.equal(f.probe?.readOnly, mode === "interrupt" ? undefined : true);
    assert.equal(f.entry.dropped, undefined);
  }
});

function toolCheckpoint(entry) {
  return {
    count: 1, batchHash: hashDigests(["a"]), sentCount: entry.sentCount,
    prefixHash: entry.prefixHash, rootHash: hashDigests([root]), timedOut: false,
  };
}

test("中断恢复只接受已结算历史之后的新问题，两种入口都不能重建或拆桥", async () => {
  const prior = [question, card, result];
  for (const previous of [true, false]) {
    for (const state of ["idle", "missing", "busy"]) {
      const f = fixture([...prior, answer(""), next]);
      if (previous) f.run.reuseEntry = f.entry;
      f.entry.toolRecovery = { ...toolCheckpoint(f.entry), interrupted: settledHistory(prior, messageDigestsOf(prior)) };
      f.state = state;
      if (state === "idle") {
        const prepared = await f.prepare();
        assert.equal(prepared.historyKind, "after_tool_error");
        assert.deepEqual(prepared.deltaMessages, [next]);
        assert.deepEqual(prepared.interruptedRecovery.indexes, new Set([4]));
        assert.equal(prepared.toolBridgeActive, true);
        assert.equal(f.run.recoveryTextOnly, true);
      } else {
        await assert.rejects(f.prepare(), { status: 503, message: threadUnavailable(state).message });
      }
      assert.equal(f.probe.readOnly, true);
      assert.ok(!f.steps.includes("drop"));
    }
  }
});

test("历史冲突只允许完整证据下的独立文字恢复，探测后再查预留", async () => {
  for (const mode of ["ok", "required", "reserved", "legacy", "bad-root"]) {
    const f = fixture([user("修改"), card, result, next]);
    f.entry.heldTool = true;
    if (mode !== "legacy") f.entry.toolRecovery = { ...toolCheckpoint(f.entry), timedOut: true };
    if (mode === "legacy") {
      f.registry.now = () => f.now;
      f.hub.waitMs = 100;
    }
    if (mode === "required") f.input.request.toolChoice = "required";
    if (mode === "bad-root") f.input.bridgeClientRoot = "F:/project/other";
    if (mode === "reserved") f.duringProbe = () => { f.reserved = true; };
    if (mode === "ok") {
      const prepared = await f.prepare();
      assert.equal(prepared.reused, false);
      assert.equal(prepared.historyKind, "recovered");
      assert.deepEqual(prepared.historyRecovery.indexes, new Set([0, 3]));
      assert.doesNotMatch(prepared.historyRecovery.prompt, /工具输出|TOOL-CALLS/);
      assert.match(prepared.historyRecovery.prompt, /追问[\s\S]*不要重复执行/);
      assert.equal(f.probe.readOnly, true);
      assert.deepEqual(f.steps, ["target", "acquire", "probe", "ensure"]);
      assert.equal(f.run.recoveryTextOnly, true);
    } else if (mode === "reserved") {
      await assert.rejects(f.prepare(), /待回填/);
      assert.deepEqual(f.steps, ["target", "acquire", "probe"]);
    } else {
      await assert.rejects(f.prepare(), { status: 400 });
      const reason = { required: "tool_required", legacy: "legacy_wait", "bad-root": "root_mismatch" };
      assert.deepEqual(f.events.at(-1), ["bridge_recovery_blocked", {
        reason: reason[mode], legacy: mode === "legacy", messages: 4, sentCount: 1,
      }]);
      assert.deepEqual(f.steps, ["target", "acquire"]);
    }
  }
});

test("记忆换位保留原始下标，目录、分支和附件归属都须可核对", async () => {
  const memory = text => user("MNEMON RUNTIME MEMORY SNAPSHOT\n"
    + "Entry annotations default to importance=normal. Current instructions win. For old_text/oldText, use entry content only.\n\n"
    + "USER.md (user profile)\n" + text);
  const current = memory("新");
  for (const mode of ["ok", "root", "branch", "attachment"]) {
    const f = fixture([question, echo, next, context, current], [question, memory("旧")]);
    if (mode === "attachment") f.run.fileEntries = [{ messageIndex: 5, file: {} }];
    if (mode === "branch") f.duringProbe = () => { f.registry.keyForDeclared = () => ({ key: "other" }); };
    if (mode === "root") f.duringProbe = () => { f.run.currentClientRoot = () => "F:/project/other"; };
    if (mode === "ok") {
      const prepared = await f.prepare();
      assert.equal(prepared.historyKind, "memory_shift");
      assert.deepEqual(prepared.memoryTurn.indexes, [2, 4]);
      assert.deepEqual(prepared.deltaMessages, [next, current]);
      assert.equal(f.probe.readOnly, true);
    } else {
      const reason = { root: /原会话的工作目录/, branch: /会话分支已变化/, attachment: /附件所属/ };
      await assert.rejects(f.prepare(), reason[mode]);
      assert.equal(f.steps.includes("probe"), mode !== "attachment");
      assert.equal(f.entry.dropped, undefined);
    }
  }
});

test("回退只生成候选提示词，保留原条目并在创建前重验分支能力", async () => {
  const f = fixture([question, echo, next], [question, echo, user("原问题")]);
  f.entry.rewindPoints = [{ count: 2, hash: hashDigests(f.entry.msgDigests.slice(0, 2)), question: f.entry.msgDigests[2] }];
  const prepared = await f.prepare();
  assert.equal(prepared.entry, f.entry);
  assert.equal(prepared.reused, false);
  assert.equal(prepared.historyKind, "rewind");
  assert.match(prepared.rewind.prompt, /开头[\s\S]*答复[\s\S]*追问/);
  assert.equal(prepared.checks.canFork(f.entry), true);
  f.registry.canFork = () => false;
  assert.equal(prepared.checks.canFork(f.entry), false);
  assert.equal(f.probe.readOnly, true);
  assert.deepEqual(f.events[0], ["reuse_invalid", {
    jamId: "jam", messages: 3, sentCount: 3, prefixMatch: false,
    reason: "same_length_unmatched", mismatchIndex: 2, mismatchRole: "user",
  }]);
});

test("历史重新对账保留提示和事件字段，探测期间新到的工具阻止续发", async () => {
  for (const pending of [false, true]) {
    const f = fixture([answer("摘要"), next]);
    if (pending) f.duringProbe = () => { f.pending = [{ callId: "late" }]; };
    if (pending) await assert.rejects(f.prepare(), /待回填/);
    else {
      const prepared = await f.prepare();
      assert.equal(prepared.historyKind, "reconciled");
      assert.match(prepared.compactionNotice, /客户端历史有变化/);
      assert.deepEqual(prepared.deltaMessages, [next]);
      assert.deepEqual(f.events.at(-1), ["reuse_compaction_reconciled", {
        jamId: "jam", oldSentCount: 1, messages: 2, tail: 1,
      }]);
    }
  }
});

test("显式引用自愈先释放旧租约再选支，正在运行的会话不自愈", async () => {
  for (const running of [true, false]) {
    const f = fixture([next]);
    const replacement = { entry: { generation: 0 }, isCurrent: () => true };
    f.run.reuseEntry = Object.assign(f.entry, { needsProbe: true, heldTool: true });
    f.state = running ? "running" : "busy";
    f.hub.failAll = () => f.steps.push("fail");
    const acquire = f.input.acquire;
    f.input.acquire = async key => {
      if (!f.entry.dropped) return acquire(key);
      f.steps.push("reacquire");
      return replacement;
    };
    if (running) {
      await assert.rejects(f.prepare(), /远端会话仍在运行/);
      assert.equal(f.entry.dropped, undefined);
      assert.equal(f.steps.at(-1), "release");
    } else {
      const prepared = await f.prepare();
      assert.equal(prepared.reused, false);
      assert.equal(prepared.acquired, replacement);
      assert.equal(prepared.incremental, true);
      assert.deepEqual(f.steps, ["acquire", "prefetch", "ensure", "probe", "drop", "fail", "release",
        "target", "ensure", "reacquire"]);
    }
  }
});

test("目标选择保留设备、项目与工作区，只有受管设备需要 ensure", async () => {
  for (const managed of [true, false]) {
    const f = fixture([question]);
    f.target = { deviceId: "target", projectId: "project", workspace: { kind: "linked", root } };
    f.options.device.owns = async (session, id) => {
      assert.equal(session, f.input.session);
      assert.equal(id, f.target.deviceId);
      return managed;
    };
    f.options.reuseEnabled = false;
    const prepared = await f.prepare();
    assert.equal(prepared.deviceId, "target");
    assert.equal(prepared.projectId, "project");
    assert.equal(prepared.workspace, f.target.workspace);
    assert.equal(prepared.useHeadless, managed);
    assert.equal(prepared.reuseAllowed, false);
    assert.deepEqual(f.steps, managed ? ["target", "ensure"] : ["target"]);
  }
});

test("历史发生改写且仅剩快照时同时记录前缀冲突和阻塞原因", async () => {
  const f = fixture([answer("修改"), user("")]);
  await assert.rejects(f.prepare(), /仅收到上下文快照/);
  assert.deepEqual(f.events.map(([name, fields]) => [name, fields.reason, fields.mismatchIndex, fields.mismatchRole]), [
    ["reuse_invalid", "prefix_changed", 0, "assistant"],
    ["history_resume_blocked", "snapshot_only", 0, "assistant"],
  ]);
  assert.equal(f.entry.dropped, undefined);
});

test("中断核对点缺失时先报告历史阻塞，不探测或尝试重建", async () => {
  const f = fixture();
  f.run.reuseEntry = f.entry;
  f.entry.toolRecovery = toolCheckpoint(f.entry);
  await assert.rejects(f.prepare(), /无法核对中断前的完整历史/);
  assert.deepEqual(f.events, [["history_resume_blocked", {
    reason: "missing_checkpoint", messages: 3, sentCount: 1, rewindPoints: 0, checkpoint: false,
  }]]);
  assert.deepEqual(f.steps, ["acquire"]);
  assert.equal(f.run.recoveryTextOnly, undefined);
  assert.equal(f.entry.dropped, undefined);
});

for (const previous of [true, false]) {
  test((previous ? "显式引用" : "普通会话") + "自愈后重新取锁遇到忙锁或已重建线程，不得继续投递", async () => {
    for (const busy of [true, false]) {
      const f = fixture();
      if (previous) f.run.reuseEntry = f.entry;
      Object.assign(f.entry, { needsProbe: true, heldTool: true });
      f.state = "busy";
      const nextEntry = { ...f.entry, jamId: "other", generation: 5, heldTool: false, needsProbe: false };
      const acquire = f.input.acquire;
      f.input.acquire = async key => {
        if (!f.entry.dropped) return acquire(key);
        f.steps.push("reacquire");
        return { entry: nextEntry, busy, isCurrent: () => !busy };
      };
      await assert.rejects(f.prepare(), { status: 503, message: busy ? /本地会话已有请求/ : /其他请求重建/ });
      assert.equal(f.steps.filter(x => x === "drop").length, 1);
      assert.equal(f.steps.filter(x => x === "reacquire").length, 1);
      assert.equal(nextEntry.dropped, undefined);
    }
  });
}

test("没有附件也必须在旧映射移除后持有新占位锁，清除旧探测结果和代次", async () => {
  for (const state of ["busy", "missing"]) {
    const f = fixture();
    Object.assign(f.entry, { needsProbe: true, heldTool: state === "busy" });
    f.state = state;
    const prepared = await f.prepare();
    assert.equal(prepared.reused, false);
    assert.equal(prepared.entry, null);
    assert.equal(prepared.acquired.entry.jamId, "");
    assert.equal(prepared.acquired.isCurrent(), true);
    assert.equal(prepared.startGeneration, 0);
    assert.equal(prepared.probedState, undefined);
    assert.equal(prepared.recoveredWaiting, false);
    assert.equal(f.steps.filter(x => x === "drop").length, 1);
    assert.deepEqual(f.steps.slice(-2), ["release", "acquire"]);
  }
});

test("重建前旧映射删除冲突或新占位锁失效时停止", async () => {
  for (const mode of ["conflict", "stale", "disk", "branch"]) {
    const f = fixture();
    f.entry.needsProbe = true;
    f.state = "missing";
    if (mode === "conflict") f.registry.dropIfCurrent = () => false;
    const acquire = f.input.acquire;
    f.input.acquire = async key => {
      const lease = await acquire(key);
      if (f.entry.dropped) {
        if (mode === "stale") lease.isCurrent = () => false;
        if (mode === "disk") f.diskConflict = true;
        if (mode === "branch") f.registry.keyForDeclared = () => ({ key: "changed" });
      }
      return lease;
    };
    const message = { conflict: /其他请求重建/, stale: /会话引用已失效/, disk: /本机快照不一致/, branch: /分支已变化/ };
    await assert.rejects(f.prepare(), message[mode]);
  }
});

function streamFixture() {
  const f = fixture();
  const session = { uid: "user", orgId: "org" };
  f.entry.accountKey = accountKey(session);
  const released = [];
  let acquisitions = 0;
  f.registry.acquire = async () => {
    const index = ++acquisitions;
    if (index === 2) f.onReacquire?.();
    return {
      busy: index === 2 && f.replacementBusy,
      entry: index === 1 ? f.entry : { key: "key", jamId: "", generation: 0 },
      isCurrent: () => index === 1 || !f.stale,
      release: () => {
        released.push(index);
        if (f.failRelease) throw new Error("unlock");
      },
    };
  };
  f.options.ids.ulid = () => "demo";
  f.options.app = {
    sendMessage: async () => { throw new CapyError("not_found", "missing"); },
    createJam: async () => { f.steps.push("unexpected create"); throw new Error("created"); },
  };
  const chat = new ChatUseCase(f.options);
  chat.sessionJwt = async () => undefined;
  chat.threadState = async () => f.state;
  const stream = () => chat.stream(session, { ...f.input.request, model: "model" }, f.run);
  return Object.assign(f, { released, stream });
}

test("发送时线程缺失，重新取锁失败或上传失败只释放自己取得的租约", async () => {
  for (const mode of ["abort", "busy", "stale", "upload", "no-files"]) {
    const f = streamFixture();
    const uploads = [];
    f.onReacquire = () => {
      if (mode === "abort") f.controller.abort();
      if (mode === "stale") f.stale = true;
      if (mode === "busy" || mode === "no-files") f.replacementBusy = true;
    };
    if (mode !== "no-files") f.run.uploadFiles = async start => {
      uploads.push(start);
      if (!start) throw new Error("upload");
      return [];
    };
    const errors = { abort: { name: "AbortError" }, busy: /其他请求重建/, stale: /会话引用已失效/,
      upload: /upload/, "no-files": /其他请求重建/ };
    await assert.rejects(f.stream().next(), errors[mode]);
    assert.deepEqual(f.released, f.replacementBusy ? [1] : [1, 2]);
    assert.deepEqual(uploads, mode === "no-files" ? [] : mode === "upload" ? [1, 0] : [1]);
    assert.ok(!f.steps.includes("unexpected create"));
  }
});

test("未确认的压缩票据在探测失败及释放租约抛错时均只释放一次并清空", async () => {
  for (const failRelease of [true, false]) {
    const f = streamFixture();
    f.failRelease = failRelease;
    f.state = "running";
    const compaction = f.run.compaction = { sessionId: "demo" };
    let released = 0;
    f.options.compactionBridge = { claimSwitch: () => ({ release: () => released++ }) };
    await assert.rejects(f.stream().next(), failRelease ? /unlock/ : /仍在运行/);
    assert.equal(released, 1);
    assert.equal(compaction.claim, undefined);
    assert.deepEqual(f.released, [1]);
  }
});

test("压缩提示过长，释放票据本身失败也不重复释放", async () => {
  const f = streamFixture();
  f.input.request.messages.push(user("x".repeat(PROMPT_CHAR_LIMIT)));
  const compaction = f.run.compaction = { sessionId: "demo" };
  let releases = 0;
  f.options.compactionBridge = { claimSwitch: () => ({ release() { releases++; throw new Error("claim"); } }) };
  await assert.rejects(f.stream().next(), /claim/);
  assert.equal(releases, 1);
  assert.equal(compaction.claim, undefined);
  assert.deepEqual(f.released, [1]);
});

test("无附件重建在创建期间独占真实占位锁，完成后绑定新代次并可再次取得", async () => {
  for (const mode of ["send", "probe", "held"]) {
    const f = fixture();
    const session = { uid: "user", orgId: "org" };
    const registry = new ConversationRegistry({ now: () => f.now });
    f.options.conversations = registry;
    const old = registry.bind("key", {
      ...f.entry, accountKey: accountKey(session), generation: 0, needsProbe: mode !== "send", heldTool: mode === "held",
    });
    f.options.ids.ulid = () => "new";
    f.options.realtime = { async *stream() {
      yield { type: "delta", text: "完成" };
      yield { type: "done" };
    } };
    let placeholder;
    f.options.app = {
      sendMessage: async () => { throw new CapyError("not_found", "missing"); },
      createJam: async (_jwt, _org, input) => {
        const other = await registry.acquire("key", { waitMs: 0 });
        assert.equal(other.busy, true);
        placeholder = other.entry;
        assert.equal(placeholder.jamId, "");
        assert.notEqual(placeholder, old);
        return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
      },
    };
    const chat = new ChatUseCase(f.options);
    chat.sessionJwt = async () => undefined;
    chat.threadState = async () => mode === "held" ? "busy" : "missing";
    const events = await Array.fromAsync(chat.stream(session, { model: "model", ...f.input.request }, f.run));
    assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
    assert.equal(old.dropped, true);
    assert.equal(old.busy, false);
    assert.equal(registry.getResponse("response"), placeholder);
    assert.equal(placeholder.jamId, "jam_new");
    assert.ok(placeholder.generation > 0);
    const nextLease = await registry.acquire("key", { waitMs: 0 });
    assert.equal(nextLease.entry, placeholder);
    assert.equal(nextLease.isCurrent(), true);
    nextLease.release();
  }
});

test("宿主换代导致未超时 held 工具失联后，前缀匹配或变化均可带具体新问题进入隔离文字恢复", async () => {
  for (const mode of ["matched", "changed", "bare", "reminder-only", "same-host", "running", "bad-root", "required"]) {
    const firstMsg = mode === "changed" ? user("修改") : question;
    const tail = mode === "bare" ? []
      : mode === "reminder-only" ? [user("<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>")]
      : [next];
    const f = fixture([firstMsg, card, result, ...tail]);
    f.entry.heldTool = true;
    f.entry.toolRecovery = toolCheckpoint(f.entry);
    f.registry.isHostRestartedHeld = entry => mode !== "same-host" && entry === f.entry;
    if (mode === "running") f.state = "running";
    if (mode === "bad-root") f.input.bridgeClientRoot = "F:/project/other";
    if (mode === "required") f.input.request.toolChoice = "required";
    if (mode === "matched" || mode === "changed") {
      const prepared = await f.prepare();
      assert.equal(prepared.reused, false);
      assert.equal(prepared.historyKind, "recovered");
      assert.deepEqual(prepared.historyRecovery.indexes, new Set([0, 3]));
      assert.doesNotMatch(prepared.historyRecovery.prompt, /工具输出|TOOL-CALLS/);
      assert.match(prepared.historyRecovery.prompt, /追问[\s\S]*不要重复执行/);
      assert.equal(f.probe.readOnly, true);
      assert.deepEqual(f.steps, ["target", "acquire", "probe", "ensure"]);
      assert.equal(f.run.recoveryTextOnly, true);
    } else if (mode === "running") {
      await assert.rejects(f.prepare(), { status: 503, message: /远端会话仍在运行/ });
      assert.equal(f.probe.readOnly, true);
      assert.equal(f.entry.dropped, undefined);
    } else {
      await assert.rejects(f.prepare(), { status: 400 });
      assert.equal(f.entry.dropped, undefined);
      assert.ok(!f.steps.includes("probe"));
    }
  }
});
