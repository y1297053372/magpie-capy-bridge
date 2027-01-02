import { phaseOfEntry, THREAD_PHASE } from "../domain/thread-fsm.mjs";
import { findPrefixMismatch, hashDigests, replyDigest, shiftedHistoryOffset } from "./conversation.mjs";
import { isPassiveUser, isSnapshotOnly, isSystemRole, isTurnUpdate, turnFactsOf } from "./turn-projection.mjs";

const STALE_PROBE_MS = 300_000;

export const TURN_BRANCH_REASONS = Object.freeze({
  INDEPENDENT_OPENING: "independent_opening",
  HOST_RESTART_HELD: "host_restart_held",
  MODEL_SWITCH: "model_switch",
  REWIND: "rewind",
});

const BRANCHABLE_MISMATCHES = new Set([
  "memory_reply", "memory_prefix", "history_mismatch", "rewind_mismatch", "no_rewind_points",
]);

function cloneAndFreeze(value, seen = new WeakMap()) {
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  const copy = Array.isArray(value) ? [] : {};
  seen.set(value, copy);
  for (const [key, child] of Object.entries(value)) copy[key] = cloneAndFreeze(child, seen);
  return Object.freeze(copy);
}

export function freezeTurnPlan(plan) {
  const value = { allowTrim: false, ...plan };
  return cloneAndFreeze(value);
}

export function withTurnPlan(plan, changes = {}) {
  return freezeTurnPlan({ ...plan, ...changes });
}

export function needsReuseProbe(entry, now) {
  return entry.needsProbe === true || now - entry.lastUsed > STALE_PROBE_MS;
}

export function hasInterruptedTurn(entry) {
  return phaseOfEntry(entry).requiresInterruptedCheck;
}

// 只认答复后的真实问题。模型切换通知是策略证据，不能单独构成问题。
export function hasAnsweredHistory(messages, facts, start = 0, requireNotice = false, replyHash) {
  let question = false, notice = false;
  for (let i = messages.length - 1; i >= start; i--) {
    const m = messages[i];
    if (m.role === "assistant" || m.role === "tool") {
      if (!question || (requireNotice && !notice) || m.role !== "assistant" || m.name
        || m.toolCalls?.length || m.toolCallId || !replyDigest(m)
        || (replyHash && replyDigest(m) !== replyHash)) return false;
      return facts.some((fact, index) => index < i && fact.active);
    }
    if (facts[i].modelSwitch) notice = true;
    else if (facts[i].active) question = true;
  }
  return false;
}

// 仅略过普通答复回声。调用、回填和合成图片仍按各自路径处理。
export function isContextOnly(messages, start = 0, isUpdate = isSnapshotOnly, facts) {
  const field = isUpdate === isSnapshotOnly ? "snapshotOnly" : isUpdate === isTurnUpdate ? "turnUpdate"
    : isUpdate === isPassiveUser ? "passive" : undefined;
  const input = field && turnFactsOf(messages, facts);
  let found = false;
  for (let i = start; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "assistant" && !message.toolCalls?.length) continue;
    if (isSystemRole(message.role) || (message.role === "user"
      && (field ? input[i][field] : isUpdate(message, i, messages)))) {
      found = true;
      continue;
    }
    return false;
  }
  return found;
}

// 新建或未命中复用映射时，若最后一条普通助手答复之后仅剩时钟、后台通知、记忆或快照等被动消息，
// 同样没有本轮实际用户问题，不能静默新建线程。
export function hasPassiveOnlyTail(messages, facts) {
  if (!Array.isArray(messages) || !messages.length) return false;
  const input = turnFactsOf(messages, facts);
  let hasUserTail = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isSystemRole(message.role)) continue;
    if (message.role === "user" && !message.toolCallId && !message.toolCalls?.length) {
      if (!input[i].passive) return false;
      hasUserTail = true;
      continue;
    }
    return hasUserTail && message.role === "assistant" && !message.toolCalls?.length;
  }
  return false;
}

const reject = reason => ({ action: "reject", reason, probe: "none" });

// 非引用请求共用一次前缀核对。工具回声、增量和派生历史不能借用普通全历史的换位依据。
function prefixOf(entry, state, { messages, digests, history, derived, deltaInput, toolReturn }) {
  const end = messages.length;
  let offset = derived ? derived.offset(entry) : entry.sentCount;
  if (derived && offset < 0) return reject("derived_changed");
  const raw = hashDigests(digests.slice(0, entry.sentCount)) === entry.prefixHash;
  let matched = Boolean(derived) || raw;
  if (!matched && (!deltaInput || toolReturn) && entry.sentHistory) {
    const shifted = history ? history.offset(entry.sentHistory) : shiftedHistoryOffset(digests, entry.sentHistory);
    if (shifted === end) return reject(toolReturn && !toolReturn.userTail ? "repeated_tool" : "system_only");
    if (shifted >= 0) {
      offset = shifted;
      matched = true;
    }
  }
  const repeated = !deltaInput && end > 0 && end === offset && matched;
  if (repeated) {
    if (toolReturn) return reject("repeated_tool");
    if (entry.forkOf || state.rootBound || history?.repeatsMemoryTurn(entry)
      || (history && entry.sentHistory?.coreHash && entry.replyHash && !entry.heldTool && !entry.toolRecovery))
      return reject("repeated_input");
    if (derived && isSystemRole(messages.at(-1)?.role)) return reject("system_only");
  }
  return { matched, raw, offset, repeated };
}

