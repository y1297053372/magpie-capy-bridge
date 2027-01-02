import {
  ambiguousHistoryChange, findPrefixMismatch, hashDigests, memoryPrefix, replyDigest, rewindPointOf,
} from "./conversation.mjs";
import { historyProjectionOf, openingPromptOf, validDigest, verifiedPoints } from "./history-digest.mjs";
import { hasModelSwitchInFacts, turnFactsOf } from "./turn-projection.mjs";
import { TURN_BRANCH_REASONS, hasAnsweredHistory } from "./turn-decision.mjs";
import { hasValidCompactionTail, isCompactionSummaryMessage } from "./compaction-detect.mjs";
export { isSnapshotOnly, isTurnUpdate } from "./turn-projection.mjs";

const MAX_TAIL = 16;

// 仅缓存请求自身的不可变证据。每次选支都重新读取条目，不能缓存可用性或锁的状态。
export function declaredHistory(messages, digests, canReconcile, hasToolReturn = false, facts) {
  // 保留第四参的工具回填标志。普通历史也可直接在该位置传入事实数组。
  if (Array.isArray(hasToolReturn)) {
    facts = hasToolReturn;
    hasToolReturn = false;
  }
  facts = turnFactsOf(messages, facts);
  const positions = [];
  for (let i = 0; i < digests.length; i++) if (digests[i] !== "system") positions.push(i);
  const projection = historyProjectionOf(messages, digests, facts);
  const corePositions = projection.core.map(item => item.index);
  const coreDigests = projection.core.map(item => item.digest);
  const corePrefixes = new Map();
  const memories = positions.filter(i => facts[i].memory);
  const prefixes = new Map();
  const removed = new Map();
  let start = messages.length;
  while (start > 0 && messages[start - 1].role === "user") start--;

  function offset(prior) {
    if (!prior) return -1;
    if (prior.count > positions.length) return -1;
    if (!prefixes.has(prior.count))
      prefixes.set(prior.count, hashDigests(positions.slice(0, prior.count).map(i => digests[i])));
    return prefixes.get(prior.count) === prior.hash ? positions[prior.count] ?? messages.length : -1;
  }

  // offset 仍是工具和隔离分支使用的严格边界。投影匹配不能单独授权复用或结算。
  function coreMatches(prior) {
    const count = prior?.coreCount;
    if (!validDigest(prior?.coreHash) || !validDigest(prior.coreFirst) || prior.coreFirst !== coreDigests[0]
      || !Number.isSafeInteger(count) || count <= 0 || count > prior.count || count > coreDigests.length) return false;
    if (!corePrefixes.has(count)) corePrefixes.set(count, hashDigests(coreDigests.slice(0, count)));
    return corePrefixes.get(count) === prior.coreHash;
  }

  function projectedBoundary(entry) {
    const prior = entry.sentHistory;
    if (!canReconcile || hasToolReturn || !coreMatches(prior)
      || !validDigest(prior.contextHash) || prior.contextCount + prior.coreCount !== entry.sentCount) return;
    if (prior.coreCount === corePositions.length)
      return { reason: prior.withoutMemory && !memories.length ? "memory_tail" : "snapshot_only" };
    const echo = corePositions[prior.coreCount];
    const answer = messages[echo];
    if (!entry.replyHash || answer.toolCalls?.length || answer.toolCallId || answer.name
      || replyDigest(answer) !== entry.replyHash) return { reason: "memory_reply" };
    // 记忆换位仍须保留原记忆的核对记录，核心摘要不能补证缺失或损坏的快照字段。
    if (prior.memoryCount === 1 && !validDigest(prior.withoutMemory)) return { reason: "memory_missing" };
    if ((prior.memoryCount || prior.withoutMemory) && (prior.memoryCount !== 1 || !Number.isSafeInteger(prior.memoryCoreOffset)
      || memories.length !== 1)) return { reason: "memory_tail" };
    if (memories.length > 1) return { reason: "memory_tail" };
    const memory = memories[0];
    const moved = memory !== undefined && corePositions.filter(i => i < memory).length !== prior.memoryCoreOffset;
    return { echo, next: positions.indexOf(echo) + 1, projected: true,
      ...moved && memory < echo ? { movedMemory: memory } : {} };
  }

  // 已发区间只允许撤下一条已记录的记忆。先定位答复，再解释其后的用户消息。
  function memoryBoundary(entry) {
    const prior = entry.sentHistory;
    if (!prior?.withoutMemory) return { reason: "memory_missing" };
    const count = prior.count - 1;
    if (count < 1 || count > positions.length || digests[positions[0]] !== prior.first)
      return { reason: "memory_prefix" };
    const echo = positions[count];
    if (!removed.has(count)) removed.set(count, memoryPrefix(messages, digests, echo ?? messages.length));
    if (removed.get(count) !== prior.withoutMemory) return { reason: "memory_prefix" };
    if (echo === undefined || !entry.replyHash || messages[echo].toolCalls?.length || replyDigest(messages[echo]) !== entry.replyHash)
      return { reason: "memory_reply" };
    return { echo, next: count + 1 };
  }

  // 识别答复后的单条追问（用于死桥回退）。
  function questionAtTail(from) {
    let question;
    for (let i = from; i < messages.length; i++) {
      const m = messages[i];
      if (m.toolCallId || m.toolCalls?.length) return;
      if (digests[i] === "system") continue;
      if (m.role === "user" && ["snapshot", "turn_update", "clock_reminder"].includes(facts[i].kind)) continue;
      if (question !== undefined || !facts[i].active) return;
      question = i;
    }
    return question;
  }

  function openingPromptDigestOf() {
    if (hasToolReturn || !onlyUsers || messages.some(m => m.toolCallId || m.toolCalls?.length)) return;
    const { digest, count, skipped } = openingPromptOf(messages, digests, facts);
    // 裸 UU 保留原有对账语义。多块首问须附带上下文帧才能另开分支。
    if (!count || count > MAX_TAIL || (count > 1 && !skipped.length)) return;
    for (const i of skipped) {
      const view = facts[i];
      if (view.reminder === "compaction" || !["snapshot", "turn_update", "clock_reminder"].includes(view.kind)) return;
    }
    // 兼容摘要头在普通投影里可能仍属核心，不能因夹有上下文帧而抢先另开分支。
    if (positions.length > 1 && isCompactionSummaryMessage(messages[positions[0]])) return;
    return digest;
  }

  const onlyUsers = positions.every(i => messages[i].role === "user");
  const firstQuestionDigest = openingPromptDigestOf();
  const firstTurn = Boolean(firstQuestionDigest);
  const onlySnapshots = onlyUsers && positions.every(i => facts[i].passive);
  function previousPrefix(entry, mismatch) {
    return (messages.length < entry.sentCount && mismatch?.role === "length")
      || ((firstTurn || messages.length < entry.sentCount) && entry.previousPrefixHash === hashDigests(digests));
  }

  function isDistinctOpening(entry, mismatch) {
    const prior = entry.sentHistory;
    if (!firstTurn || !prior || previousPrefix(entry, mismatch)
      || (messages.length === 1 && digests[0] === prior.first)) return false;
    // 旧快照的 first 可能是运行时上下文。缺少核心首条的印证时，首问未知。
    const priorPrompt = prior.firstPrompt ?? (prior.first === prior.coreFirst ? prior.first : undefined);
    return validDigest(priorPrompt) && firstQuestionDigest !== priorPrompt;
  }

  function independentBranch(entry, restarted, mismatch) {
    if (hasToolReturn || (entry.heldTool && (!restarted || entry.recoveryAttempt || entry.recoveryRootHash))) return;
    if (!entry.heldTool && (entry.toolRecovery || entry.recoveryAttempt || entry.recoveryRootHash)) {
      if (!isDistinctOpening(entry, mismatch)) return;
      return { kind: "fresh_branch", branchReason: TURN_BRANCH_REASONS.INDEPENDENT_OPENING,
        allowTrim: false, distinctPrompt: true };
    }
    if (firstTurn) {
      // 旧快照未保存逐条摘要，单独的原首问仍是可识别的精确截断。
      if (!restarted && (previousPrefix(entry, mismatch)
        || (messages.length === 1 && digests[0] === entry.sentHistory?.first))) return;
      const branchReason = entry.heldTool && restarted
        ? TURN_BRANCH_REASONS.HOST_RESTART_HELD : TURN_BRANCH_REASONS.INDEPENDENT_OPENING;
      return { kind: "fresh_branch", branchReason, allowTrim: branchReason === TURN_BRANCH_REASONS.HOST_RESTART_HELD };
    }
    if (!restarted || messages.length >= entry.sentCount || previousPrefix(entry, mismatch)) return;
    // 死桥只能从完整的历史答复后另起一支。不能以空答复、悬空调用或末批回填充当边界。
    const last = positions.findLast(i => messages[i].role !== "user");
    if (last === undefined || messages[last].toolCalls?.length || !replyDigest(messages[last])
      || !hasValidCompactionTail(messages, 0, facts)) return;
    const question = questionAtTail(last + 1);
    if (question === undefined) return;
    const point = rewindPointOf(entry, digests, last + 1, true);
    const count = positions.indexOf(last) + 1;
    if (verifiedPoints(entry)?.some(p => p.count === count && p.question === digests[question])) return;
    return point
      ? { kind: "rewind", branchReason: TURN_BRANCH_REASONS.REWIND, allowTrim: false,
        point, question: digests[question] }
      : { kind: "fresh_branch", branchReason: TURN_BRANCH_REASONS.HOST_RESTART_HELD, allowTrim: true };
  }

  function modelSwitchBranch(entry, mismatch) {
    if (!hasModelSwitchInFacts(facts) || !mismatch || entry.heldTool || entry.toolRecovery
      || entry.recoveryAttempt || entry.recoveryRootHash || entry.needsProbe
      || !entry.sentHistory?.count || !entry.replyHash
      || !hasAnsweredHistory(messages, facts, 0, true, entry.replyHash)) return;
    return { kind: "fresh_branch", branchReason: TURN_BRANCH_REASONS.MODEL_SWITCH, allowTrim: true };
  }

  function hostRestartBranch(entry, restarted, mismatch) {
    if (!entry.heldTool || !restarted || !mismatch || entry.recoveryAttempt || !entry.toolRecovery
      || entry.toolRecovery.invalid || entry.toolRecovery.timedOut || entry.toolRecovery.interrupted
      || !hasAnsweredHistory(messages, facts)) return;
    return { kind: "fresh_branch", branchReason: TURN_BRANCH_REASONS.HOST_RESTART_HELD, allowTrim: true };
  }

  function select(candidates, isRestarted = () => false) {
    let best;
    let tied = false;
    for (const entry of candidates) {
      if (offset(entry.sentHistory) < 0) continue;
      if (!best || entry.sentHistory.count > best.sentHistory.count) {
        best = entry;
        tied = false;
      } else if (entry.sentHistory.count === best.sentHistory.count) tied = true;
    }
    if (best) return tied ? { reason: "branch_ambiguous" } : { key: best.key };
    if (canReconcile) {
      const matches = candidates.filter(entry => {
        const boundary = projectedBoundary(entry);
        return boundary ? !boundary.reason : !memoryBoundary(entry).reason;
      });
      if (matches.length > 1) return { reason: "branch_ambiguous" };
      if (matches.length === 1) return { key: matches[0].key };
    }
    const parent = candidates.find(entry => rewindPointOf(entry, digests, start));
    if (parent) return { key: parent.key };
    const eligible = [];
    let previous = false;
    for (const entry of candidates) {
      const mismatch = findPrefixMismatch(messages, entry.msgDigests, entry.sentCount, digests);
      const restarted = isRestarted(entry);
      if (previousPrefix(entry, mismatch) && !(firstTurn && restarted)) {
        previous = true;
        continue;
      }
      const branch = independentBranch(entry, restarted, mismatch)
        ?? modelSwitchBranch(entry, mismatch)
        ?? hostRestartBranch(entry, restarted, mismatch);
      if (branch) eligible.push({ entry, branch });
    }
    // 新首问只借用同族锁。任何一支能证明这是旧输入，都不能改借另一支绕过。
    if (eligible.length && (firstTurn ? eligible.length === candidates.length : eligible.length === 1)) {
      const selected = firstTurn
        ? eligible.find(({ entry }) => !entry.heldTool && !entry.toolRecovery
          && !entry.recoveryAttempt && !entry.recoveryRootHash)?.entry ?? eligible[0].entry
        : eligible[0].entry;
      return { key: selected.key };
    }
    if (eligible.length > 1) return { reason: "branch_ambiguous" };
    if (previous) return { reason: "branch_unverified" };
    return { reason: "branch_unverified" };
  }

  function memoryTurn(entry, boundary) {
    if (entry.heldTool || entry.toolRecovery || entry.needsProbe || entry.recoveryAttempt)
      return { reason: "memory_unavailable" };
    const length = positions.length - boundary.next + Number(boundary.movedMemory !== undefined);
    if (length > MAX_TAIL) return { reason: "memory_limit" };
    const indexes = positions.slice(boundary.next);
    if (boundary.movedMemory !== undefined) indexes.unshift(boundary.movedMemory);
    const updates = [];
    let question, memory;
    for (const index of indexes) {
      const message = messages[index];
      if (message.role !== "user" || message.toolCalls?.length || message.toolCallId)
        return { reason: "memory_tail" };
      const projected = facts[index];
      if (projected.kind === "tool_image_echo" || projected.reminder === "compaction")
        return { reason: "memory_tail" };
      if (projected.memory) {
        if (memory !== undefined) return { reason: "memory_tail" };
        memory = index;
      } else if (!projected.reminder && projected.kind !== "snapshot") {
        if (question !== undefined || !projected.active) return { reason: "memory_tail" };
        question = index;
        continue;
      }
      updates.push(index);
    }
    if (question === undefined) return { reason: "memory_no_question" };
    if (memory === undefined && !boundary.projected) return { reason: "memory_tail" };
    // 共用记忆换位的原线程只读探测、上传下标和投递前复核，不允许缺失后重建。
    return { kind: "memory_shift", echo: boundary.echo, question, memory, updates, indexes,
      ...boundary.projected ? { projected: true } : {} };
  }

  function switchRequested(entry, mode) {
    const prior = entry.sentHistory;
    if (!canReconcile || mode === "off" || !prior?.first || !Number.isSafeInteger(prior.count) || prior.count < 2
      || !positions.length || digests[positions[0]] === prior.first) return false;
    return mode === "always" ? positions.length <= prior.count
      : isCompactionSummaryMessage(messages[positions[0]]);
  }

  function changed(entry, mode = "auto") {
    const projected = projectedBoundary(entry);
    if (projected) return projected.reason ? projected : memoryTurn(entry, projected);
    // 摘要换文案不能掩盖原答复之前的等长核心改写，尤其不能因此进入自动压缩切换。
    const prior = entry.sentHistory;
    if (prior?.coreCount && !coreMatches(prior) && entry.replyHash
      && replyDigest(messages[corePositions[prior.coreCount]]) === entry.replyHash)
      return { reason: prior.withoutMemory ? "memory_prefix" : "history_mismatch" };
    const boundary = canReconcile ? memoryBoundary(entry) : undefined;
    if (boundary && !boundary.reason) return memoryTurn(entry, boundary);
    const point = rewindPointOf(entry, digests, start);
    // 完整短历史不丢弃任何消息，先于只取末尾用户段的普通对账处理。
    if (!point && switchRequested(entry, mode)) {
      if (entry.heldTool || entry.toolRecovery || entry.recoveryAttempt || entry.recoveryRootHash)
        return { reason: "tool_history" };
      // 旧记忆消失且原答复紧跟替换后的首条消息，无法核对答复对应的原问题。
      if (entry.sentHistory.withoutMemory && entry.replyHash && replyDigest(messages[positions[1]]) === entry.replyHash
        && !memories.length)
        return { reason: "memory_prefix" };
      if (!hasValidCompactionTail(messages, 0, facts)) return { reason: "compaction_tail" };
      return { kind: "compacted" };
    }
    const length = messages.length - start;
    if (length < 1 || length > MAX_TAIL) return { reason: "tail_limit" };
    if (!facts.slice(start).some(fact => fact.active)) return { reason: "snapshot_only" };
    if (!ambiguousHistoryChange(entry, messages, digests, start)) {
      // 全 user 尾段整段投递。含用户或工具的旧段已由 ambiguousHistoryChange 核对 tailHash。
      // 只有单独的助手回声没有该证据，须与上次实际答复逐条核对，不能跳过任意助手正文。
      if (prior?.coreHash && !point && start > 0) {
        const before = positions.filter(i => i < start);
        if (before.length && before.every(i => messages[i].role === "assistant" && !messages[i].toolCalls?.length)
          && (before.length !== 1 || !entry.replyHash || replyDigest(messages[before[0]]) !== entry.replyHash))
          return { reason: "history_mismatch" };
      }
      if (!point) return { kind: "reconciled", start, length };
    }
    if (point) {
      if (!facts[start].active) return { reason: "no_question" };
      return { kind: "rewind", point, question: digests[start] };
    }
    if (boundary && memories.at(-1) >= start) return { reason: boundary.reason };
    return { reason: verifiedPoints(entry)?.length ? "rewind_mismatch" : "no_rewind_points" };
  }
  // 问题可能排在更新之后。重复请求不能触发普通模式下的“只重发最后一条”。
  function repeatsMemoryTurn(entry) {
    if (!entry.sentHistory?.withoutMemory || !entry.replyHash || entry.heldTool) return false;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (digests[i] === "system") continue;
      if (messages[i].role !== "user") break;
      if (facts[i].memory) return true;
    }
    return false;
  }
  return {
    facts, canReconcile, offset, coreMatches, projectedBoundary, memoryBoundary, select, changed, repeatsMemoryTurn,
    independentBranch, isDistinctOpening, previousPrefix, firstTurn, onlySnapshots,
  };
}
