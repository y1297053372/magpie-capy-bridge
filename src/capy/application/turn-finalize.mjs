import { CapyError } from "../domain/errors.mjs";
import { phaseOfEntry, planNewPatch, planReusedPatch, THREAD_PHASE, turnEventOf } from "../domain/thread-fsm.mjs";
import { advanceRewindPoints, hashDigests, replyDigest, sentHistoryOf } from "./conversation.mjs";
import { shiftedRewindPoints } from "./history-digest.mjs";
import { rememberOffer, settledHistory } from "./tool-recovery.mjs";
import { stripMessageUserEnvelopes } from "./tool-sniff.mjs";

function rewindPointsOf({
  declaredScope, incremental, derived, entry, reused, historyKind, messages, inputDigests,
  deltaMessages, returnBatch, timedOutRecovery,
}) {
  if (!declaredScope || incremental || derived) return;
  if (!entry || !reused) return [];
  if (historyKind !== "matched" && historyKind !== "system_shift") return;
  return advanceRewindPoints(entry, messages, inputDigests(),
    messages.length - deltaMessages.length, Boolean(returnBatch || timedOutRecovery));
}

function toolCheckpoint({
  calls, declaredScope, incremental, toolBridgeHub, thread, bridgeClientRoot, messages, inputDigests,
}) {
  if (!calls?.length || calls.length > 128 || !declaredScope || incremental) return;
  return {
    batchHash: hashDigests(calls.map(call => call.id).sort()),
    rootHash: hashDigests([toolBridgeHub.contextOf(thread.id)?.clientRoot ?? bridgeClientRoot]),
    timedOut: false, count: calls.length, sentCount: messages.length, prefixHash: hashDigests(inputDigests()),
  };
}

function bindReused(ctx, event, patch) {
  const {
    entry, key, acquired, conversations, run,
    messages, inputDigests, incremental, derived, bridgeClientRoot, memoryTurn,
  } = ctx;
  if (!event.failed) {
    // 显式引用只传增量时，旧的无标识前缀已不能代表最新历史。
    if (incremental) patch.derived = undefined;
    else if (derived) patch.derived = derived.snapshot;
  }
  // 引用也可能带完整前缀。续聊成功后必须跨过整段旧结果和快照。
  if (event.updatePrefix) {
    const digests = inputDigests();
    patch.prefixHash = hashDigests(digests);
    if (!derived && !incremental && entry.prefixHash !== patch.prefixHash)
      patch.previousPrefixHash = entry.prefixHash;
    patch.sentCount = messages.length;
    patch.sentHistory = derived || !event.fullPrefix ? undefined : sentHistoryOf(messages, digests, bridgeClientRoot, memoryTurn?.memory);
    if (ctx.historyKind === "memory_shift" && ctx.declaredScope && !incremental && patch.sentHistory) {
      const { points, shiftPoint } = shiftedRewindPoints(entry, messages, digests, memoryTurn);
      patch.rewindPoints = points;
      if (shiftPoint) patch.sentHistory.shiftPoint = shiftPoint;
    }
    patch.msgDigests = digests;
  }
  if (event.commitInterrupted) {
    if (!acquired?.isCurrent?.() || !conversations.commitInterruptedTurn(entry, patch, run.responseId))
      throw new CapyError("upstream_unavailable", "恢复问题已发送，但未能保存答复记录。请核对原会话和工具状态，避免重复提交。", { hint: "" });
    return entry;
  }
  if (!key) return Object.assign(entry, patch);
  if (conversations?.bindIfCurrent(key, entry, patch)) return entry;
}

function bindNew(ctx, event, patch) {
  const {
    key, run, conversations, startGeneration, acquired, thread, account, orgId,
    targetKey, target, useHeadless, messages, inputDigests, incremental, derived, bridgeClientRoot,
  } = ctx;
  const bindKey = key || (event.bindResponse && run.responseId ? `resp:${run.responseId}` : "");
  if (!bindKey || !conversations) return;
  const current = ctx.sidechat ? acquired?.entry : conversations.get(bindKey);
  if (current && (phaseOfEntry(current).phase === THREAD_PHASE.RETIRED || !(current.generation <= startGeneration))) return;

  // 失败时最后一条消息没有确认，条数、前缀和历史摘要必须使用同一截断位置。
  const sentCount = event.failed ? Math.max(0, messages.length - 1) : messages.length;
  const msgDigests = event.failed ? inputDigests().slice(0, sentCount) : inputDigests();
  const initial = {
    ...patch, jamId: thread.id, accountKey: account, orgId, targetKey, target, useHeadless,
    sentCount, msgDigests, prefixHash: hashDigests(msgDigests),
    sentHistory: derived || incremental ? undefined : sentHistoryOf(messages, msgDigests, bridgeClientRoot),
    derived: derived?.snapshot,
  };
  if (ctx.sidechat) {
    if (event.failed) return;
    const child = conversations.bindSidechat(acquired, initial, run.responseId);
    if (!child) throw new CapyError("upstream_unavailable", "未能保存独立的侧边对话，已保留原会话");
    return child;
  }
  if (current && acquired && !acquired.busy && current === acquired.entry)
    return conversations.bindIfCurrent(bindKey, current, initial) ? current : undefined;
  return conversations.bind(bindKey, initial);
}

