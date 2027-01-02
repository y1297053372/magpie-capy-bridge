import { randomUUID } from "node:crypto";
import { CapyError, unconfirmedToolResult } from "../domain/errors.mjs";
import { phaseOfEntry, planNewPatch, planReusedPatch, THREAD_PHASE, turnEventOf } from "../domain/thread-fsm.mjs";
import { advanceRewindPoints, hashDigests, replyDigest, sentHistoryOf } from "./conversation.mjs";
import { digest, shiftedRewindPoints } from "./history-digest.mjs";
import { rememberOffer, settledHistory } from "./tool-recovery.mjs";
import { stripMessageUserEnvelopes } from "./tool-sniff.mjs";
import { redirectFrameworkReads } from "./framework-reads.mjs";
import { clampToolCalls } from "./tool-limits.mjs";
import { stringifyToolValue } from "../protocol/openai.mjs";

export function sealToolCalls(calls, run = {}, { idFactory } = {}) {
  if (!Array.isArray(calls)) return calls;
  const limited = clampToolCalls(calls, run.toolLimits);
  const redirected = redirectFrameworkReads(limited, run.emptyFrameworkFile);
  return redirected.map((call, index) => {
    if (!call || typeof call !== "object" || typeof call.name !== "string" || !call.name.trim())
      return call;
    const id = typeof call.id === "string" && call.id.trim()
      ? call.id.trim()
      : typeof idFactory === "function"
        ? idFactory(index, call)
        : `call_${run.outputId || run.responseId || "turn"}_${index}`;
    const argumentsText = call.arguments === undefined || call.arguments === null
      ? "{}"
      : stringifyToolValue(call.arguments);
    return {
      ...call,
      id,
      name: call.name.trim(),
      arguments: argumentsText,
    };
  });
}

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
  calls, declaredScope, incremental, toolBridgeHub, thread, bridgeClientRoot, messages, inputDigests, run, ownerHash,
}) {
  if (!calls?.length) return;
  const context = toolBridgeHub.contextOf(thread.id);
  if (context?.bridgeEpoch && (context.ownerHash !== ownerHash || calls.some(({ id }) => {
    const pending = context.pending.get(id);
    return !pending || pending.settled || pending.bridgeEpoch !== context.bridgeEpoch || pending.clientRoot !== context.clientRoot;
  }))) throw unconfirmedToolResult();
  const scope = incremental ? "incremental" : !declaredScope ? "derived" : "declared";
  // 无原桥代次时只支持旧式完整历史核对点。新批次无论大小只保存固定长度摘要。
  if (!context?.bridgeEpoch && (calls.length > 128 || scope !== "declared")) return;
  return {
    ...context?.bridgeEpoch ? {
      scope, batchId: digest(randomUUID()), bridgeEpoch: context.bridgeEpoch, state: "offered",
      ownerResponseHash: digest(run.outputId || run.responseId || ""),
    } : {},
    batchHash: hashDigests(calls.map(call => call.id).sort()),
    rootHash: hashDigests([context?.clientRoot ?? bridgeClientRoot]),
    timedOut: false, count: calls.length, sentCount: messages.length, prefixHash: hashDigests(inputDigests()),
  };
}

// 新建和复用共用一个提交点。只有写入成功后才可发布附件、工具交付证据或成功终态。
function commitBinding(ctx, event, key, entry, patch) {
  const { conversations, run } = ctx;
  const advance = !event.failed;
  const responseId = event.bindResponse ? run.responseId : undefined;
  if (typeof conversations?.commitTurn === "function") {
    const saved = conversations.commitTurn({
      key, entry, patch, advance, responseId, create: !entry,
      strict: Boolean(responseId || ctx.calls?.length || event.type === "deliver" || event.type === "interrupt"),
    });
    if (saved) return entry ?? conversations.get(key);
    if (event.failed) return;
    throw new CapyError("upstream_unavailable", ctx.calls?.length || event.type === "deliver"
      ? "未能保存会话，未交付本轮工具。请先核对执行状态"
      : "未能保存本轮答复记录。请核对会话状态，避免重复提交。", { hint: "" });
  }

  // 兼容仅实现旧接口的调用方。原子提交拒写时绝不走这条路径。
  let bound;
  if (entry) {
    if (conversations?.bindIfCurrent(key, entry, patch, advance)) bound = entry;
  } else {
    bound = conversations.bind(key, patch, advance);
  }
  if (bound && responseId && conversations.bindResponse(responseId, bound) === false) return;
  return bound;
}

