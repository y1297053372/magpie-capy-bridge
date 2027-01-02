import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { accountKey } from "../src/capy/domain/account.mjs";
import { missingRecoveryThread, prepareTurnReuse } from "../src/capy/application/turn-reuse.mjs";
import { buildTurnInput } from "../src/capy/application/turn-projection.mjs";
import { ConversationRegistry, hashDigests, messageDigestsOf, replyDigest, sentHistoryOf } from "../src/capy/application/conversation.mjs";
import { digest } from "../src/capy/application/history-digest.mjs";
import { declaredHistory } from "../src/capy/application/turn-history.mjs";
import { decideTurn, planTurnWithBranchPolicy } from "../src/capy/application/turn-decision.mjs";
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
  const run = { signal: controller.signal, conversationKey: "key", responseId: "response", clientWorkDir: root };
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
    if (mode === "wrong-reply") {
      f.entry.replyHash = replyDigest(answer("其他"));
      await assert.rejects(f.prepare(), { status: 409, retryable: false, message: /核对上次答复/ });
      assert.deepEqual(f.steps, ["target", "ensure", "acquire"]);
      continue;
    }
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

test("prepareTurnReuse 将同一份 turnInput 传给历史，增量与模型切换分支和独立分类一致", async () => {
  const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
  for (const messages of [[context, question, echo, next], [user("改写"), echo, notice, ...Array(14).fill(context), next]]) {
    const independent = await fixture(messages).prepare();
    const f = fixture(messages);
    const facts = f.run.turnInput = Object.freeze(buildTurnInput(messages));
    const reused = await f.prepare();
    assert.equal(reused.facts, facts);
    assert.equal(reused.history.facts, facts);
    assert.deepEqual(reused.facts, independent.facts);
    assert.deepEqual(reused.deltaMessages, independent.deltaMessages);
    assert.equal(reused.historyKind, independent.historyKind);
    assert.deepEqual(reused.rewind, independent.rewind);
  }
  const f = fixture();
  f.run.turnInput = buildTurnInput([context]);
  const rebuilt = await f.prepare();
  assert.deepEqual(rebuilt.facts, buildTurnInput(f.input.request.messages));
  assert.equal(rebuilt.history.facts, rebuilt.facts);
});

test("显式模型切换通知允许在历史失配时另起分支，无通知仍按原规则拒绝", async () => {
  const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
  for (const switched of [false, true]) {
    const f = fixture();
    const messages = [user("改写后的开头"), echo, next, ...switched ? [notice] : []];
    f.input.request.messages = messages;
    if (!switched) {
      await assert.rejects(f.prepare(), { status: 409, retryable: false });
      assert.equal(f.entry.dropped, undefined);
      continue;
    }
    const prepared = await f.prepare();
    assert.equal(prepared.reused, false);
    assert.equal(prepared.entry, f.entry);
    assert.equal(prepared.historyKind, "fresh_branch");
    assert.equal(prepared.rewind.kind, "fresh_branch");
    assert.match(prepared.rewind.prompt, /model changed/u);
    assert.deepEqual(f.events.map(([name]) => name), ["reuse_invalid", "history_resume_branch"]);
    assert.equal(f.events[1][1].mode, "model_switch");
    assert.equal(f.events[1][1].stripped, 0);
    assert.equal(f.entry.dropped, undefined);
    assert.equal(f.entry.heldTool, undefined);
  }
});

