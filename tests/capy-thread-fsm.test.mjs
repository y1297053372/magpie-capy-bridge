import test from "node:test";
import assert from "node:assert/strict";
import {
  THREAD_PHASE, phaseOfEntry, planNewPatch, planReusedPatch, turnEventOf,
} from "../src/capy/domain/thread-fsm.mjs";
import { ConversationRegistry, hashDigests, messageDigestsOf } from "../src/capy/application/conversation.mjs";
import { decideTurn, hasInterruptedTurn } from "../src/capy/application/turn-decision.mjs";
import { finalizeTurnThread } from "../src/capy/application/turn-finalize.mjs";

const { IDLE, WAITING_TOOL, RECOVERING, RETIRED } = THREAD_PHASE;
const root = hashDigests(["root"]);
const checkpoint = Object.freeze({
  rootHash: root, batchHash: hashDigests(["one"]), timedOut: false, count: 1,
  sentCount: 1, prefixHash: hashDigests(["first"]),
});
const rewindPoints = Object.freeze([Object.freeze({ count: 2, hash: "prior", question: "question" })]);
const previous = { jamId: "old", replyHash: "previous", rewindPoints };
const entries = {
  [IDLE]: Object.freeze({ ...previous }),
  [WAITING_TOOL]: Object.freeze({ ...previous, heldTool: true, toolRecovery: checkpoint }),
  [RECOVERING]: Object.freeze({ ...previous, recoveryRootHash: root }),
  [RETIRED]: Object.freeze({ ...previous, heldTool: true, toolRecovery: checkpoint, recoveryRootHash: root, dropped: true }),
};

test("阶段封闭，视图冻结且不暴露可变核对点，废弃优先于工具和目录约束", () => {
  assert.deepEqual(THREAD_PHASE, {
    IDLE: "idle", WAITING_TOOL: "waiting_tool", RECOVERING: "recovering", RETIRED: "retired",
  });
  assert.ok(Object.isFrozen(THREAD_PHASE));
  assert.equal(phaseOfEntry(null).phase, IDLE);
  for (const [phase, entry] of Object.entries(entries)) {
    const state = phaseOfEntry(entry);
    assert.ok(Object.isFrozen(state));
    assert.equal(state.phase, phase);
    assert.ok(Object.values(state).every(v => typeof v === "boolean" || typeof v === "string"));
    assert.throws(() => { state.phase = RETIRED; }, TypeError);
  }
  const entry = { ...entries[WAITING_TOOL], recoveryRootHash: root, hostClosed: true };
  const state = phaseOfEntry(entry);
  entry.dropped = true;
  assert.equal(state.phase, WAITING_TOOL);
  assert.equal(state.rootBound, true);
  assert.equal(state.hostClosed, true);
  assert.equal(state.requiresInterruptedCheck, false);
  assert.equal(phaseOfEntry(entry).phase, RETIRED);
});

const nextPoint = Object.freeze({ ...checkpoint, batchHash: hashDigests(["two"]) });
const evidence = {
  replyHash: "new", rewindPoints: [], historyComplete: true,
};
const actions = {
  续聊: { ...turnEventOf({}), ...evidence },
  普通499取消: { ...turnEventOf({ keepForError: true, batchSettled: false }), ...evidence },
  已结算工具中断: {
    ...turnEventOf({ keepForError: true, batchSettled: true }), ...evidence,
    settled: { count: 3, hash: hashDigests(["history"]), offset: 4 },
  },
  交付工具: { ...turnEventOf({ keepForTool: true, batchSettled: true }), ...evidence, toolRecovery: nextPoint },
  宿主关闭: { type: "host_closed" },
  隔离恢复: { ...turnEventOf({ isolated: true }), ...evidence, recoveryRootHash: root },
  废弃: turnEventOf({ abandonThread: true }),
};