function changedTurn(entry, state, input, invalid) {
  const { messages, history, sameScope, toolReturn } = input;
  if (toolReturn) {
    if (!sameScope || invalid.prefixMatch || !entry.sentCount || !entry.prefixHash)
      return reject("unconfirmed_tool");
    // 只有原桥和恢复路径能核实批次、目录与设备，不能在这里授权创建或结算。
    return { action: "recover_tools", probe: "read_only" };
  }
  if (sameScope && history && !input.deltaInput && !input.derived) {
    const projected = history.projectedBoundary?.(entry);
    if (projected?.reason) return reject(projected.reason);
    if (projected && (entry.heldTool || entry.toolRecovery || entry.recoveryAttempt))
      return reject("tool_history");
    // 已选中的隔离子支也绑定目录。仅在严格撤下旧记忆后仍能核对同一答复时允许换位。
    if (projected && entry.recoveryRootHash
      && (!input.isolated || history.memoryBoundary(entry).echo !== projected.echo))
      return reject("tool_history");
    const branch = history.independentBranch(entry, input.restarted, invalid.mismatch);
    if (branch) return { ...branch, action: "fork", start: 0, probe: "none", missing: "reject" };
    if (history.previousPrefix(entry, invalid.mismatch)) return reject("previous_prefix");
    if (history.onlySnapshots) return reject("snapshot_only");
    if (history.firstTurn && (entry.toolRecovery || entry.recoveryAttempt || entry.recoveryRootHash))
      return reject("tool_history");
    if (entry.heldTool && (history.firstTurn || messages.length < entry.sentCount || input.restarted))
      return reject("tool_history");
  }
  if (!sameScope || !history?.canReconcile)
    return state.rootBound ? reject("tool_history") : { action: "replace", probe: "none", start: 0 };
  const change = history.changed(entry, input.compactionSwitchMode);
  if (change.reason) return reject(change.reason);
  if (change.kind === "rewind")
    return { ...change, action: "fork", start: 0, probe: "read_only", missing: "reject" };
  if (change.kind === "memory_shift")
    return { ...change, action: "reuse", start: change.indexes[0], probe: "read_only", missing: "reject" };
  if (change.kind === "compacted")
    return { ...change, action: "compact_switch", start: 0, probe: "read_only", missing: "replace" };
  return { ...change, action: "reuse", probe: "standard", missing: state.rootBound ? "tool_history" : "replace" };
}

function mismatchKindOf(entry, plan) {
  if (plan.action === "reject" && BRANCHABLE_MISMATCHES.has(plan.reason)) return "history_changed";
  if (plan.action === "reject" && plan.reason === "tool_history" && entry?.heldTool)
    return "held_tool_history";
}

function normalizePlan(entry, plan) {
  const branchReason = plan.branchReason
    ?? (plan.kind === "rewind" ? TURN_BRANCH_REASONS.REWIND : undefined);
  return freezeTurnPlan({
    ...plan,
    ...(mismatchKindOf(entry, plan) ? { mismatchKind: mismatchKindOf(entry, plan) } : {}),
    ...(branchReason ? { branchReason } : {}),
    allowTrim: plan.allowTrim === true,
  });
}

function policyCanBranch(entry, plan, policy) {
  if (!policy?.branchReason || policy.enabled === false || policy.eligible === false) return false;
  switch (policy.branchReason) {
    case TURN_BRANCH_REASONS.MODEL_SWITCH:
      return !entry?.heldTool && plan.action === "reject" && plan.mismatchKind === "history_changed";
    case TURN_BRANCH_REASONS.HOST_RESTART_HELD:
      return entry?.heldTool === true && (
        (plan.action === "reuse" && ["matched", "system_shift"].includes(plan.kind))
        || (plan.action === "reject" && ["history_changed", "held_tool_history"].includes(plan.mismatchKind))
      );
    case TURN_BRANCH_REASONS.INDEPENDENT_OPENING:
    case TURN_BRANCH_REASONS.REWIND:
      return plan.action === "fork";
    default:
      return false;
  }
}

export function applyBranchPolicy(plan, policy) {
  if (!policyCanBranch(policy?.entry, plan, policy)) return freezeTurnPlan(plan);
  return freezeTurnPlan({
    ...plan,
    action: "fork",
    kind: "fresh_branch",
    start: 0,
    probe: "none",
    missing: "reject",
    branchReason: policy.branchReason,
    allowTrim: policy.allowTrim === true,
  });
}