test("TurnPlan 冻结结构化失配和分支策略，裁剪许可不依赖 freshHistory", () => {
  const f = fixture();
  const messages = f.input.request.messages;
  const digests = messageDigestsOf(messages);
  const base = decideTurn(f.entry, {
    messages, digests, history: declaredHistory(messages, digests, true), sameScope: true, now: f.now,
  });
  assert.ok(Object.isFrozen(base));
  assert.equal(base.allowTrim, false);
  assert.throws(() => { base.missing = "reject"; }, TypeError);
  assert.throws(() => { base.allowTrim = true; }, TypeError);

  const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
  const switched = [user("改写后的开头"), echo, next, notice];
  const switchedDigests = messageDigestsOf(switched);
  const branch = planTurnWithBranchPolicy(f.entry, {
    messages: switched, digests: switchedDigests,
    history: declaredHistory(switched, switchedDigests, true), sameScope: true,
    branchPolicy: { branchReason: "model_switch", allowTrim: true },
  });
  assert.ok(Object.isFrozen(branch));
  assert.equal(branch.action, "fork");
  assert.equal(branch.kind, "fresh_branch");
  assert.equal(branch.branchReason, "model_switch");
  assert.equal(branch.allowTrim, true);
  assert.equal(branch.mismatchKind, "history_changed");
  assert.throws(() => { branch.branchReason = "independent_opening"; }, TypeError);
});