// 每列依次是普通、持有工具、目录受限的恢复线程和已废弃线程。无批次证据的中断不可提交。
const expected = {
  续聊: [IDLE, IDLE, RECOVERING, RETIRED],
  普通499取消: [IDLE, IDLE, RECOVERING, RETIRED],
  已结算工具中断: [TypeError, RECOVERING, TypeError, RETIRED],
  交付工具: [WAITING_TOOL, WAITING_TOOL, WAITING_TOOL, RETIRED],
  宿主关闭: [IDLE, WAITING_TOOL, RECOVERING, RETIRED],
  隔离恢复: [RECOVERING, RECOVERING, RECOVERING, RETIRED],
  废弃: [RETIRED, RETIRED, RETIRED, RETIRED],
};

for (const [name, action] of Object.entries(actions)) {
  for (const [column, phase] of [IDLE, WAITING_TOOL, RECOVERING, RETIRED].entries()) {
    test("线程转移 " + phase + " → " + name, () => {
      const entry = entries[phase];
      const event = Object.freeze(action);
      const target = expected[name][column];
      if (target === TypeError) {
        assert.throws(() => planReusedPatch(entry, event), TypeError);
        return;
      }
      const patch = planReusedPatch(entry, event);
      assert.deepEqual(planReusedPatch(entry, event), patch);
      const after = { ...entry, ...patch };
      assert.equal(phaseOfEntry(after).phase, target);
      if (phase === RETIRED) return assert.equal(patch, undefined);
      if (event.type === "host_closed") {
        assert.deepEqual(patch, phase === WAITING_TOOL ? { hostClosed: true } : undefined);
        assert.equal(after.toolRecovery, entry.toolRecovery);
        return;
      }
      if (event.type === "retire") return assert.deepEqual(patch, { dropped: true });
      assert.equal(patch.heldTool, event.type === "deliver");
      if (event.failed) {
        assert.equal(patch.needsProbe, true);
        assert.equal(patch.replyHash, entry.replyHash);
        assert.equal(patch.rotationHistoryComplete, false);
        assert.equal(event.updatePrefix, false);
        assert.equal(event.bindResponse, false);
        assert.equal("sentCount" in patch || "prefixHash" in patch, false);
      }
      switch (event.type) {
        case "cancel":
          assert.equal(patch.rewindPoints, rewindPoints);
          assert.equal(patch.toolRecovery, entry.toolRecovery);
          break;
        case "interrupt":
          assert.ok(Object.hasOwn(patch, "rewindPoints"));
          assert.equal(after.rewindPoints, undefined);
          assert.deepEqual(after.toolRecovery, {
            ...checkpoint, interrupted: { count: 3, hash: event.settled.hash, attempted: false },
          });
          assert.equal(hasInterruptedTurn(after), true);
          assert.equal(checkpoint.interrupted, undefined);
          break;
        case "deliver":
          assert.equal(patch.toolRecovery, nextPoint);
          assert.equal(patch.hostClosed, false);
          assert.equal(patch.needsProbe, true);
          assert.equal(hasInterruptedTurn(after), false);
          break;
        case "recover":
          assert.equal(patch.recoveryRootHash, root);
          assert.equal(patch.rewindPoints, undefined);
          assert.equal(patch.toolRecovery, undefined);
          break;
        case "complete":
          assert.equal(patch.replyHash, evidence.replyHash);
          assert.equal(after.toolRecovery, undefined);
          assert.equal(patch.rewindPoints, evidence.rewindPoints);
      }
    });
  }
}

test("新建、派生及增量交付显式覆盖旧工具核对点，首次失败没有旧答复可复用", () => {
  const delivered = planNewPatch(actions.交付工具);
  assert.equal(phaseOfEntry(delivered).phase, WAITING_TOOL);
  assert.equal(delivered.toolRecovery, nextPoint);
  assert.equal(delivered.hostClosed, false);
  const incremental = turnEventOf({ incremental: true, keepForTool: true });
  const replacement = planReusedPatch({ ...entries[WAITING_TOOL], hostClosed: true }, { ...incremental, toolRecovery: undefined });
  assert.equal(incremental.updatePrefix, true);
  assert.equal(incremental.fullPrefix, false);
  assert.ok(Object.hasOwn(replacement, "toolRecovery"));
  assert.equal(replacement.toolRecovery, undefined);
  assert.equal(replacement.hostClosed, false);
  const cancelled = planNewPatch(actions.普通499取消);
  assert.equal(cancelled.replyHash, "");
  assert.equal(cancelled.rewindPoints, undefined);
  assert.equal(phaseOfEntry(cancelled).phase, IDLE);
  assert.equal(planNewPatch(actions.废弃), undefined);
  assert.equal(planNewPatch(actions.宿主关闭), undefined);
  assert.throws(() => planNewPatch(actions.已结算工具中断), TypeError);
  assert.throws(() => planNewPatch({ type: "unknown" }), TypeError);
});