function commitTurn(ctx, event, result) {
  const {
    conversations, clock, reused, entry, key, reuseAllowed, run,
    thread, attachmentTypesByEntry, attachmentTypes, offersByEntry, toolBridgeHub, calls,
  } = ctx;
  if (event.type === "retire") {
    if (result) {
      if (key) conversations?.dropIfCurrent(key, entry);
      else Object.assign(entry, result);
    }
    return;
  }

  let bound;
  if (result) {
    const patch = { ...result, lastUsed: clock.now() };
    if (reused) bound = bindReused(ctx, event, patch);
    else if (reuseAllowed) bound = bindNew(ctx, event, patch);
  }

  if (bound && phaseOfEntry(bound).phase === THREAD_PHASE.RETIRED) bound = undefined;
  if (bound && thread?.id === bound.jamId && attachmentTypes.size)
    attachmentTypesByEntry.set(bound, attachmentTypes);
  if (event.type === "deliver" && reuseAllowed && key && !bound)
    throw new CapyError("invalid_request", "会话已被其他请求更新，未交付本轮工具。请先核对执行状态");
  if (!bound) return;
  if (event.type === "deliver") rememberOffer(offersByEntry, toolBridgeHub, bound, calls, run.responseId, conversations);
  else offersByEntry.delete(bound);
  if (event.bindResponse && run.responseId && !ctx.sidechat?.opening)
    conversations?.bindResponse(run.responseId, bound);
}

// 应用层只采集本次事件需要的证据。取消时不重算历史，候选的前缀和分支回退点由 finish 原子提交。
function threadPatch(ctx, event) {
  const { entry, reused, transition, run, modelId, toolHash, replyText, calls, reuseAllowed } = ctx;
  if (event.type === "retire") return reused ? planReusedPatch(entry, event) : undefined;
  if (reused && !transition && (!entry || phaseOfEntry(entry).phase === THREAD_PHASE.RETIRED)) return;
  const evidence = {
    type: event.type,
    toolRecovery: event.type === "deliver" ? toolCheckpoint(ctx) : undefined,
    replyHash: event.failed || !reuseAllowed ? "" : replyDigest({
      role: "assistant", content: stripMessageUserEnvelopes(replyText), toolCalls: calls,
    }),
    needsProbe: run.toolCallDetected === true || run.needsProbe === true,
    historyComplete: ctx.historyComplete,
    rewindPoints: transition || event.failed ? undefined : rewindPointsOf(ctx),
    settled: event.type === "interrupt" ? settledHistory(ctx.messages, ctx.inputDigests()) : undefined,
    recoveryRootHash: event.type === "recover"
      ? (event.commitInterrupted ? ctx.interruptedRecovery.point.rootHash : hashDigests([ctx.bridgeClientRoot]))
      : undefined,
  };
  const patch = reused && !transition ? planReusedPatch(entry, evidence) : planNewPatch(evidence);
  if (patch) return { modelId, toolHash, ...patch };
}

// 每次调用都取当前线程、桥和答复。错误帧可能暂停生成器，不能等流关闭再释放锁。
// release 与 transition、stream 共用同一个按租约去重的释放函数。
export function finalizeTurnThread(ctx) {
  const {
    turn, transition, thread, release, run, calls, offersByEntry, toolBridgeHub, attachmentTypesByEntry, attachmentTypes,
  } = ctx;
  if (turn.finalized) return;
  turn.finalized = true;
  let handedOff = false;
  try {
    const event = turnEventOf({
      keepForTool: ctx.keepForTool, keepForError: ctx.keepForError, batchSettled: ctx.bridge?.batchSettled,
      // 放弃候选只通知 finish 清理，不能退役原线程。
      abandonThread: !transition && turn.abandonThread, isolated: transition?.kind === "recovered",
      interruptedRecovery: ctx.interruptedRecovery, incremental: ctx.incremental, includesPrefix: ctx.timedOutRecovery?.includesPrefix,
    });
    const result = threadPatch(ctx, event);
    if (transition) {
      handedOff = true;
      return transition.finish(thread?.id, {
        completed: turn.completedNormally, abandoned: event.failed || turn.abandonThread, ...result,
      }, bound => {
        if (event.type === "deliver") rememberOffer(offersByEntry, toolBridgeHub, bound, calls, run.responseId, ctx.conversations);
        if (attachmentTypes.size) attachmentTypesByEntry.set(bound, attachmentTypes);
      });
    }
    commitTurn(ctx, event, result);
  } catch (error) {
    if (transition) {
      turn.completedNormally = false;
      // 组装检查点就失败时尚未移交给 finish，仍须清理候选线程。
      if (!handedOff) transition.fail(thread?.id);
    }
    throw error;
  } finally {
    release();
  }
}