test("fresh_branch 的业务原因与错误文本解耦，独立首问不允许裁剪", () => {
  const source = readFileSync(new URL("../src/capy/application/turn-reuse.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /BRANCH_MISMATCHES/u);
  const f = fixture([user("独立首问")]);
  const digests = messageDigestsOf(f.input.request.messages);
  const plan = decideTurn(f.entry, {
    messages: f.input.request.messages, digests,
    history: declaredHistory(f.input.request.messages, digests, true), sameScope: true,
  });
  assert.equal(plan.action, "fork");
  assert.equal(plan.kind, "fresh_branch");
  assert.equal(plan.branchReason, "independent_opening");
  assert.equal(plan.allowTrim, false);
});

test("单根条目和无关兄弟分支对切模型保持同一选支，多条符合候选则保守拒绝", () => {
  const sent = [question];
  const sentDigests = messageDigestsOf(sent);
  const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
  const messages = [user("改写后的开头"), echo, next, notice];
  const digests = messageDigestsOf(messages);
  const history = declaredHistory(messages, digests, true);
  const entryPatch = {
    accountKey: "account", orgId: "org", jamId: "jam-root", modelId: "model", useHeadless: true, targetKey: "",
    sentCount: sent.length, msgDigests: sentDigests, prefixHash: hashDigests(sentDigests),
    sentHistory: sentHistoryOf(sent, sentDigests, root), replyHash: replyDigest(echo), needsProbe: false, lastUsed: 0,
  };
  const single = new ConversationRegistry({ now: () => 0 });
  const rootEntry = single.bind("scope", entryPatch);
  assert.equal(single.keyForDeclared("scope", history, () => false).key, "scope");

  const selected = planTurnWithBranchPolicy(rootEntry, {
    messages, digests, history, sameScope: true,
    branchPolicy: { branchReason: "model_switch", allowTrim: true },
  });
  assert.equal(selected.branchReason, "model_switch");
  assert.equal(selected.allowTrim, true);

  const oneSibling = new ConversationRegistry({ now: () => 0 });
  oneSibling.bind("scope", entryPatch);
  oneSibling.bind("unrelated", {
    ...entryPatch, jamId: "jam-unrelated", sentHistory: sentHistoryOf([user("other")], messageDigestsOf([user("other")]), root),
    sentCount: 1, msgDigests: messageDigestsOf([user("other")]), prefixHash: hashDigests(messageDigestsOf([user("other")])),
    replyHash: replyDigest(answer("other reply")), forkOf: digest("scope"),
  });
  assert.equal(oneSibling.keyForDeclared("scope", history, () => false).key, "scope");

  const ambiguous = new ConversationRegistry({ now: () => 0 });
  ambiguous.bind("scope", entryPatch);
  ambiguous.bind("candidate-a", { ...entryPatch, jamId: "jam-a", forkOf: digest("scope") });
  ambiguous.bind("candidate-b", { ...entryPatch, jamId: "jam-b", forkOf: digest("scope") });
  assert.deepEqual(ambiguous.keyForDeclared("scope", history, () => false), { reason: "branch_ambiguous" });
});

test("无 held 的模型切换也能裁剪超长历史，保留末问和原始附件下标", async () => {
  const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
  const messages = [{ role: "system", content: "s".repeat(PROMPT_CHAR_LIMIT) }, user("旧问题"),
    answer("a".repeat(900)), user("b".repeat(900)), echo, next, notice];
  const f = fixture(messages);
  const prepared = await f.prepare();
  assert.equal(f.events.find(([name]) => name === "history_resume_branch")[1].mode, "model_switch");
  assert.equal(prepared.historyKind, "fresh_branch");
  assert.equal(prepared.historyComplete, false);
  assert.equal(prepared.rewind.filteredToolHistory, undefined);
  const { prompt } = prepared.rewind;
  assert.ok(prompt.length <= PROMPT_CHAR_LIMIT && prompt.includes("[CAPY OMITTED#turn]"));
  assert.ok(!prompt.includes("旧问题") && prompt.includes("答复") && prompt.includes("追问") && prompt.includes("model changed"));
  assert.deepEqual([...prepared.branchIndexes], [3, 5, 6]);
  assert.deepEqual(prepared.inputDigests(), messageDigestsOf(messages));
  const unknown = fixture(messages);
  unknown.run.files = [{}];
  await assert.rejects(unknown.prepare(), { status: 400, message: /附件所属/ });
});

test("模型切换通知在前、长指令在后时，续聊裁剪优先保留真实问题", async () => {
  const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
  const instructions = user("<system-reminder>\nThe following instructions are ACTIVE and MANDATORY for this session. Follow them.\n\n"
    + "Instructions from: ~/.dsh/AGENTS.md\n" + "x".repeat(1000) + "\n</system-reminder>");
  const f = fixture([{ role: "system", content: "s".repeat(PROMPT_CHAR_LIMIT) },
    user("改写后的开头"), echo, notice, next, instructions, instructions]);
  const prepared = await f.prepare();
  const { prompt } = prepared.rewind;
  assert.ok(prompt.length <= PROMPT_CHAR_LIMIT && prompt.includes("[CAPY OMITTED#turn]"));
  assert.ok(prompt.includes(next.content));
  assert.ok(prepared.branchIndexes.has(4));
});

test("独立首问虽也叫 fresh_branch，超长时仍要求无损分支并保留原映射", async () => {
  const f = fixture([user("x".repeat(PROMPT_CHAR_LIMIT + 1))]);
  await assert.rejects(f.prepare(), { status: 400, message: /完整历史.*已保留原会话/ });
  assert.equal(f.entry.dropped, undefined);
  assert.ok(!f.events.some(([name]) => name === "history_resume_branch"));
  assert.ok(!f.steps.includes("probe"));
});

test("模型切换或旧宿主遗留不会绕过本地待办和无问题快照", async () => {
  const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
  for (const mode of ["pending", "snapshot"]) {
    const f = fixture();
    if (mode === "pending") {
      f.pending = [{ callId: "x" }];
      f.input.request.messages = [user("改写后的开头"), echo, next, notice];
      await assert.rejects(f.prepare(), { status: 503 });
    } else {
      f.input.request.messages = [
        user("改写后的开头"), { role: "assistant", content: "reply" },
        user("MNEMON RUNTIME MEMORY SNAPSHOT\nUSER.md (user profile)\nEntry annotations default to importance=normal and ages=days. Current instructions win. For old_text/oldText, use entry content only.\n\nUSER.md (user profile)\nvalue"),
      ];
      const events = [];
      f.options.logger = { event: (...args) => events.push(args) };
      await assert.rejects(f.prepare(), { status: 409, retryable: false });
      assert.ok(!events.some(([name]) => name === "history_resume_branch"));
    }
    assert.equal(f.entry.dropped, undefined);
  }
});

test("模型通知不能单独充当问题、跨答复生效或放行重复输入和错误工具历史", async () => {
  const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
  const edited = user("改写后的开头");
  for (const messages of [
    [edited, echo, notice], [edited, echo, notice, user("  ")], [edited, notice, echo, next],
    [edited, echo, next, user(notice.content + "\nextra")], [edited, answer(""), next, notice],
    [edited, card, echo, next, notice], [edited, result, echo, next, notice],
    [edited, echo, next, notice, ...Array(16).fill(context)],
  ]) {
    const f = fixture(messages);
    await assert.rejects(f.prepare(), e => [400, 409].includes(e.status));
    assert.ok(!f.events.some(([name]) => name === "history_resume_branch"));
  }
  const same = [question, echo, next, notice];
  await assert.rejects(fixture(same, same).prepare(), { status: 400, message: /相同输入/u });
  await assert.rejects(fixture([question, echo, notice]).prepare(), { status: 400 });
});

test("切换模型另起分支要求目录、执行者和空闲状态，等待期间再次核对来源", async () => {
  const notice = user("[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]");
  const input = [user("改写后的开头"), echo, next, notice];
  for (const change of [
    f => { f.entry.needsProbe = true; }, f => { f.entry.ownerHash = "other"; },
    f => { f.entry.recoveryAttempt = true; }, f => { f.input.bridgeClientRoot = "F:/other"; },
    f => { f.run.currentClientRoot = () => "F:/other"; }, f => { f.run.hasPreviousResponseId = true; },
    f => { f.hub.contextOf = () => ({}); }, f => { f.hub.sessionOf = () => ({}); },
    f => { f.reserved = true; }, f => { f.input.offersByEntry.set(f.entry, {}); },
  ]) {
    const f = fixture(input);
    change(f);
    await assert.rejects(f.prepare(), { status: 409, retryable: false });
    assert.ok(!f.events.some(([name]) => name === "history_resume_branch"));
  }
  const f = fixture(input);
  const prepared = await f.prepare();
  assert.equal(prepared.checks.canFork(f.entry), true);
  f.hub.contextOf = () => ({});
  assert.equal(prepared.checks.canFork(f.entry), false);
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

test("未交付断流超过宽限期的调用不阻塞复用，读活动快照只清理本次持锁的桥", async t => {
  const f = fixture();
  const hub = f.options.toolBridge = new ToolBridgeHub({ now: () => f.now, abandonedResetGraceMs: 10 });
  const prepared = await f.prepare();
  const queued = [];
  for (const jamId of ["parent", "jam"]) {
    hub.register(jamId, { clientTools: [{ name: "bash" }] });
    t.after(() => hub.cancel(jamId));
    const held = hub.hold(jamId, { invocationId: "queued", handler: "bash", params: { command: "echo test" }, respond: assert.fail });
    queued.push(hub.findByCallId(held.callId));
    held.detach();
  }
  assert.throws(() => prepared.checks.checkSwitchSource(f.entry), /待回填/);
  f.now += 10;
  for (const jamId of ["parent", "jam"]) {
    assert.equal(hub.hasPending(jamId), false);
    assert.deepEqual(hub.pendingFor(jamId), []);
    assert.equal(prepared.hasReservation(jamId), false);
  }
  assert.equal(prepared.hasPending("parent"), false);
  prepared.checks.checkSwitchSource(f.entry);
  assert.equal(queued[0].settled, false);
  assert.equal(queued[1].settlementReason, "upstream_abandoned");
  assert.equal(hub.invocations.pending.size, 1);
  assert.deepEqual(hub.flushHeld("jam"), []);
  // 同样失去响应目标，未入桥的预留仍可能在设备上执行。
  const reservation = hub.invocations.begin("jam", { invocationId: "reserved", respond: assert.fail });
  reservation.detach();
  f.now += 100;
  assert.equal(prepared.hasReservation("jam"), true);
  assert.throws(() => prepared.checks.checkSwitchSource(f.entry), /待回填/);
  hub.invocations.release(reservation.entry);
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
    ["compaction_tail", /压缩后的历史/],
    ["snapshot_only", /仅收到上下文快照/], ["memory_no_question", /仅收到上下文快照/],
    ["tail_limit", /最新用户回合/], ["memory_limit", /最新用户回合/], ["memory_tail", /最新用户回合/],
    ["memory_root", /原会话的工作目录/], ["memory_missing", /缺少原记忆快照/],
    ["memory_prefix", /核对记忆更新前/], ["memory_reply", /核对上次答复/],
    ["memory_unavailable", /未确认的操作/], ["already_attempted", /已尝试发送恢复问题/],
    ["claim_failed", /未能保存恢复记录/], ["root_mismatch", /上次交付工具/],
    ["branch_unavailable", /回退前的答复/],
  ]) {
    const status = ["snapshot_only", "memory_no_question"].includes(reason) ? 400 : 409;
    assert.throws(() => historyBlocked(f.entry, reason, { role: "unknown", index: 0 }), error => {
      assert.equal(error.status, status);
      assert.equal(error.retryable, false);
      assert.match(error.message, message);
      if (status === 409) assert.match(error.message, /工具可能已执行.*先检查文件或进程状态/);
      return true;
    });
    assert.deepEqual(f.events.at(-1), ["history_resume_blocked", {
      reason, messages: 3, sentCount: 1, rewindPoints: 0, checkpoint: false, mismatchIndex: 0, mismatchRole: "other",
    }]);
  }
  f.entry.toolRecovery = { interrupted: {} };
  assert.throws(() => historyBlocked(f.entry, "no_question"), /本地结算/);
  assert.throws(() => historyBlocked(f.entry, "history_mismatch"), /中断前的完整历史/);
  assert.throws(() => rejectRecovery(f.entry, "history_count", { priorCount: 2, prefixCount: 3 }), { status: 409 });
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
      f.run.turnInput = buildTurnInput(f.input.request.messages);
      const prepared = await f.prepare();
      assert.equal(prepared.facts, f.run.turnInput);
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
      await assert.rejects(f.prepare(), { status: 409 });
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

test("被动上下文变化只读对齐，重载后仍按原始位置选新问题并保留现场", async () => {
  const update = (kind, content, version = 1) => ({ ...user(content), source: { kind, version } });
  const history = [update("runtime", "旧环境"), question, card, result, update("clock", "旧时间")];
  const changed = [context, question, update("runtime-context", "新环境", 2), card,
    update("background", "后台状态"), result, echo, context, next];
  for (const mode of ["ok", "reservation", "pending", "missing", "choice", "root", "reply", "held", "reference"]) {
    const f = fixture(structuredClone(changed), history);
    delete f.entry.msgDigests;
    if (mode === "reservation") f.duringProbe = () => { f.reserved = true; };
    if (mode === "pending") f.duringProbe = () => { f.pending = [card]; };
    if (mode === "missing") f.state = "missing";
    if (mode === "choice") f.input.request.toolChoice = "required";
    if (mode === "root") f.input.bridgeClientRoot = "F:/project/other";
    if (mode === "reply") f.input.request.messages[6].content = "篡改答复";
    if (mode === "held") f.entry.heldTool = true;
    if (mode === "reference") f.input.request.previousResponseId = "absent";
    const before = structuredClone(f.entry);
    if (mode === "ok") {
      const prepared = await f.prepare();
      assert.equal(prepared.entry, f.entry);
      assert.equal(prepared.memoryTurn.projected, true);
      assert.deepEqual(prepared.memoryTurn.indexes, [8]);
      assert.deepEqual(prepared.deltaMessages, [next]);
      assert.equal(f.probe.readOnly, true);
    } else {
      const probed = ["reservation", "pending", "missing"].includes(mode);
      await assert.rejects(f.prepare(), { status: probed ? 503 : mode === "reference" ? 400 : 409 }, mode);
      assert.equal(f.steps.includes("probe"), probed, mode);
    }
    assert.deepEqual(f.entry, before);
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
  const edited = fixture([answer("改写答复"), next]);
  await assert.rejects(edited.prepare(), { status: 409, retryable: false });
  assert.equal(edited.steps.includes("probe"), false);
  for (const pending of [false, true]) {
    const f = fixture([echo, next]);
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
      await assert.rejects(f.prepare(), { status: 409 });
      assert.equal(f.entry.dropped, undefined);
      assert.ok(!f.steps.includes("probe"));
    }
  }
});
