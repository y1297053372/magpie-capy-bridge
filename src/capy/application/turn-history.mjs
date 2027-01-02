import {
  ambiguousHistoryChange, findPrefixMismatch, hashDigests, memoryPrefix, replyDigest, rewindPointOf,
} from "./conversation.mjs";
import { historyProjectionOf, validDigest, verifiedPoints } from "./history-digest.mjs";
import { inspectMessage, isPassiveUser, isRuntimeMemory, isUserPrompt } from "./turn-projection.mjs";
import { hasValidCompactionTail } from "./compaction-detect.mjs";
export { isSnapshotOnly, isTurnUpdate } from "./turn-projection.mjs";

const MAX_TAIL = 16;

// 仅缓存请求自身的不可变证据。每次选支都重新读取条目，不能缓存可用性或锁的状态。
export function declaredHistory(messages, digests, canReconcile, hasToolReturn = false) {
  const positions = [];
  for (let i = 0; i < digests.length; i++) if (digests[i] !== "system") positions.push(i);
  const projection = historyProjectionOf(messages, digests);
  const corePositions = projection.core.map(item => item.index);
  const coreDigests = projection.core.map(item => item.digest);
  const corePrefixes = new Map();
  const memories = positions.filter(i => isRuntimeMemory(messages[i]));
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

  // 识别答复后的单条追问（用于死桥回退），以及零 assistant/tool/摘要的首轮提问指纹。
  // 首轮全 user 请求中，客户端或插件附带的独立 <system-reminder> 与额外上下文 user 块不阻断首轮判定，
  // 所有非提醒真实 user 块合算为统一首轮指纹，确保同首轮重试仍被识别而新对话可正常建支。
  function questionAtTail(from) {
    let question;
    for (let i = from; i < messages.length; i++) {
      const m = messages[i];
      if (m.toolCallId || m.toolCalls?.length) return;
      if (digests[i] === "system") continue;
      if (m.role === "user" && ["snapshot", "turn_update", "clock_reminder"].includes(inspectMessage(m).kind)) continue;
      if (question !== undefined || !isUserPrompt(m)) return;
      question = i;
    }
    return question;
  }

  function openingPromptDigestOf() {
    if (hasToolReturn || !onlyUsers) return "";
    const prompts = [];
    let hasContextFrame = false;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.toolCallId || m.toolCalls?.length) return "";
      if (digests[i] === "system") continue;
      const view = inspectMessage(m);
      if (view.reminder === "compaction") return "";
      if (m.role === "user" && ["snapshot", "turn_update", "clock_reminder"].includes(view.kind)) {
        hasContextFrame = true;
        continue;
      }
      // 摘要、图片回声或空白等非真实提问一律退出首轮判定，确保「压缩摘要 + 提问」继续走压缩切换。
      if (!isUserPrompt(m)) return "";
      prompts.push(digests[i]);
      if (prompts.length > MAX_TAIL) return "";
    }
    if (prompts.length === 1) return prompts[0];
    // 裸 UU（无任何上下文帧）保持原有历史整理/对账语义；
    // 携带系统提醒/运行时上下文帧的全 user 首轮中若含额外插件 user 块，合算为统一首轮指纹。
    if (prompts.length > 1 && hasContextFrame) return hashDigests(prompts);
    return "";
  }

  const onlyUsers = positions.every(i => messages[i].role === "user");
  const firstQuestionDigest = openingPromptDigestOf();
  const firstTurn = Boolean(firstQuestionDigest);
  const onlySnapshots = onlyUsers && positions.every(i => isPassiveUser(messages[i]));
  function previousPrefix(entry, mismatch) {
    return (messages.length < entry.sentCount && mismatch?.role === "length")
      || ((firstTurn || messages.length < entry.sentCount) && entry.previousPrefixHash === hashDigests(digests));
  }

  function isDistinctOpening(entry, mismatch) {
    if (!firstTurn || hasToolReturn || !Boolean(firstQuestionDigest)
      || previousPrefix(entry, mismatch)
      || (messages.length === 1 && digests[0] === entry.sentHistory?.first)) return false;
    const priorPrompt = entry.sentHistory?.firstPrompt ?? entry.sentHistory?.first;
    return Boolean(priorPrompt) && firstQuestionDigest !== priorPrompt;
  }

  function independentBranch(entry, restarted, mismatch) {
    if (hasToolReturn || (entry.heldTool && (!restarted || entry.recoveryAttempt || entry.recoveryRootHash))) return;
    if (!entry.heldTool && (entry.toolRecovery || entry.recoveryAttempt || entry.recoveryRootHash)) {
      if (!isDistinctOpening(entry, mismatch)) return;
      return { kind: "fresh_branch", distinctPrompt: true };
    }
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
    for (const entry of candidates) {
      const mismatch = findPrefixMismatch(messages, entry.msgDigests, entry.sentCount, digests);
      const restarted = isRestarted(entry);
      if (previousPrefix(entry, mismatch) && !(firstTurn && restarted)) return { reason: "branch_unverified" };
      if (independentBranch(entry, restarted, mismatch)) eligible.push(entry);
    }
    // 新首问只借用同族锁。任何一支能证明这是旧输入，都不能改借另一支绕过。
    if (eligible.length && (firstTurn ? eligible.length === candidates.length : eligible.length === 1)) {
      const selected = firstTurn
        ? eligible.find(entry => !entry.heldTool && !entry.toolRecovery
          && !entry.recoveryAttempt && !entry.recoveryRootHash) ?? eligible[0]
        : eligible[0];
      return { key: selected.key };
    }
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
      const projected = inspectMessage(message, messages[index - 1]);
      if (projected.kind === "tool_image_echo" || projected.reminder === "compaction")
        return { reason: "memory_tail" };
      if (projected.memory) {
        if (memory !== undefined) return { reason: "memory_tail" };
        memory = index;
      } else if (!projected.reminder && projected.kind !== "snapshot") {
        if (question !== undefined || !isUserPrompt(message)) return { reason: "memory_tail" };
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
      : inspectMessage(messages[positions[0]]).reminder === "compaction";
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
        && !positions.some(i => isRuntimeMemory(messages[i])))
        return { reason: "memory_prefix" };
      if (!hasValidCompactionTail(messages)) return { reason: "compaction_tail" };
      return { kind: "compacted" };
    }
    const length = messages.length - start;
    if (length < 1 || length > MAX_TAIL) return { reason: "tail_limit" };
    const tail = messages.slice(start);
    if (!tail.some(isUserPrompt)) return { reason: "snapshot_only" };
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
      if (!isUserPrompt(tail[0])) return { reason: "no_question" };
      return { kind: "rewind", point, question: digests[start] };
    }
    if (boundary && tail.some(isRuntimeMemory)) return { reason: boundary.reason };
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
  return {
    canReconcile, offset, coreMatches, projectedBoundary, memoryBoundary, select, changed, repeatsMemoryTurn,
    independentBranch, isDistinctOpening, previousPrefix, firstTurn, onlySnapshots,
  };
}