test("已交付的超时或失效批次不能通过换代、重复中断重置原证据", () => {
  for (const point of [
    { ...checkpoint, timedOut: true }, { invalid: true }, { ...checkpoint, interrupted: { attempted: true } },
  ]) {
    const entry = { heldTool: true, toolRecovery: point };
    assert.equal(planReusedPatch(entry, actions.宿主关闭), undefined);
    assert.throws(() => planReusedPatch(entry, actions.已结算工具中断), TypeError);
  }
  for (const patch of [{ hostClosed: true }, { recoveryAttempt: true }, { toolRecovery: undefined }])
    assert.equal(planReusedPatch({ ...entries[WAITING_TOOL], ...patch }, actions.宿主关闭), undefined);
  for (const settled of [undefined, {}, { count: 0, hash: "empty" }, { count: 1, hash: "" }])
    assert.throws(() => planReusedPatch(entries[WAITING_TOOL], { ...actions.已结算工具中断, settled }), TypeError);
});

test("恢复首轮强制目录和文字，原线程仅通过中断提交推进前缀和引用", () => {
  const isolated = planNewPatch(actions.隔离恢复);
  assert.equal(phaseOfEntry(isolated).phase, RECOVERING);
  assert.equal(isolated.recoveryRootHash, root);
  assert.equal(isolated.heldTool, false);
  const resumed = turnEventOf({ incremental: true, interruptedRecovery: true });
  assert.equal(resumed.commitInterrupted, true);
  assert.equal(resumed.updatePrefix, true);
  assert.equal(resumed.fullPrefix, true);
  assert.equal(resumed.bindResponse, false);
  for (const patch of [{ recoveryRootHash: "" }, { recoveryRootHash: true }, { heldTool: true }, { toolRecovery: checkpoint }]) {
    const event = { ...actions.隔离恢复, ...patch };
    assert.throws(() => planNewPatch(event), TypeError);
    assert.throws(() => planReusedPatch(entries[WAITING_TOOL], event), TypeError);
  }
  for (const flags of [{ isolated: true }, { interruptedRecovery: true }, { keepForError: true }])
    assert.throws(() => turnEventOf({ keepForTool: true, ...flags }), TypeError);
});

test("已尝试的中断恢复再次断流，原占位和回退证据保持原样", () => {
  const point = { ...checkpoint, interrupted: { count: 3, hash: "old", attempted: true } };
  const entry = { ...previous, toolRecovery: point };
  const event = turnEventOf({ keepForError: true, interruptedRecovery: true });
  const patch = planReusedPatch(entry, event);
  assert.equal(event.commitInterrupted, false);
  assert.equal(patch.toolRecovery, point);
  assert.equal(patch.rewindPoints, entry.rewindPoints);
  assert.equal(phaseOfEntry({ ...entry, ...patch }).phase, RECOVERING);
});

test("决策对缺证据的旧记录保留中断校验，对恢复后再交付的线程保留目录限制", () => {
  const messages = [{ role: "user", content: "新问题" }];
  const input = { messages, digests: messageDigestsOf(messages), deltaInput: true, sameScope: true };
  for (const point of [checkpoint, { invalid: true }, { ...checkpoint, interrupted: { attempted: false } }]) {
    const entry = { ...previous, toolRecovery: point };
    assert.equal(hasInterruptedTurn(entry), true);
    assert.equal(decideTurn(entry, input).action, "resume_interrupted");
  }
  assert.equal(hasInterruptedTurn({ ...previous, toolRecovery: { timedOut: true } }), false);
  const waiting = { ...entries[RECOVERING], ...planReusedPatch(entries[RECOVERING], actions.交付工具) };
  assert.equal(decideTurn(waiting, input).missing, "recovery_missing");
  assert.deepEqual(decideTurn(entries[RETIRED], input), { action: "reject", reason: "retired", probe: "none", allowTrim: false });
});

