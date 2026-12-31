import {
  ambiguousHistoryChange, hashDigests, memoryPrefix, replyDigest, rewindPointOf,
} from "./conversation.mjs";
import { inspectMessage, isRuntimeMemory } from "./turn-projection.mjs";
import { hasValidCompactionTail, isCompactionSummaryMessage } from "./compaction-detect.mjs";
export { isSnapshotOnly, isTurnUpdate } from "./turn-projection.mjs";

const MAX_TAIL = 16;

// 仅缓存请求自身的不可变证据。每次选支都重新读取条目，不能缓存可用性或锁的状态。
export function declaredHistory(messages, digests, canReconcile) {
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

  function select(candidates) {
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
    return parent ? { key: parent.key } : { reason: "branch_unverified" };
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
      } else if (!projected.reminder) {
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
    if (tail.every(item => item.turnUpdate)) return { reason: "snapshot_only" };
    if (!ambiguousHistoryChange(entry, messages, digests, start)) return { kind: "reconciled", start, length };
    if (point) {
      if (tail[0].turnUpdate) return { reason: "no_question" };
      return { kind: "rewind", point, question: digests[start] };
    }
    if (boundary && tail.some(item => item.memory)) return { reason: boundary.reason };
    return { reason: entry.rewindPoints?.length ? "rewind_mismatch" : "no_rewind_points" };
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
  return { canReconcile, offset, select, changed, repeatsMemoryTurn };
}
