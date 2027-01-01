import {
  ambiguousHistoryChange, findPrefixMismatch, hashDigests, memoryPrefix, replyDigest, rewindPointOf,
} from "./conversation.mjs";
import { verifiedPoints } from "./history-digest.mjs";
import { inspectMessage, isRuntimeMemory } from "./turn-projection.mjs";
import { hasValidCompactionTail, isCompactionSummaryMessage } from "./compaction-detect.mjs";
export { isSnapshotOnly, isTurnUpdate } from "./turn-projection.mjs";

const MAX_TAIL = 16;

// 仅缓存请求自身的不可变证据。每次选支都重新读取条目，不能缓存可用性或锁的状态。
export function declaredHistory(messages, digests, canReconcile, hasToolReturn = false) {
  const positions = [];
  for (let i = 0; i < digests.length; i++) if (digests[i] !== "system") positions.push(i);
  const prefixes = new Map();
  const removed = new Map();
  let start = messages.length;
  while (start > 0 && messages[start - 1].role === "user") start--;

  function offset(prior) {
    if (!prior || prior.count > positions.length) return -1;
    if (!prefixes.has(prior.count))
      prefixes.set(prior.count, hashDigests(positions.slice(0, prior.count).map(i => digests[i])));
    return prefixes.get(prior.count) === prior.hash ? positions[prior.count] ?? messages.length : -1;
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

  // 只识别一次明确提问。两条普通 user 仍走历史整理，压缩摘要也不能当作新首问。
  function questionAtTail(from) {
    let question;
    for (let i = from; i < messages.length; i++) {
      const m = messages[i];
      if (m.toolCallId || m.toolCalls?.length) return;
      if (digests[i] === "system") continue;
      if (m.role !== "user" || isCompactionSummaryMessage(m)) return;
      const view = inspectMessage(m);
      if (view.kind === "tool_image_echo") return;
      if (view.kind !== "core" || view.snapshotOnly) continue;
      if (question !== undefined) return;
      question = i;
    }
    return question;
  }

  const onlyUsers = positions.every(i => messages[i].role === "user");
  const firstTurn = !hasToolReturn && onlyUsers && questionAtTail(0) !== undefined;
  const onlySnapshots = onlyUsers && positions.every(i => {
    const view = inspectMessage(messages[i]);
    return view.kind !== "core" || view.snapshotOnly;
  });
  function previousPrefix(entry, mismatch) {
    return (messages.length < entry.sentCount && mismatch?.role === "length")
      || ((firstTurn || messages.length < entry.sentCount) && entry.previousPrefixHash === hashDigests(digests));
  }

  function independentBranch(entry, restarted, mismatch) {
    if (hasToolReturn || entry.recoveryAttempt || entry.recoveryRootHash
      || ((entry.heldTool || entry.toolRecovery) && !restarted)) return;
    if (firstTurn) {
      // 旧快照未保存逐条摘要，单独的原首问仍是可识别的精确截断。
      if (!restarted && (previousPrefix(entry, mismatch)
        || (messages.length === 1 && digests[0] === entry.sentHistory?.first))) return;
      return { kind: "fresh_branch" };
    }
    if (!restarted || messages.length >= entry.sentCount || previousPrefix(entry, mismatch)) return;
    // 死桥只能从完整的历史答复后另起一支。不能以空答复、悬空调用或末批回填充当边界。
    const last = positions.findLast(i => messages[i].role !== "user");
    if (last === undefined || messages[last].toolCalls?.length || !replyDigest(messages[last])
      || !hasValidCompactionTail(messages)) return;
    const question = questionAtTail(last + 1);
    if (question === undefined) return;
    const point = rewindPointOf(entry, digests, last + 1, true);
    const count = positions.indexOf(last) + 1;
    if (verifiedPoints(entry)?.some(p => p.count === count && p.question === digests[question])) return;
    return point ? { kind: "rewind", point, question: digests[question] } : { kind: "fresh_branch" };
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
      const matches = candidates.filter(entry => !memoryBoundary(entry).reason);
      if (matches.length > 1) return { reason: "branch_ambiguous" };
      if (matches.length === 1) return { key: matches[0].key };
    }
    const parent = candidates.find(entry => rewindPointOf(entry, digests, start));
    if (parent) return { key: parent.key };
    const eligible = [];
    for (const entry of candidates) {
      const mismatch = findPrefixMismatch(messages, entry.msgDigests, entry.sentCount, digests);
      const restarted = isRestarted(entry);
      if (previousPrefix(entry, mismatch) && !(firstTurn && restarted)) return { reason: "branch_unverified" };
      if (independentBranch(entry, restarted, mismatch)) eligible.push(entry);
    }
    // 新首问只借用同族锁。任何一支能证明这是旧输入，都不能改借另一支绕过。
    if (eligible.length && (firstTurn ? eligible.length === candidates.length : eligible.length === 1))
      return { key: eligible[0].key };
    return { reason: "branch_unverified" };
  }

  function memoryTurn(entry, boundary) {
    if (entry.heldTool || entry.toolRecovery || entry.needsProbe || entry.recoveryAttempt)
      return { reason: "memory_unavailable" };
    const length = positions.length - boundary.next;
    if (length > MAX_TAIL) return { reason: "memory_limit" };
    const indexes = positions.slice(boundary.next);
    const updates = [];
    let question, memory;
    for (const index of indexes) {
      const message = messages[index];
      if (message.role !== "user" || message.toolCalls?.length || message.toolCallId)
        return { reason: "memory_tail" };
      const projected = inspectMessage(message);
      if (projected.memory) {
        if (memory !== undefined) return { reason: "memory_tail" };
        memory = index;
      } else if (!projected.reminder && projected.kind !== "snapshot") {
        if (question !== undefined || projected.snapshotOnly) return { reason: "memory_tail" };
        question = index;
        continue;
      }
      updates.push(index);
    }
    if (question === undefined) return { reason: "memory_no_question" };
    if (memory === undefined) return { reason: "memory_tail" };
    return { kind: "memory_shift", echo: boundary.echo, question, memory, updates, indexes };
  }

  function switchRequested(entry, mode) {
    const prior = entry.sentHistory;
    if (!canReconcile || mode === "off" || !prior?.first || !Number.isSafeInteger(prior.count) || prior.count < 2
      || !positions.length || digests[positions[0]] === prior.first) return false;
    return mode === "always" ? positions.length <= prior.count : isCompactionSummaryMessage(messages[positions[0]]);
  }

  function changed(entry, mode = "auto") {
    const boundary = canReconcile ? memoryBoundary(entry) : undefined;
    if (boundary && !boundary.reason) return memoryTurn(entry, boundary);
    const point = rewindPointOf(entry, digests, start);
    // 完整短历史不丢弃任何消息，先于只取末尾用户段的普通对账处理。
    if (!point && switchRequested(entry, mode)) {
      if (entry.heldTool || entry.toolRecovery || entry.recoveryAttempt || entry.recoveryRootHash)
        return { reason: "tool_history" };
      // 旧记忆消失且原答复紧跟替换后的首条消息，无法核对答复对应的原问题。
      if (entry.sentHistory.withoutMemory && entry.replyHash && replyDigest(messages[positions[1]]) === entry.replyHash
        && !positions.some(i => isRuntimeMemory(messages[i])))
        return { reason: "memory_prefix" };
      if (!hasValidCompactionTail(messages)) return { reason: "compaction_tail" };
      return { kind: "compacted" };
    }
    const length = messages.length - start;
    if (length < 1 || length > MAX_TAIL) return { reason: "tail_limit" };
    const tail = messages.slice(start).map(inspectMessage);
    if (tail.every(item => item.turnUpdate || item.kind === "snapshot")) return { reason: "snapshot_only" };
    if (!ambiguousHistoryChange(entry, messages, digests, start)) return { kind: "reconciled", start, length };
    if (point) {
      if (tail[0].turnUpdate) return { reason: "no_question" };
      return { kind: "rewind", point, question: digests[start] };
    }
    if (boundary && tail.some(item => item.memory)) return { reason: boundary.reason };
    return { reason: verifiedPoints(entry)?.length ? "rewind_mismatch" : "no_rewind_points" };
  }
  // 问题可能排在更新之后。重复请求不能触发普通模式下的“只重发最后一条”。
  function repeatsMemoryTurn(entry) {
    if (!entry.sentHistory?.withoutMemory || !entry.replyHash || entry.heldTool) return false;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (digests[i] === "system") continue;
      if (messages[i].role !== "user") break;
      if (isRuntimeMemory(messages[i])) return true;
    }
    return false;
  }
  return { canReconcile, offset, memoryBoundary, select, changed, repeatsMemoryTurn, independentBranch, previousPrefix, firstTurn, onlySnapshots };
}