// 在选支和取锁之后使用当前条目。只读请求证据，不接触注册表、设备、文件、时钟或网络。
// start 到输入末尾是原始增量（含答复回声）。非连续时 indexes 指定投递和上传共用的下标。
// 结算和中断优先于普通追问。after_return 要等原桥核对和设备准备后再决定是否探测。
function decideTurnUnfrozen(entry, input) {
  const { messages, digests, history, derived, sameScope, deltaInput, toolReturn, now } = input;
  const state = phaseOfEntry(entry);
  if (state.phase === THREAD_PHASE.RETIRED) return reject("retired");
  const facts = turnFactsOf(messages, input.facts ?? history?.facts);
  if (!entry?.jamId) {
    if (toolReturn) return reject("unconfirmed_tool");
    if ((history && isContextOnly(messages, 0, isTurnUpdate, facts)) || isContextOnly(messages, 0, isPassiveUser, facts)
      || hasPassiveOnlyTail(messages, facts))
      return reject("snapshot_only");
    return { action: "create", start: 0, probe: "none" };
  }
  const prefix = prefixOf(entry, state, input);
  if (prefix.action === "reject") return prefix;
  if (state.requiresInterruptedCheck) {
    if (sameScope && history && !deltaInput && !derived && !toolReturn) {
      const mismatch = findPrefixMismatch(messages, entry.msgDigests, entry.sentCount, digests);
      const branch = history.independentBranch(entry, input.restarted, mismatch);
      if (branch?.kind === "fresh_branch" && branch.distinctPrompt === true) {
        return {
          ...branch, action: "fork", start: 0, probe: "none", missing: "reject",
          invalid: {
            reason: messages.length < entry.sentCount ? "shorter_than_sent"
              : messages.length === entry.sentCount ? "same_length_unmatched" : "prefix_changed",
            prefixMatch: false, mismatch,
          },
        };
      }
    }
    return { action: "resume_interrupted", kind: "after_tool_error", probe: "read_only", missing: "reject" };
  }
  const { matched, raw, offset, repeated } = prefix;
  if (sameScope && history && !deltaInput && !derived && !toolReturn && !entry.heldTool && !entry.toolRecovery) {
    const prior = entry.sentHistory;
    if (prior?.coreHash && matched && !history.coreMatches(prior)) return reject("history_mismatch");
    if (prior?.coreHash && (matched || history.coreMatches(prior)) && prior.toolChoiceHash !== digests.toolChoiceHash)
      return reject("tool_history");
    if (matched && !repeated && offset > 0 && entry.replyHash) {
      // 追加用户段可以省略答复。若带了回声，则不允许在它之前插入新的核心消息。
      let firstCore = -1, insertedContext = false;
      for (let i = offset; i < messages.length; i++) {
        const m = messages[i];
        if (facts[i].kind !== "core") {
          if (facts[i].kind !== "system") insertedContext = true;
          continue;
        }
        if (firstCore < 0) firstCore = i;
        if (m.role === "assistant") {
          if (i !== firstCore || m.toolCallId || m.name || replyDigest(m) !== entry.replyHash)
            return reject("memory_reply");
          if (insertedContext && history.projectedBoundary?.(entry)) {
            // 旧前缀原样保留、在答复前增插上下文，也必须走只读换位核验。
            return changedTurn(entry, state, input, { prefixMatch: true });
          }
        }
      }
    }
  }
  if (!sameScope || !(deltaInput || repeated || (messages.length > offset && matched))) {
    if (derived) return reject("derived_scope");
    const reason = !deltaInput && !repeated && messages.length <= entry.sentCount
      ? (messages.length < entry.sentCount ? "shorter_than_sent" : "same_length_unmatched")
      : (matched ? "metadata_mismatch" : "prefix_changed");
    const mismatch = matched ? null : findPrefixMismatch(messages, entry.msgDigests, entry.sentCount, digests);
    const invalid = { reason, prefixMatch: matched, mismatch };
    return { ...changedTurn(entry, state, input, invalid), invalid };
  }
  const includesPrefix = matched && messages.length > offset && (toolReturn
    || (deltaInput && offset > 0 && entry.replyHash && replyDigest(messages[offset]) === entry.replyHash));
  const start = deltaInput && !includesPrefix ? 0 : repeated ? messages.length - 1 : offset;
  const update = history && !toolReturn && state.phase !== THREAD_PHASE.WAITING_TOOL ? isTurnUpdate : isSnapshotOnly;
  if (isContextOnly(messages, start, update, facts)) return reject("snapshot_only");
  const kind = repeated ? "repeated" : deltaInput ? "incremental" : !offset ? "retry"
    : raw && offset === entry.sentCount ? "matched" : "system_shift";
  return {
    action: "reuse", kind, start,
    probe: toolReturn ? "after_return" : needsReuseProbe(entry, now) ? "standard" : "none",
    missing: state.rootBound ? "recovery_missing" : "replace",
  };
}

export function planTurnWithBranchPolicy(entry, input) {
  const base = normalizePlan(entry, decideTurnUnfrozen(entry, input));
  const policy = input?.branchPolicy;
  return policy ? applyBranchPolicy(base, { ...policy, entry }) : base;
}

export function decideTurn(entry, input) {
  return planTurnWithBranchPolicy(entry, { ...input, branchPolicy: undefined });
}