function bindReused(ctx, event, patch) {
  const {
    entry, key, acquired, conversations, run,
    messages, inputDigests, incremental, derived, bridgeClientRoot, memoryTurn, facts,
  } = ctx;
  if (!event.failed) {
    const lastBatchRoot = event.type === "complete" && ctx.bridge?.batchSettled && !incremental
      ? entry.toolRecovery?.rootHash : undefined;
    if (lastBatchRoot || entry.lastBatchRoot) patch.lastBatchRoot = lastBatchRoot;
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
    patch.sentHistory = derived || !event.fullPrefix ? undefined
      : sentHistoryOf(messages, digests, bridgeClientRoot, memoryTurn?.memory, facts);
    if (ctx.historyKind === "memory_shift" && ctx.declaredScope && !incremental && patch.sentHistory) {
      const { points, shiftPoint } = shiftedRewindPoints(entry, messages, digests, memoryTurn);
      patch.rewindPoints = points;
      if (shiftPoint) patch.sentHistory.shiftPoint = shiftPoint;
    }
    patch.msgDigests = digests;
  }
  if (event.type === "deliver" && patch.toolRecovery?.batchId && !patch.sentHistory)
    patch.sentHistory = sentHistoryOf(messages, patch.msgDigests, bridgeClientRoot, undefined, facts);
  if (event.commitInterrupted) {
    if (!acquired?.isCurrent?.() || !conversations.commitInterruptedTurn(entry, patch, run.responseId))
      throw new CapyError("upstream_unavailable", "恢复问题已发送，但未能保存答复记录。请核对原会话和工具状态，避免重复提交。", { hint: "" });
    return entry;
  }
  if (!key) return Object.assign(entry, patch);
  return commitBinding(ctx, event, key, entry, patch);
}

function bindNew(ctx, event, patch) {
  const {
    key, run, conversations, startGeneration, acquired, thread, account, orgId,
    targetKey, target, useHeadless, messages, inputDigests, incremental, derived, bridgeClientRoot, facts,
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
    sentHistory: (derived || incremental) && !patch.toolRecovery?.batchId ? undefined
      : sentHistoryOf(messages, msgDigests, bridgeClientRoot, undefined, facts),
    derived: derived?.snapshot,
  };
  if (ctx.sidechat) {
    if (event.failed) return;
    initial.recoveryRootHash = hashDigests([bridgeClientRoot]);
    initial.isolationScope = ctx.sidechat.scope;
    const child = conversations.bindSidechat(acquired, initial, run.responseId);
    if (!child) throw new CapyError("upstream_unavailable", "未能保存独立的侧边对话，已保留原会话");
    try { ctx.logger?.event?.("branch_isolated", { decision: ctx.sidechat.kind, count: 1 }); } catch {}
    return child;
  }
  if (acquired && (acquired.busy || current !== acquired.entry)) return;
  return commitBinding(ctx, event, bindKey, acquired?.entry, initial);
}

function applyTurn(ctx, event, result) {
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
  if (event.type === "deliver") rememberOffer(offersByEntry, toolBridgeHub, bound, calls, run.outputId || run.responseId, conversations);
  else offersByEntry.delete(bound);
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
  if (patch) return {
    modelId, toolHash, ...patch,
    ...ctx.ownerHash ? { ownerHash: ctx.ownerHash } : {},
    ...run.conversation?.conversationId ? { conversationHash: digest(run.conversation.conversationId.trim()) } : {},
  };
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
    if (Array.isArray(ctx.calls)) {
      const sealed = sealToolCalls(ctx.calls, run);
      ctx.calls.splice(0, ctx.calls.length, ...sealed);
    }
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
        if (event.type === "deliver") rememberOffer(offersByEntry, toolBridgeHub, bound, calls, run.outputId || run.responseId, ctx.conversations);
        if (attachmentTypes.size) attachmentTypesByEntry.set(bound, attachmentTypes);
      });
    }
    applyTurn(ctx, event, result);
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
