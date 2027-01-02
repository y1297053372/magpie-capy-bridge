import { CapyError } from "../domain/errors.mjs";
import { hashDigests, sentHistoryOf } from "./conversation.mjs";
import { verifiedPoints } from "./history-digest.mjs";

// 一次候选切换只持有原锁。候选创建不转移映射，成功边界是正文完成或首批工具即将交付。
// 注册表负责映射与引用的单次快照提交和失败回滚，调用方仍负责传输、订阅和原桥结算。
export function beginThreadTransition({
  kind, prompt, source, responseId, rewind, recoveryState, session, options, release,
  checkSource, hasPending, canFork, messages, digests, clientRoot, derived, historyComplete, facts,
}) {
  const { conversations } = options;
  const sourceJamId = source.jamId;
  const fork = kind !== "rotated";
  const branch = kind === "rewind" || kind === "fresh_branch";
  let settled = false;

  function fail(jamId) {
    if (settled) return;
    settled = true;
    try {
      // 创建结果不明或编号另有归属时，不能把别人的线程交给延迟清理。
      const candidate = jamId && jamId !== sourceJamId && !conversations.hasJam(jamId) ? jamId : "";
      if (branch) options.logger?.event?.(`${kind}_failed`, { created: Boolean(candidate) });
      else if (kind === "recovered") options.onJamRecoveryFailed?.(sourceJamId, candidate, session);
      else options.onJamRotationFailed?.(sourceJamId, candidate, session);
    } finally {
      release();
    }
  }

  function bind(jamId, result) {
    checkSource(source);
    if (hasPending(sourceJamId)) return;
    if (branch && !(canFork ? canFork(source) : conversations.canFork(source, rewind.point, rewind.question, responseId))) return;
    // 工具恢复只允许已占位的候选完成文字首轮。父记录保留占位，后续不能重放本批次。
    if (kind === "recovered" && (result.heldTool || source.recoveryAttempt !== hashDigests([jamId]))) return;
    const patch = {
      ...branch ? {
        recoveryRootHash: undefined, recoveryAttempt: undefined, hostClosed: undefined,
        // 前缀仍按原始消息核对。过滤过的输入不能在缺失线程时原样重建。
        filteredToolHistory: rewind?.filteredToolHistory || undefined,
      } : {},
      ...result,
      ...source.lastBatchRoot ? { lastBatchRoot: undefined } : {},
      lastRotationAt: fork ? undefined : options.clock.now(), rotationAwaitingLow: !fork,
      ...kind === "recovered" ? { recoveryRootHash: hashDigests([clientRoot]), recoveryAttempt: undefined } : {},
      derived, previousPrefixHash: derived || fork ? undefined : source.prefixHash,
      sentCount: messages.length, prefixHash: hashDigests(digests), msgDigests: digests,
      sentHistory: derived && !result.toolRecovery?.batchId ? undefined : sentHistoryOf(messages, digests, clientRoot, undefined, facts),
      rewindPoints: kind === "rewind" ? [
        ...verifiedPoints(source).filter(p => p.count < rewind.point.count),
        { ...rewind.point, question: rewind.question },
      ] : branch ? [] : undefined,
      rotationHistoryComplete: historyComplete,
    };
    const saved = conversations.replaceJamIfCurrent(source.key, source, jamId, patch, responseId, fork);
    // 兼容注册表原接口。分支返回新对象，原键轮换返回布尔值。
    if (saved) return fork ? saved : conversations.get(source.key);
  }

  function finish(jamId, { completed, abandoned, ...result }, onBound) {
    if (settled) return;
    if (abandoned || (!completed && !result.heldTool)) return fail(jamId);
    let bound;
    try {
      bound = bind(jamId, result);
      if (!bound)
        throw new CapyError("upstream_unavailable", fork
          ? "未能保存独立恢复线程，已保留原会话，请先核实执行状态"
          : "线程轮换未能绑定新会话，请检查当前会话状态");
    } catch (error) {
      fail(jamId);
      throw error;
    }
    // 持久化已完成。后置通知异常不能反过来触发候选清理或二次提交。
    settled = true;
    try {
      onBound(bound);
    } finally {
      release();
    }
    if (branch) options.logger?.event?.(`${kind}_committed`, {
      messages: messages.length, prefix: rewind.point?.count ?? 0, held: result.heldTool,
      ...kind === "fresh_branch" ? { truncated: rewind.truncated === true } : {},
    });
    else if (kind === "recovered") options.logger?.event?.("bridge_recovery_committed", {
      messages: messages.length, state: recoveryState,
    });
    else options.onJamRotated?.(sourceJamId, jamId, session);
  }

  return { kind, prompt, sourceJamId, finish, fail };
}