test("宿主换代通过原快照往返，重新交付清除关闭标记且不落盘阶段字段", () => {
  let saved;
  const store = {
    loadAll: () => saved ? [structuredClone(saved)] : [],
    save: (accountKey, data) => { saved = structuredClone({ accountKey, ...data }); },
  };
  const first = new ConversationRegistry({ store, pid: 1001 });
  const entry = first.bind("key", {
    accountKey: "account", orgId: "org", jamId: "jam", sentCount: 1, prefixHash: checkpoint.prefixHash,
    ...planNewPatch({ ...actions.交付工具, toolRecovery: checkpoint }),
  });
  const closing = planReusedPatch(entry, actions.宿主关闭);
  first.markHeldToolsDisposed();
  assert.equal(entry.hostClosed, closing.hostClosed);
  const second = new ConversationRegistry({ store, pid: 1002, isOwnerExited: () => false });
  const restored = second.get("key");
  assert.equal(second.isHostRestartedHeld(restored), true);
  assert.equal(phaseOfEntry(restored).phase, WAITING_TOOL);
  assert.equal(phaseOfEntry(restored).hostClosed, true);
  assert.equal(second.bindIfCurrent("key", restored, planReusedPatch(restored, actions.交付工具)), true);
  assert.equal(second.isHostRestartedHeld(restored), false);
  assert.equal(phaseOfEntry(restored).hostClosed, false);
  assert.equal(saved.entries[0].ownerPid, 1002);
  assert.equal("phase" in saved.entries[0], false);
  assert.equal("hostClosed" in saved.entries[0], false);
});

test("宿主关闭统一采用 FSM 计划，注册表不会漂移或越过关闭前置条件", () => {
  const cases = [
    {},
    { hostClosed: true },
    { recoveryAttempt: "attempt" },
    { toolRecovery: { ...checkpoint, invalid: true } },
    { toolRecovery: { ...checkpoint, timedOut: true } },
    { toolRecovery: { ...checkpoint, interrupted: { attempted: false } } },
  ];
  for (const extra of cases) {
    const registry = new ConversationRegistry({ now: () => 0 });
    const entry = registry.bind("key", {
      accountKey: "account", orgId: "org", jamId: "jam", heldTool: true,
      toolRecovery: { ...checkpoint, state: "offered" }, ...extra,
    });
    const expected = planReusedPatch(structuredClone(entry), { type: "host_closed" });
    registry.markHeldToolsDisposed();
    assert.equal(entry.hostClosed, expected?.hostClosed);
    if (!expected) assert.equal(entry.hostClosed, undefined);
  }
  const idle = new ConversationRegistry({ now: () => 0 });
  const entry = idle.bind("idle", { accountKey: "account", orgId: "org", jamId: "idle-jam" });
  idle.markHeldToolsDisposed();
  assert.equal(entry.hostClosed, undefined);
});

test("迟到的工具交付不能写回已退役条目，隔离恢复误带工具须在 finish 前清理", () => {
  for (const retired of [true, false]) {
    const events = [];
    const ctx = {
      turn: { completedNormally: true }, keepForTool: true, reuseAllowed: true, reused: retired,
      entry: entries[RETIRED], key: "key", thread: { id: "candidate" }, run: {},
      conversations: { bindIfCurrent() { assert.fail("不应写回"); } },
      release: () => events.push("release"),
      transition: retired ? undefined : {
        kind: "recovered", finish() { assert.fail("不能交付"); }, fail() { events.push("fail"); },
      },
    };
    assert.throws(() => finalizeTurnThread(ctx), retired ? { kind: "invalid_request" } : TypeError);
    finalizeTurnThread(ctx);
    assert.deepEqual(events, retired ? ["release"] : ["fail", "release"]);
  }
});
