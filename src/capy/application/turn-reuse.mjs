import { buildPrompt } from "../domain/chat.mjs";
import { CapyError, localRecoveryConflict, toolHistoryMismatch, unconfirmedToolResult } from "../domain/errors.mjs";
import { threadUnavailable } from "./thread-state.mjs";
import { targetKeyOf, toolChoiceRequiresCall } from "./thread-ops.mjs";
import {
  conversationKeyOf, derivedHistory, findPrefixMismatch, hasConversationId,
  hashDigests, messageDigestsOf, replyDigest, shiftedHistoryOffset,
} from "./conversation.mjs";
import { executorHash, matchesHead, ownsBatch, responseRecord, sameExecutor } from "./response-lineage.mjs";
import { declaredHistory } from "./turn-history.mjs";
import { verifiedPoints, withToolChoice } from "./history-digest.mjs";
import { hasModelSwitchInFacts, isPassiveUser, isUserPrompt, promptMessages, turnFactsOf } from "./turn-projection.mjs";
import { resolveCompactionSwitchMode } from "./compaction-detect.mjs";
import {
  canResumeCancelledOffer, canResumeOffer, classifyLateToolReturn, hasCancelledOffer, interruptedInput,
  hostRestartInput, latestToolReturn, recoverStaleHeldTool, hasCompleteToolHistory, stripHeldToolBatch,
  isHistoryImageEcho, matchesHeldCheckpoint,
  recoveryInput, recoveryQuestions, repeatedToolReturn,
  verifyRecoveryRoot, verifyToolReturn,
} from "./tool-recovery.mjs";
import { hasPassiveOnlyTail, isContextOnly, decideTurn, hasInterruptedTurn, needsReuseProbe } from "./turn-decision.mjs";
import { deltaFactsOf, HISTORY_RECOVERY_INSTRUCTION } from "./turn-prompt.mjs";
import { inspectSidechat, matchesBranchTarget } from "./sidechat-fork.mjs";
import { checkReturnWithQuestion, selectIsolatedBranch } from "./branch-isolation.mjs";

const PROBE_TIMEOUT_MS = 6000;

export function missingRecoveryThread() {
  return unconfirmedToolResult("找不到原会话，已停止续聊。请在新会话中补充必要背景。");
}

function requireReuse({ options, realtimeAvailable, reuse }) {
  if (reuse.reuseAllowed) return;
  if (options.reuseEnabled === false)
    throw new CapyError("invalid_request", "线程复用已关闭，请重发完整对话历史");
  if (!realtimeAvailable)
    throw new CapyError("upstream_unavailable", "Responses 会话复用需要实时通道，当前不可用");
  throw new CapyError("invalid_request", "线程复用当前不可用，请重发完整对话历史");
}

function historyBlockError(candidate, reason) {
  if (reason === "compaction_tail")
    return localRecoveryConflict("压缩后的历史缺少本轮问题或工具调用与结果无法配对，已保留原会话。请核对后重试");
  if (reason === "snapshot_only" || reason === "memory_no_question")
    return new CapyError("invalid_request", "仅收到上下文快照，请携带本轮用户问题重试");
  if (reason === "tail_limit" || reason === "memory_limit" || reason === "memory_tail")
    return localRecoveryConflict("无法确定历史变化后的最新用户回合，请核对问题或使用独立会话");
  if (reason === "memory_root")
    return localRecoveryConflict("无法确认原会话的工作目录，请回到原目录后再继续。");
  if (reason === "memory_missing" || reason === "memory_prefix" || reason === "memory_reply" || reason === "memory_unavailable") {
    const detail = { memory_missing: "缺少原记忆快照的核对记录", memory_prefix: "无法核对记忆更新前的历史",
      memory_reply: "无法核对上次答复", memory_unavailable: "原会话仍有未确认的操作" }[reason];
    return localRecoveryConflict(detail + "，已保留原会话。请核对最近答复和工具执行状态，或在新对话中引用原会话。");
  }
  if (reason === "already_attempted")
    return localRecoveryConflict("已尝试发送恢复问题，尚未确认答复。请先核对原会话和已执行的操作，避免重复提交。");
  if (reason === "claim_failed")
    return localRecoveryConflict("未能保存恢复记录，本次未发送。请核对原会话的最新状态和本地存储。");
  if (reason === "root_mismatch")
    return localRecoveryConflict("工作目录与上次交付工具时不一致，请回到原目录并核实工具执行状态。");
  if (reason === "no_question" && candidate.toolRecovery?.interrupted)
    return unconfirmedToolResult("上次工具已在本地结算，但未收到新的用户问题。");
  if (candidate.toolRecovery && !candidate.heldTool)
    return unconfirmedToolResult("无法核对中断前的完整历史和新增问题，请保留原历史并使用文字追问。");
  return localRecoveryConflict("无法核对回退前的答复或确认改写后的问题，已保留原会话。请恢复原历史并把修改补充到本轮，或另开会话并先核实之前的工具执行状态");
}

// 原有回退、重复输入、快照、压缩和工具拒绝各有自己的语义。仅处理答复或历史无法对齐的情形。
const BRANCH_MISMATCHES = new Set([
  "memory_reply", "memory_prefix", "history_mismatch", "rewind_mismatch", "no_rewind_points",
]);

function hasAnsweredHistory(messages, facts, start, requireNotice) {
  let question = false, notice = false;
  for (let i = messages.length - 1; i >= start; i--) {
    const m = messages[i];
    if (m.role === "assistant" || m.role === "tool") {
      if (!question || (requireNotice && !notice) || m.role !== "assistant" || m.name
        || m.toolCalls?.length || m.toolCallId || !replyDigest(m)) return false;
      return facts.some((fact, index) => index < i && fact.active);
    }
    // 即使通知在最近的窗口中，也不能跨越上一次答复。
    if (facts[i].modelSwitch) notice = true;
    else if (facts[i].active) question = true;
  }
  return false;
}

function toolHistoryItem(m, i, messages, facts) {
  return m.role === "tool" || m.toolCalls?.length || isHistoryImageEcho(m, messages[i - 1], facts[i]);
}

function withoutToolHistory(messages, facts = turnFactsOf(messages)) {
  return messages.filter((m, i) => !toolHistoryItem(m, i, messages, facts));
}

// 在规划、创建及绑定时重读原桥、目录和核对点。切换通知不提供执行者或交付证明。
function freshSourceAvailable(ctx, candidate) {
  const { run, bridgeClientRoot } = ctx;
  const activity = activitySnapshot(ctx, candidate);
  const root = hashDigests([bridgeClientRoot]);
  if (candidate.dropped || candidate.recoveryRootHash || candidate.isolationScope
    || activity.recoveryAttempt || hasLocalActivity(activity)
    || (candidate.ownerHash && !sameExecutor(candidate, run.conversation))
    || (candidate.sentHistory?.rootHash && candidate.sentHistory.rootHash !== root)
    || (run.currentClientRoot && run.currentClientRoot() !== bridgeClientRoot)) return false;
  const point = candidate.toolRecovery;
  if (!candidate.heldTool)
    return !point && !candidate.needsProbe && Boolean(candidate.sentHistory?.count && candidate.replyHash);
  return activity.restarted && matchesHeldCheckpoint(candidate, root)
    && (!point.batchId || (point.scope === "declared" && point.state === "offered" && ownsBatch(candidate)));
}

function freshBranchPlan(ctx, candidate, sameScope, plan) {
  const { options, request, run, nativeReturn, incoming, reuse } = ctx;
  if (nativeReturn || incoming || !sameScope || reuse.sidechat || !reuse.declaredScope || !reuse.history
    || run.deltaInput || run.reuseEntry || request.previousResponseId) return;
  const held = candidate.heldTool;
  const matched = plan.action === "reuse" && held;
  if (!matched && (plan.action !== "reject" || !(BRANCH_MISMATCHES.has(plan.reason)
    || (held && plan.reason === "tool_history")))) return;
  const blocked = () => {
    // 已退出的宿主不能因隔离失败而退回普通续发或 missing 重建。
    if (matched) throw unconfirmedToolResult("旧宿主交付的工具批次无法安全隔离，已保留原会话。请先核实工具执行状态。");
  };
  if (held && !options.conversations.isHostRestartedHeld?.(candidate)) {
    // 保留同进程失联后纯用户增量的原状态探测。跨宿主或追加工具轨迹时不能覆盖原批次。
    const registry = options.conversations;
    if (!matched) return;
    if (candidate.hostClosed || candidate.recoveryAttempt) return blocked();
    if (!registry.persistedHeld?.has(candidate)) return;
    const foreign = candidate.ownerPid && candidate.ownerPid !== registry.pid;
    if (foreign || request.messages.slice(plan.start).some(m => m.role === "assistant" || m.role === "tool" || m.toolCalls?.length))
      return blocked();
    return;
  }
  const { messages } = request;
  const { facts } = reuse;
  if (run.hasPreviousResponseId || (matched && !["matched", "system_shift"].includes(plan.kind))
    || (!held && !hasModelSwitchInFacts(facts))
    || !hasAnsweredHistory(messages, facts, matched ? plan.start : 0, !held)
    || !freshSourceAvailable(ctx, candidate)) return blocked();
  const cleaned = held ? stripHeldToolBatch(messages, candidate.toolRecovery, {
    allowAbsent: messages.length > candidate.sentCount,
  }, facts) : hasCompleteToolHistory(messages, facts) ? { messages, count: 0 } : null;
  if (!cleaned) return blocked();
  const cleanedFacts = cleaned.messages.length === messages.length ? facts : turnFactsOf(cleaned.messages);
  reuse.freshHistory = candidate.filteredToolHistory ? withoutToolHistory(cleaned.messages, cleanedFacts) : cleaned.messages;
  reuse.freshFacts = reuse.freshHistory.length === cleaned.messages.length ? cleanedFacts : turnFactsOf(reuse.freshHistory);
  options.logger?.event?.("history_resume_branch", {
    mode: held ? "host_restart_held" : "model_switch",
    reason: plan.reason ?? plan.kind ?? "",
    messages: messages.length, sentCount: candidate.sentCount, stripped: cleaned.count,
  });
  return { action: "fork", kind: "fresh_branch", start: 0, probe: "none", missing: "reject", invalid: plan.invalid };
}

function inFlight(activity) {
  return activity.hasPending || activity.hasReservation || activity.timeoutInterrupting;
}

function hasLocalActivity(activity) {
  return inFlight(activity) || activity.hasOffer || activity.hasContext || activity.hasSession;
}

function localBridgeActivity(ctx, candidate) {
  const { reuse, toolBridgeHub = ctx.options?.toolBridge, offersByEntry, timeoutInterrupts } = ctx;
  const { jamId } = candidate;
  return {
    hasPending: Boolean(reuse ? reuse.hasPending(jamId)
      : toolBridgeHub?.hasPending?.(jamId) || toolBridgeHub?.pendingFor?.(jamId)?.length),
    hasReservation: Boolean(reuse ? reuse.hasReservation(jamId) : toolBridgeHub?.invocations?.hasPendingForJam?.(jamId)),
    timeoutInterrupting: Boolean(timeoutInterrupts?.has(jamId)),
    hasOffer: Boolean(offersByEntry?.has(candidate)),
    hasContext: Boolean(toolBridgeHub?.contextOf?.(jamId)),
    hasSession: Boolean(toolBridgeHub?.sessionOf?.(jamId)),
  };
}

// 只供当前同步核对使用。即使条目对象未变，任何一次等待也可能改变原桥和隧道状态。
export function activitySnapshot(ctx, candidate) {
  const { options } = ctx;
  const point = candidate.toolRecovery;
  const activity = {
    heldTool: Boolean(candidate.heldTool),
    ...localBridgeActivity(ctx, candidate),
    recoveryAttempt: Boolean(candidate.recoveryAttempt),
    interrupted: Boolean(point?.interrupted),
    timedOut: Boolean(point?.timedOut),
  };
  // 仅前代宿主留下的有效核对点且本机无任何桥活动，才允许按宿主重启恢复。
  activity.restarted = activity.heldTool && !activity.recoveryAttempt && Boolean(point) && !point.invalid
    && !activity.interrupted && !activity.timedOut && !hasLocalActivity(activity)
    && options.conversations?.isHostRestartedHeld?.(candidate) === true;
  return activity;
}

// 只缓存输入摘要。锁、分支、磁盘记录和桥的状态在每个等待边界重新核对。
// 上传补传可以换锁，不能在创建检查函数时解构保存 acquired。
function createReuseChecks(ctx) {
  const { options, request, run, session, account, bridgeClientRoot, toolBridgeHub,
    offersByEntry, timeoutInterrupts, reuse, acquire } = ctx;
  const { hasPending, inputDigests } = reuse;
  const restarted = candidate => activitySnapshot(ctx, candidate).restarted;
  const active = candidate => hasLocalActivity(activitySnapshot(ctx, candidate));
  const declaredKey = () => {
    const selection = options.conversations.keyForDeclared(reuse.declaredScope, reuse.history, restarted);
    if (selection.reason) options.logger?.event?.("history_resume_blocked", {
      reason: selection.reason, messages: request.messages.length,
    });
    return selection.key;
  };
  const checkDisk = (key = reuse.key, allowRefresh = false) => {
    if (key && options.conversations?.matchesDisk?.(account, key, reuse.declaredScope, allowRefresh ? active : null) === false)
      throw new CapyError("invalid_request", "此实例的会话记录与本机快照不一致，已停止投递。请核对最新答复或另开会话");
  };
  const availableFor = (plan, candidate) => other => {
    const activity = activitySnapshot(ctx, other);
    // 子分支仍记录原始前缀。后续切换不得把父分支曾剥离的工具轨迹重新带回。
    if (reuse.freshHistory && other !== candidate && activity.heldTool
      && stripHeldToolBatch(reuse.freshHistory, other.toolRecovery, { allowAbsent: true }, reuse.freshFacts)?.count !== 0) return false;
    if (plan?.kind === "fresh_branch" && !activity.heldTool && !inFlight(activity)
      && !activity.hasContext && !activity.hasSession
      && reuse.history?.isDistinctOpening?.(other,
        findPrefixMismatch(request.messages, other.msgDigests, other.sentCount, inputDigests()))) return true;
    return !activity.recoveryAttempt && !activity.interrupted && !activity.timedOut
      && (activity.heldTool ? activity.restarted : !inFlight(activity));
  };
  const canFork = (candidate, plan = reuse.rewind) => Boolean(plan && declaredKey() === reuse.key
    && (!reuse.freshHistory || freshSourceAvailable(ctx, candidate))
    && options.conversations.canFork(candidate, plan.point, plan.question, run.responseId, availableFor(plan, candidate)));
  const assertCurrent = (candidate) => {
    if (run.signal?.aborted)
      throw new DOMException("Aborted", "AbortError");
    const { key, acquired } = reuse;
    if (request.previousResponseId && run.reuseEntry && !options.conversations.isCurrentResponse?.(
      request.previousResponseId, candidate, run.conversation)) throw previousUnavailable();
    if (candidate.dropped || (key && (acquired?.entry !== candidate || acquired.busy || acquired.isCurrent?.() === false)))
      throw new CapyError("invalid_request", "会话引用已失效，请重发完整对话历史");
  };

  // 丢弃旧映射后重新占位。没有附件的重建也要持锁，不能用旧代次绑定其他请求的新线程。
  const acquireReplacement = async (afterSend = false) => {
    const { key } = reuse;
    const lease = await acquire(key);
    if (lease.busy) {
      if (afterSend) throw rebuildConflict();
      options.logger?.event?.("reuse_busy", { jamId: lease.entry?.jamId ?? "", heldTool: lease.entry?.heldTool === true });
      throw threadUnavailable("local");
    }
    reuse.acquired = lease;
    if (lease.entry.jamId) throw rebuildConflict();
    assertCurrent(lease.entry);
    if (reuse.declaredScope && declaredKey() !== key)
      throw new CapyError("invalid_request", "等待期间会话分支已变化，请核对最近答复后再继续");
    checkDisk();
    reuse.startGeneration = lease.entry.generation ?? 0;
  };

  const historyBlocked = (candidate, reason, mismatch = findPrefixMismatch(request.messages, candidate.msgDigests, candidate.sentCount, inputDigests())) => {
    options.logger?.event?.("history_resume_blocked", {
      reason, messages: request.messages.length, sentCount: candidate.sentCount,
      rewindPoints: verifiedPoints(candidate)?.length ?? 0, checkpoint: Boolean(candidate.toolRecovery?.interrupted),
      ...mismatch ? { mismatchIndex: mismatch.index, mismatchRole:
        ["user", "assistant", "tool", "system", "developer", "length"].includes(mismatch.role) ? mismatch.role : "other" } : {},
    });
    throw historyBlockError(candidate, reason);
  };
  const rejectRecovery = (candidate, reason, counts) => {
    options.logger?.event?.("bridge_recovery_blocked", {
      reason, legacy: !candidate.toolRecovery, messages: request.messages.length, sentCount: candidate.sentCount,
      ...counts,
    });
    throw toolHistoryMismatch();
  };
  const checkRestart = candidate => {
    const restart = reuse.hostRestart;
    const point = candidate.toolRecovery;
    if (!reuse.acquired?.isCurrent?.() || reuse.acquired.entry !== candidate || !candidate.heldTool
      || candidate.recoveryAttempt !== restart.claim || !ownsBatch(candidate) || point !== reuse.closedBatch
      || point.state !== "offered" || point.invalid || point.timedOut || point.interrupted
      || (!restart.claim && !options.conversations.isHostRestartedHeld(candidate))
      || !matchesBranchTarget(ctx, candidate) || !sameExecutor(candidate, run.conversation)
      || point.rootHash !== hashDigests([bridgeClientRoot])
      || (run.currentClientRoot && run.currentClientRoot() !== bridgeClientRoot)
      || hasLocalActivity(activitySnapshot(ctx, candidate))
      || [...restart.ids].some(id => toolBridgeHub.findByCallId?.(id))
      || options.conversations.matchesDisk(account, reuse.key, reuse.declaredScope, null) === false)
      throw unconfirmedToolResult();
    return true;
  };
  const checkRecoverySource = (candidate) => {
    assertCurrent(candidate);
    if (reuse.hostRestart) {
      checkRestart(candidate);
      const { ids, stamp, receipt, deviceId } = reuse.hostRestart;
      const currentDevice = options.device.peek?.(session)?.id || reuse.deviceId || deviceId;
      if ((deviceId && currentDevice !== deviceId) || (reuse.deviceId && currentDevice !== reuse.deviceId)
        || toolBridgeHub.invocations.inspectDelivery(candidate, ids, receipt, currentDevice)?.stamp !== stamp)
        throw unconfirmedToolResult();
      return;
    }
    checkDisk();
    const activity = activitySnapshot(ctx, candidate);
    if (inFlight(activity) || activity.hasSession) throw threadUnavailable("pending");
    if (reuse.closedBatch && (!ownsBatch(candidate) || candidate.toolRecovery !== reuse.closedBatch
      || candidate.ownerHash !== reuse.ownerHash || (run.currentClientRoot && run.currentClientRoot() !== bridgeClientRoot)))
      throw unconfirmedToolResult();
    const late = reuse.cancelledRecovery;
    if (late) {
      if (!reuse.acquired?.isCurrent?.() || (reuse.declaredScope && declaredKey() !== reuse.key)
        || (run.currentClientRoot && run.currentClientRoot() !== bridgeClientRoot)
        || !canResumeCancelledOffer(candidate, late.offer, {
          hub: toolBridgeHub, offersByEntry, clientRoot: bridgeClientRoot, claim: late.claim,
        })) throw unconfirmedToolResult();
    } else if (activity.hasContext) throw threadUnavailable("pending");
  };
  const consumeRestart = candidate => {
    checkRecoverySource(candidate);
    const restart = reuse.hostRestart;
    if (restart.state !== "host_restart_pending" || restart.receipt
      || hashDigests(messageDigestsOf(request.messages)) !== restart.inputHash) throw unconfirmedToolResult();
    restart.receipt = toolBridgeHub.invocations.consumeDelivery(candidate, restart.ids, restart.stamp,
      () => checkRestart(candidate));
    if (!restart.receipt) throw unconfirmedToolResult();
    restart.state = "completed";
  };
  const checkInterruptedSource = candidate => {
    checkRecoverySource(candidate);
    // 落盘防重表不能反查 jam。存在尚未排除的跨实例预留时保守等待。
    if (toolBridgeHub.invocations?.ledger?.file && !toolBridgeHub.invocations.legacyRecoveryReady())
      throw threadUnavailable("pending");
  };
  const canResume = (candidate, offer) => (!offer?.proof || candidate.ownerHash === reuse.ownerHash) && canResumeOffer(candidate, offer, {
    offersByEntry, hub: toolBridgeHub, clientRoot: bridgeClientRoot,
    previousResponseId: request.previousResponseId, hasPending,
  });
  const checkSwitchSource = candidate => {
    assertCurrent(candidate);
    checkDisk();
    if (!reuse.acquired.isCurrent?.() || declaredKey() !== reuse.key) throw threadUnavailable("pending");
    const activity = activitySnapshot(ctx, candidate);
    if (activity.heldTool || candidate.toolRecovery || activity.recoveryAttempt || candidate.recoveryRootHash
      || inFlight(activity)) throw threadUnavailable("pending");
    if (run.responseId && options.conversations.responses?.has(run.responseId))
      throw new CapyError("invalid_request", "响应引用已存在，已保留原会话");
  };
  const checkMemorySource = candidate => {
    assertCurrent(candidate);
    checkDisk();
    if (declaredKey() !== reuse.key)
      throw new CapyError("invalid_request", "等待期间会话分支已变化，请核对最近答复后再继续");
    const activity = activitySnapshot(ctx, candidate);
    if (activity.heldTool || candidate.toolRecovery || candidate.needsProbe || activity.recoveryAttempt
      || inFlight(activity) || activity.hasSession)
      throw threadUnavailable("pending");
    const prior = candidate.sentHistory;
    if (prior.toolChoiceHash !== inputDigests().toolChoiceHash) historyBlocked(candidate, "tool_history");
    const sameRoot = prior.rootHash !== undefined ? prior.rootHash === hashDigests([bridgeClientRoot])
      : !bridgeClientRoot || run.verifiedRoot?.(request.messages.slice(0, reuse.memoryTurn.echo),
        reuse.facts.slice(0, reuse.memoryTurn.echo)) === bridgeClientRoot;
    if (!sameRoot || (run.currentClientRoot && run.currentClientRoot() !== bridgeClientRoot))
      historyBlocked(candidate, "memory_root");
  };
  const recheckRecovery = (entry) => {
    assertCurrent(entry);
    checkDisk();
    if (timeoutInterrupts.has(entry.jamId)) throw threadUnavailable("busy");
    if (!canResume(entry, reuse.timedOutRecovery.offer)) throw unconfirmedToolResult();
  };
  const deviceOffline = () => {
    const { useHeadless, deviceId } = reuse;
    if (!useHeadless || !deviceId) return false;
    const info = options.device.peek?.(session);
    return info?.id === deviceId && info.connected === false;
  };
  return {
    declaredKey, checkDisk, canFork, active, restarted, assertCurrent, acquireReplacement, historyBlocked, rejectRecovery,
    checkRecoverySource, consumeRestart, checkInterruptedSource, checkSwitchSource, checkMemorySource,
    canResume, recheckRecovery, deviceOffline,
  };
}

function startProbe({ run, options }) {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const signal = run.signal ? AbortSignal.any([timeout, run.signal]) : timeout;
  return { started: options.clock.now(), signal, reads: 0 };
}

function createProbe({ options, session, request, run, withJwt, threadState, toolBridgeHub, reuse }) {
  const { assertCurrent, deviceOffline } = reuse.checks;
  const probeState = async (candidate, early, readOnly = false, singleRead = false) => {
    const probe = early ?? startProbe({ run, options });
    const { jamId } = candidate;
    let state = "read_error";
    try {
      assertCurrent(candidate);
      state = await threadState(withJwt, session.orgId, jamId, probe.signal, session.clientId, {
        lease: reuse.acquired, prefetched: probe.first, readOnly, probe, deviceOffline, singleRead,
      });
      assertCurrent(candidate);
      if (probe.signal.aborted || state === "aborted")
        throw new DOMException("Aborted", "AbortError");
      if (state === "busy" && probe.running) state = "running";
      reuse.recoveredWaiting = probe.recovered === true;
      reuse.probedState = state;
      return state;
    } catch (error) {
      if (run.signal?.aborted) {
        state = "aborted";
        throw new DOMException("Aborted", "AbortError");
      }
      if (probe.signal.aborted) {
        state = "timeout";
        throw new CapyError("upstream_timeout", "读取会话状态超时，请稍后重试", { cause: error });
      }
      state = error?.name === "AbortError" ? "aborted" : error?.status === 429 ? "rate_limited"
        : [401, 402, 403].includes(error?.status) ? "denied" : "read_error";
      throw error;
    } finally {
      options.logger?.event?.("reuse_probe", {
        jamId, state, reads: probe.reads, elapsedMs: Math.max(0, options.clock.now() - probe.started),
        recovered: probe.recovered === true, heldTool: candidate.heldTool === true, needsProbe: candidate.needsProbe === true,
        pending: toolBridgeHub?.pendingFor?.(jamId)?.length ?? 0, messages: request.messages.length, sentCount: candidate.sentCount,
      });
    }
  };
  const probeReuse = async (candidate, early, readOnly = false) => {
    const { timedOutRecovery, interruptedRecovery } = reuse;
    const state = await probeState(candidate, early, readOnly || Boolean(timedOutRecovery || interruptedRecovery));
    if (interruptedRecovery && state !== "idle" && state !== "failed") throw threadUnavailable(state);
    // 两种入口都不能借用 busy 自愈、等待中断或 missing 整段重建路径。
    if (timedOutRecovery && state !== "idle" && state !== "failed")
      throw state === "missing" ? missingRecoveryThread() : threadUnavailable(state);
    return state;
  };
  return { probeState, probeReuse };
}

function resumeInterrupted(ctx, candidate, sameScope) {
  const { options, request, run, bridgeClientRoot, toolBridgeHub, realtimeAvailable, reuse } = ctx;
  const { useHeadless, inputDigests, checks: { historyBlocked, checkInterruptedSource } } = reuse;
  const input = interruptedInput(candidate, {
    isCompatible: () => sameScope && candidate.useHeadless && useHeadless && toolBridgeHub && realtimeAvailable
      && options.nativeBridgePrimary !== false && !run.files?.length && !toolChoiceRequiresCall(request.toolChoice),
    clientRoot: bridgeClientRoot, messages: request.messages, inputDigests, facts: reuse.facts,
  }, reason => historyBlocked(candidate, reason));
  checkInterruptedSource(candidate);
  reuse.interruptedRecovery = input;
  reuse.deltaMessages = Array.from(input.indexes, i => request.messages[i]);
  reuse.toolBridgeActive = true;
  run.recoveryTextOnly = true;
}

function checkRecoveryRoot({ bridgeClientRoot, run, request, reuse }, candidate) {
  verifyRecoveryRoot(candidate, bridgeClientRoot, reuse.hadReuseEntry || run.deltaInput,
    reuse.inputDigests, request.messages.length);
}

function matchReturn(ctx, candidate, deltaFacts) {
  const { options, request, run, requestNo, modelId, nativeReturn, realtimeClient, toolBridgeHub,
    offersByEntry, timeoutInterrupts, reuse } = ctx;
  const { acquired, hadReuseEntry, checks: { canResume, historyBlocked } } = reuse;
  if (candidate.recoveryRootHash && nativeReturn && !candidate.heldTool) throw unconfirmedToolResult();
  if (!candidate.heldTool && !nativeReturn) {
    if (candidate.filteredToolHistory && reuse.deltaMessages.some(m => m.role === "tool" || m.toolCalls?.length))
      throw unconfirmedToolResult();
    // 失败占位可能让 latestToolReturn 看不到旧结果。不能将增量中的工具批次拼成普通追问。
    if (toolBridgeHub && realtimeClient && options.nativeBridgePrimary !== false
      && (candidate.needsProbe || candidate.recoveryRootHash) && reuse.deltaMessages.some(m => m.role === "tool"))
      historyBlocked(candidate, "unverified_results");
    return;
  }
  const batch = latestToolReturn(reuse.deltaMessages, candidate, deltaFacts);
  if (!batch) return;
  const received = { request: requestNo, count: batch.results.length };
  toolBridgeHub?.delivery?.("returned", received);
  try {
    if (!acquired || !toolBridgeHub || candidate.modelId !== modelId) throw unconfirmedToolResult();
    const offer = offersByEntry.get(candidate);
    const includesPrefix = reuse.deltaMessages.length < request.messages.length;
    const indexes = nativeReturn && recoveryQuestions(offer, batch, request.messages,
      !includesPrefix && (hadReuseEntry || run.deltaInput), false, reuse.facts);
    if (indexes && canResume(candidate, offer)) {
      if (timeoutInterrupts.has(candidate.jamId)) throw threadUnavailable("busy");
      reuse.timedOutRecovery = { offer, indexes, includesPrefix };
      reuse.deltaMessages = Array.from(indexes, i => request.messages[i]);
      return;
    }
    reuse.delivery = {
      offer, ownerHash: reuse.ownerHash, clientRoot: ctx.bridgeClientRoot, previousResponseId: request.previousResponseId,
      // 内部调用方以固定键提交完整卡片时可为后续工具换目录，已交付项仍逐个核对原目录。
      ...run.conversationKey && !run.deltaInput && !hadReuseEntry && includesPrefix
        && replyDigest(reuse.deltaMessages[0]) === candidate.replyHash ? { nextRoot: ctx.bridgeClientRoot } : {},
    };
    reuse.deliveredCallIds = verifyToolReturn(toolBridgeHub, candidate, batch, hadReuseEntry || run.deltaInput, reuse.delivery);
    checkReturnWithQuestion(ctx, candidate, batch, offer);
  } catch (error) {
    toolBridgeHub?.delivery?.("unconfirmed", received);
    throw error;
  }
  reuse.returnBatch = batch;
}

const previousUnavailable = () =>
  new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");

function checkReplyEcho(ctx, candidate, messages, facts) {
  if (!(ctx.run.outputId || (ctx.toolBridgeHub && candidate.nodeId)) || candidate.heldTool || !candidate.replyHash
    || ctx.incoming || candidate.toolRecovery) return;
  let seen = false;
  for (let i = 0; i < messages.length; i++) {
    if (facts[i].kind !== "core") continue;
    const m = messages[i];
    if (m.role !== "assistant" || m.toolCalls?.length) break;
    if (seen || replyDigest(m) !== candidate.replyHash)
      throw localRecoveryConflict("上轮助手答复已被改写，无法继续原线程。请去掉引用并重发完整历史。");
    seen = true;
  }
}

// 先记录引用指向的 jam 和代次，等待锁时同一对象也可能已切换线程。
async function reusePrevious(ctx, candidate) {
  const { options, session, request, run, account, modelId, withJwt, acquire, release, incoming, readThreadDetail, reuse } = ctx;
  const { assertCurrent, checkDisk } = reuse.checks;
  requireReuse(ctx);
  if (candidate.accountKey !== account || candidate.orgId !== session.orgId || !candidate.jamId || candidate.dropped)
    throw previousUnavailable();

  const { jamId, generation, revision, target, targetKey } = candidate;
  if (request.previousResponseId && !options.conversations.isCurrentResponse?.(request.previousResponseId, candidate, run.conversation))
    throw previousUnavailable();
  if (candidate.ownerHash && candidate.ownerHash !== reuse.ownerHash) {
    if (isContextOnly(request.messages, 0, undefined, reuse.facts))
      throw new CapyError("invalid_request", "仅收到上下文快照，请携带本轮用户问题重试");
    throw previousUnavailable();
  }
  const useHeadless = candidate.useHeadless === true;
  const key = candidate.key ?? run.conversationKey ?? "";
  Object.assign(reuse, { target, targetKey, useHeadless, key });
  if (key) {
    const acquired = await acquire(key);
    reuse.acquired = acquired;
    reuse.startGeneration = acquired.entry?.generation ?? 0;
    if (acquired.busy) {
      options.logger?.event?.("reuse_busy", { jamId, heldTool: candidate.heldTool === true });
      release();
      throw threadUnavailable("local");
    }
    if (acquired.entry !== candidate || candidate.dropped || candidate.jamId !== jamId || candidate.generation !== generation || candidate.revision !== revision) {
      release();
      throw new CapyError("invalid_request", "previous_response_id 对应的线程已失效，请重发完整对话历史");
    }
  }

  assertCurrent(candidate);
  checkRecoveryRoot(ctx, candidate);
  const prepareDevice = async () => {
    reuse.device = useHeadless ? await options.device.ensure(session, run.signal) : null;
    assertCurrent(candidate);
    reuse.deviceId = target?.deviceId || reuse.device?.id || "";
    reuse.projectId = target?.projectId;
    reuse.workspace = target?.workspace;
  };
  if (hasCancelledOffer(ctx.toolBridgeHub, candidate))
    return recoverCancelled(ctx, candidate, candidate.modelId === modelId, prepareDevice);
  if (await recoverClosedBatch(ctx, candidate, candidate.modelId === modelId, prepareDevice)) return;
  // previous_response_id 允许纯增量，也兼容带已发前缀的完整输入。
  const offset = candidate.sentCount > 0 && hashDigests(reuse.inputDigests().slice(0, candidate.sentCount)) === candidate.prefixHash
    ? candidate.sentCount : shiftedHistoryOffset(reuse.inputDigests(), candidate.sentHistory);
  reuse.deltaMessages = offset > 0 && request.messages.length > offset ? request.messages.slice(offset) : request.messages;
  if (hasInterruptedTurn(candidate)) {
    resumeInterrupted(ctx, candidate, candidate.modelId === modelId);
  } else {
    const deltaFacts = deltaFactsOf(request.messages, reuse.deltaMessages, reuse.facts);
    if (isContextOnly(reuse.deltaMessages, 0, undefined, deltaFacts) || isContextOnly(reuse.deltaMessages, 0, isPassiveUser, deltaFacts))
      throw new CapyError("invalid_request", "仅收到上下文快照，请携带本轮用户问题重试");
    checkReplyEcho(ctx, candidate, reuse.deltaMessages, deltaFacts);
    matchReturn(ctx, candidate, deltaFacts);
  }
  if (!reuse.returnBatch) checkDisk();

  // 与设备准备并行的只有一次只读请求。readThreadDetail 将失败收进结果。
  const needsProbe = () => reuse.interruptedRecovery || reuse.timedOutRecovery || needsReuseProbe(candidate, options.clock.now());
  let early;
  if (useHeadless && needsProbe() && !reuse.returnBatch) {
    early = startProbe(ctx);
    early.reads++;
    early.first = readThreadDetail(withJwt, session.orgId, jamId, early.signal, session.clientId);
  }
  await prepareDevice();
  if (!reuse.returnBatch && needsProbe()) {
    const state = await reuse.probeReuse(candidate, early);
    if (state === "busy" && reuse.acquired && recoverStaleHeldTool(options, key, candidate, reuse.hasReservation)) {
      releaseForRebuild(ctx);
      reuse.selfHealed = true;
      return;
    }
    if (state === "missing") {
      if (candidate.filteredToolHistory) throw missingRecoveryThread();
      if (key) options.conversations?.dropIfCurrent(key, candidate);
      else candidate.dropped = true;
      release();
      throw previousUnavailable();
    }
    if (state !== "idle" && state !== "failed") {
      release();
      throw threadUnavailable(state);
    }
  }
  reuse.entry = candidate;
  reuse.reused = true;
}

// 只读定位到同一批完整回声才允许等前代退出。活桥、超时和取消仍走各自的核对顺序。
// 网关可能在选支之前就需要查找新落盘的 previous_response_id。
export async function refreshReturnSnapshot(ctx, {
  account, session, request, run, incoming, modelId, scope, derived, targetKey, inputDigests, facts = run.turnInput,
}) {
  const { options } = ctx;
  const hub = options.toolBridge;
  const registry = options.conversations;
  const responseId = request.previousResponseId;
  if (!registry?.refreshForReturn || !hub?.invocations?.ledger || options.nativeBridgePrimary === false
    || !options.realtime || options.reuseEnabled === false || (!scope && !responseId)
    || !incoming?.calls.length || incoming.historyOnly || incoming.calls.length !== incoming.results.length
    || incoming.results.some(m => hub.findByCallId?.(m.toolCallId))) return;
  const active = entry => hasLocalActivity(localBridgeActivity(ctx, entry));
  const result = await registry.refreshForReturn(account, {
    scope, derived, responseId, batchHash: hashDigests([...incoming.calls].sort()), signal: run.signal, active,
    verify(entry, ref) {
      if (!entry.useHeadless || entry.orgId !== session.orgId || entry.modelId !== modelId
        || !sameExecutor(entry, run.conversation) || (!responseId && entry.targetKey !== targetKey)) return false;
      if (responseId && !matchesHead(responseRecord(entry, ref.lastUsed, ref.node ?? {}), entry, responseId, run.conversation))
        return false;
      const digests = inputDigests?.() ?? withToolChoice(messageDigestsOf(request.messages), request.toolChoice);
      const input = hostRestartInput(entry, incoming, request.messages, digests, run.clientWorkDir?.trim() ?? "", facts);
      return Boolean(input && hub.invocations.inspectDelivery(entry, input.ids));
    },
  });
  if (result) options.logger?.event?.("host_restart_snapshot", { result, count: incoming.calls.length });
}

async function selectConversation(ctx) {
  const { options, session, run, request, account, modelId, incoming, nativeReturn,
    toolBridge, toolBridgeHub, bridgeClientRoot, reuse } = ctx;
  const { targetKey, toolBridgeActive, hasPending, inputDigests, checks: { declaredKey } } = reuse;
  let resultJam, key;
  const weak = !run.conversationKey && !hasConversationId(run.conversation);
  if (weak) {
    for (const message of incoming && !incoming.historyOnly ? incoming.results : []) {
      const owner = toolBridgeHub?.findByCallId?.(message.toolCallId)?.jamId;
      if (!owner) continue;
      if (resultJam && owner !== resultJam)
        throw new CapyError("invalid_request", "同一请求不能回填多个会话的工具结果");
      resultJam = owner;
    }
  }
  key = run.conversationKey || conversationKeyOf({
    accountKey: account,
    orgId: session.orgId,
    modelId,
    targetKey,
    conversation: run.conversation,
    messages: request.messages,
    allowShort: (toolBridgeActive && toolBridge) || Boolean(resultJam),
    clientWorkDir: bridgeClientRoot || (resultJam && toolBridgeHub.contextOf?.(resultJam)?.clientRoot),
  });
  if (nativeReturn && !resultJam && !reuse.sidechat)
    await refreshReturnSnapshot(ctx, { account, session, request, run, incoming, modelId,
      scope: key, derived: weak, targetKey, inputDigests, facts: reuse.facts });
  const branch = selectIsolatedBranch(ctx, key, weak);
  if (branch) {
    reuse.sidechat = branch;
    key = branch.key;
    if (branch.opening) {
      ctx.incoming = null;
      ctx.nativeReturn = false;
    }
  }
  if (key && weak && !branch) {
    reuse.derived = derivedHistory(key, request.messages, inputDigests());
    key = options.conversations.keyForDerived(reuse.derived, hasPending, resultJam);
    if (!key && !resultJam) throw threadUnavailable("pending");
  } else if (key && (!run.deltaInput || branch) && options.conversations.keyForDeclared) {
    reuse.declaredScope = key;
    // 原桥回填先按已有批次及中断检查点核对，不能提前改变拒收顺序。
    if (!ctx.nativeReturn && options.conversations.store?.matches) reuse.checks.checkDisk(key, true);
    reuse.history = declaredHistory(request.messages, inputDigests(), !ctx.nativeReturn && options.reuseOnCompaction !== false,
      !branch?.opening && Boolean(incoming || latestToolReturn(request.messages, reuse.facts)), reuse.facts);
    key = declaredKey();
    if (!key) throw new CapyError("invalid_request", "存在多个会话分支，请携带所选分支的完整历史或另开会话");
  }
  if (resultJam && !key)
    throw new CapyError("invalid_request", "工具结果与当前会话历史或工作目录不匹配，请携带原会话完整历史");
  reuse.key = key;
  return branch?.opening ? undefined : resultJam;
}

function compactionPrompt({ options, request, promptInstruction, reuse }, candidate) {
  const { facts } = reuse;
  if (candidate.filteredToolHistory && request.messages.some((m, i) => toolHistoryItem(m, i, request.messages, facts)))
    throw unconfirmedToolResult();
  return buildPrompt(promptMessages(request.messages, Boolean(options.toolBridge), { includeUpdates: true, facts }), {
    toolInstruction: promptInstruction, allowTruncation: false, nonce: options.ids.uuid(),
  });
}

// 未装配原生桥时 incoming 为空，仍不能把本轮工具回填当作已完成的保留历史。
function hasCompactionToolReturn({ incoming, toolBridgeHub, request, reuse }) {
  return Boolean(incoming || (!toolBridgeHub && latestToolReturn(request.messages, reuse.facts)));
}

function claimCompaction(ctx, candidate, sameScope) {
  const { options, run, request, modelId, compaction, reuse } = ctx;
  const { declaredScope, hasPending, hasReservation, inputDigests } = reuse;
  if (compaction && sameScope && declaredScope && !run.deltaInput && !hasCompactionToolReturn(ctx)) {
    const input = {
      sessionId: compaction.sessionId, entry: candidate, modelId, messages: request.messages,
      digests: inputDigests(), hasPending, hasReservation,
    };
    const claim = options.compactionBridge.claimSwitch(input);
    if (!claim && options.compactionBridge.wasAttempted?.(input))
      throw localRecoveryConflict("已尝试发送此压缩回合，请核对上次答复和工具状态，避免重复提交。");
    if (claim) {
      compaction.claim = claim;
      reuse.shortPrompt = compactionPrompt(ctx, candidate);
      if (reuse.shortPrompt === null) {
        compaction.claim = undefined;
        claim.release();
      }
    }
  }
}

function planConversation(ctx, candidate, sameScope) {
  const { options, request, run, incoming, nativeReturn, toolBridgeHub, compaction, reuse } = ctx;
  const { history, derived, inputDigests, hasPending, checks: { historyBlocked } } = reuse;
  if (!reuse.sidechat) claimCompaction(ctx, candidate, sameScope);
  if (compaction?.claim) return { action: "compact" };
  const compactionSwitchMode = resolveCompactionSwitchMode(options.compactionSwitchMode);
  const plan = decideTurn(candidate, {
    messages: request.messages, digests: inputDigests(), history, facts: reuse.facts, derived, sameScope, compactionSwitchMode,
    isolated: Boolean(reuse.sidechat && !reuse.sidechat.opening && reuse.sidechat.key === candidate.key),
    restarted: Boolean(history && !nativeReturn && reuse.checks.restarted(candidate)),
    deltaInput: run.deltaInput && !reuse.sidechat, toolReturn: nativeReturn ? incoming : null, now: options.clock.now(),
  });
  const { invalid } = plan;
  if (reuse.sidechat) {
    // 子支仅允许新建或在已核对的原始前缀后续发。禁止在缺失、重放或换支时整段重建。
    if (reuse.sidechat.opening) {
      if (plan.action !== "create" || toolChoiceRequiresCall(request.toolChoice)) throw unconfirmedToolResult();
      reuse.toolBridgeActive = true;
      run.recoveryTextOnly = true;
    } else if (!sameScope || plan.action !== "reuse" || !["matched", "system_shift", "memory_shift"].includes(plan.kind)) {
      throw unconfirmedToolResult();
    } else if (!candidate.heldTool && plan.kind !== "memory_shift") {
      const echo = request.messages.find((_, i) => i >= plan.start && reuse.facts[i].kind === "core");
      if (!candidate.replyHash || replyDigest(echo) !== candidate.replyHash) throw unconfirmedToolResult();
    }
    plan.missing = "reject";
  }
  if (invalid) {
    const { reason, prefixMatch, mismatch } = invalid;
    options.logger?.event?.("reuse_invalid", {
      jamId: candidate.jamId, messages: request.messages.length, sentCount: candidate.sentCount,
      prefixMatch, reason,
      ...(mismatch ? { mismatchIndex: mismatch.index, mismatchRole: mismatch.role } : {}),
    });
    if (hasPending(candidate.jamId)) throw threadUnavailable("pending");
  }
  const branch = freshBranchPlan(ctx, candidate, sameScope, plan);
  if (branch) return branch;
  if (plan.action === "reject") {
    switch (plan.reason) {
      case "derived_changed": throw new CapyError("upstream_unavailable", "等待期间会话历史或挂起工具已变化，请核对后重试");
      case "derived_scope": throw new CapyError("invalid_request", "会话归属与当前请求不匹配");
      case "system_only": throw new CapyError("invalid_request", "仅收到系统上下文变化，请补充本轮用户问题");
      case "repeated_tool": throw repeatedToolReturn(toolBridgeHub, candidate, incoming);
      case "repeated_input": throw new CapyError("invalid_request", "此分支已收到相同输入，请核对最近答复后再继续");
      case "previous_prefix": throw new CapyError("invalid_request", "会话历史已回退到先前发送过的位置，请补充新问题或使用独立会话");
      case "unconfirmed_tool": throw unconfirmedToolResult();
      case "tool_history": throw toolHistoryMismatch();
      case "snapshot_only":
        if (!invalid) throw new CapyError("invalid_request", "仅收到上下文快照，请携带本轮用户问题重试");
        break;
    }
    historyBlocked(candidate, plan.reason, invalid?.mismatch);
  }
  if (plan.action === "compact_switch") {
    if (hasCompactionToolReturn(ctx)) throw unconfirmedToolResult();
    return { ...plan, mode: compactionSwitchMode };
  }
  if (plan.action === "reuse" && !nativeReturn && !run.deltaInput && history && !candidate.heldTool
    && candidate.sentHistory?.rootHash && candidate.sentHistory.rootHash !== hashDigests([ctx.bridgeClientRoot]))
    historyBlocked(candidate, "memory_root");
  return plan;
}

function rebuildConflict() {
  return new CapyError("upstream_unavailable", "会话已由其他请求重建，请核对后重试");
}

function releaseForRebuild({ release, reuse, request }) {
  release();
  reuse.acquired = null;
  reuse.startGeneration = 0;
  reuse.probedState = undefined;
  reuse.recoveredWaiting = false;
  reuse.deltaMessages = request.messages;
}

function dropForRebuild(ctx, candidate, plan, deltaConversation) {
  const { options, reuse } = ctx;
  if (candidate.filteredToolHistory) throw missingRecoveryThread();
  if (plan.missing === "reject") throw threadUnavailable("missing");
  if (plan.missing === "recovery_missing") throw missingRecoveryThread();
  if (plan.missing === "tool_history") throw toolHistoryMismatch();
  // recoverStaleHeldTool 成功时已经解除原映射，不再执行第二次删除。
  if (!reuse.selfHealed && options.conversations.dropIfCurrent(reuse.key, candidate) === false)
    throw rebuildConflict();
  releaseForRebuild(ctx);
  if (deltaConversation && !reuse.selfHealed)
    throw new CapyError("invalid_request", "conversation 对应的线程当前不可复用，请重发完整对话历史");
  return reuse.checks.acquireReplacement();
}

async function recoverTools(ctx, candidate, plan, { allowHostRestart = false } = {}) {
  const { options, request, run, incoming, toolBridgeHub, bridgeClientRoot, responseDirective, cwdNote, reuse } = ctx;
  const { declaredScope, useHeadless, inputDigests, probeState, checks: { checkRecoverySource, rejectRecovery } } = reuse;
  const registry = options.conversations;
  const reject = (reason, counts) => rejectRecovery(candidate, reason, counts);
  if (!declaredScope || run.deltaInput) reject("incomplete_scope");
  if (!useHeadless || !candidate.useHeadless) reject("unmanaged_device");
  if (toolChoiceRequiresCall(request.toolChoice)) reject("tool_required");
  if (run.files?.length) reject("unindexed_files");
  if (!incoming.userTail) reject("no_question");
  if (candidate.recoveryAttempt) reject("already_attempted");
  if (!candidate.heldTool) reject("no_held_tool");
  if (!registry.canRecover(candidate, run.responseId)) reject("branch_unavailable");
  if (!candidate.toolRecovery) {
    if (!(registry.now() - candidate.lastUsed > toolBridgeHub.waitMs)) reject("legacy_wait");
    if (!toolBridgeHub.invocations?.legacyRecoveryReady?.()) reject("legacy_ledger");
  }
  const hostRestart = allowHostRestart || reuse.checks.restarted(candidate);
  const input = recoveryInput(candidate, latestToolReturn(request.messages, candidate, reuse.facts), request.messages, inputDigests(),
    bridgeClientRoot, run.verifiedRoot, reject, { allowHostRestart: hostRestart }, reuse.facts);
  checkRecoverySource(candidate);
  const history = candidate.filteredToolHistory ? withoutToolHistory(input.history) : input.history;
  if (candidate.filteredToolHistory) {
    for (const index of input.selected)
      if (isHistoryImageEcho(request.messages[index], request.messages[index - 1], reuse.facts[index])) input.selected.delete(index);
  }
  const prompt = buildPrompt(promptMessages(history), {
    toolInstruction: [responseDirective, cwdNote, HISTORY_RECOVERY_INSTRUCTION].filter(Boolean).join("\n"),
    nonce: options.ids.uuid(), allowTruncation: false,
  });
  if (prompt === null)
    throw new CapyError("invalid_request", "恢复所需的完整历史过长，已保留原会话。请在新会话中补充必要背景");
  const state = await probeState(candidate, undefined, plan.probe === "read_only");
  if (state !== "idle" && state !== "failed") throw threadUnavailable(state);
  checkRecoverySource(candidate);
  reuse.historyRecovery = { indexes: input.selected, prompt, state };
  reuse.entry = candidate;
  reuse.historyKind = "recovered";
  reuse.toolBridgeActive = true;
  run.recoveryTextOnly = true;
}

// 派生或增量交付缺少一般分支选路证据。失联后只接受原输入、完整助手回声、
// 全批结果和具体追问。快照不能接管工具，隔离线程只接收新增问题。
function minimalBatch(candidate) {
  return ["derived", "incremental"].includes(candidate.toolRecovery?.scope);
}

async function recoverClosedBatch(ctx, candidate, sameScope, prepareDevice) {
  const { incoming, nativeReturn, reuse, options, request, run, bridgeClientRoot } = ctx;
  if (!candidate.heldTool) return false;
  const point = candidate.toolRecovery;
  const activity = activitySnapshot(ctx, candidate);
  const invocations = ctx.toolBridgeHub?.invocations;
  if (nativeReturn && point?.batchId && invocations?.ledger && options.conversations.isHostRestartedHeld?.(candidate)) {
    if (!activity.restarted || !sameScope || reuse.sidechat || !reuse.useHeadless || !candidate.useHeadless
      || !ctx.realtimeAvailable || run.files?.length || toolChoiceRequiresCall(request.toolChoice)
      || !sameExecutor(candidate, run.conversation) || (run.responseId && options.conversations.responses.has(run.responseId)))
      throw unconfirmedToolResult();
    const input = hostRestartInput(candidate, incoming, request.messages, reuse.inputDigests(), bridgeClientRoot, reuse.facts);
    if (!input) throw unconfirmedToolResult();
    const cached = options.device.peek?.(ctx.session);
    let deviceId = cached?.id || candidate.target?.deviceId || "";
    const manifest = invocations.inspectDelivery(candidate, input.ids, undefined, deviceId);
    // 无设备作用域也无目录的旧式直连只能隔离新问题，不能确认裸回填。
    if (!manifest || (!input.indexes.size && !manifest.scoped && !bridgeClientRoot)) throw unconfirmedToolResult();
    // 冷宿主没有已连接的设备时只读已有设备编号。恢复不能触发配对或重新连接旧设备。
    if (manifest.scoped && !deviceId && options.device.storedId) {
      deviceId = await options.device.storedId(ctx.session);
      if (!deviceId) throw unconfirmedToolResult();
    }
    reuse.closedBatch = point;
    reuse.hostRestart = { state: "host_restart_pending", ids: input.ids, stamp: manifest.stamp,
      inputHash: hashDigests(reuse.inputDigests()), deviceId };
    reuse.checks.checkRecoverySource(candidate);
    run.recoveryTextOnly = true;
    if (input.indexes.size) {
      // 无隧道作用域的兼容调用方仍由原来的准备函数选择文字线程目标。
      if (manifest.scoped && !deviceId) throw unconfirmedToolResult();
      const prepareTarget = deviceId ? () => {
        reuse.device = cached?.id ? cached : { id: deviceId };
        reuse.deviceId = deviceId;
        reuse.projectId = candidate.target?.projectId;
        reuse.workspace = candidate.target?.workspace;
      } : prepareDevice;
      await recoverQuestion(ctx, candidate, input.indexes, prepareTarget, "宿主已重载，上次工具结果未转发。");
    } else {
      reuse.localConfirmation = true;
    }
    return true;
  }
  // 客户端引用和会话增量不能因重载实例没有本机待办而抢占交付。
  // 内部按条目恢复声明会话仍可持锁探测 busy，并在无待办和预留时自愈。
  const clientDelta = request.previousResponseId || (run.deltaInput && run.conversation?.conversationId);
  if (point?.batchId && !incoming && !activity.hasOffer && (clientDelta || minimalBatch(candidate)))
    throw unconfirmedToolResult();
  if (!minimalBatch(candidate)) return false;
  if (!sameScope || !ownsBatch(candidate) || candidate.ownerHash !== reuse.ownerHash || activity.recoveryAttempt
    || !["offered", "timed_out", "cancelled"].includes(point.state)) throw unconfirmedToolResult();
  if (!incoming?.userTail || !nativeReturn || activity.hasOffer || (!activity.timedOut && !activity.restarted)) return false;
  const ids = new Set(incoming.calls);
  if (!reuse.useHeadless || !candidate.useHeadless || !ctx.realtimeAvailable || run.files?.length
    || toolChoiceRequiresCall(request.toolChoice) || ids.size !== point.count
    || hashDigests([...ids].sort()) !== point.batchHash || hashDigests([bridgeClientRoot]) !== point.rootHash
    || !options.conversations.canRecover(candidate, run.responseId)) throw unconfirmedToolResult();
  const input = classifyLateToolReturn(candidate, { ids }, request.messages, reuse.inputDigests(), { facts: reuse.facts });
  if (!input?.indexes.size) throw unconfirmedToolResult("请提供能核对本批次的完整历史和新问题。");
  reuse.closedBatch = point;
  await recoverQuestion(ctx, candidate, input.indexes, prepareDevice, "上一次工具操作的结果未确认。");
  run.recoveryTextOnly = true;
  return true;
}

async function recoverQuestion(ctx, candidate, indexes, prepareDevice, note) {
  const { request, reuse, options, run } = ctx;
  const check = () => reuse.checks.checkRecoverySource(candidate);
  check();
  if (toolChoiceRequiresCall(request.toolChoice) || run.files?.length
    || !options.conversations.canRecover(candidate, run.responseId)) throw unconfirmedToolResult();
  const prompt = buildPrompt(Array.from(indexes, i => request.messages[i]), {
    toolInstruction: [ctx.responseDirective, note, HISTORY_RECOVERY_INSTRUCTION].filter(Boolean).join("\n"),
    nonce: options.ids.uuid(), allowTruncation: false,
  });
  if (prompt === null) throw unconfirmedToolResult();
  await prepareDevice();
  check();
  const state = await reuse.probeState(candidate, undefined, true, true);
  if (!["idle", "failed"].includes(state)) throw threadUnavailable(state);
  check();
  reuse.historyRecovery = { indexes, prompt, state };
  reuse.entry = candidate;
  reuse.historyKind = "recovered";
  reuse.toolBridgeActive = true;
}

// 显式取消后原桥仍在。仅给同一交付批次做本地确认，或认领一个独立、只读原线程的文字分支。
async function recoverCancelled(ctx, candidate, sameScope, prepareDevice) {
  const { options, request, run, reuse, toolBridgeHub: hub, offersByEntry, bridgeClientRoot } = ctx;
  const offer = offersByEntry.get(candidate);
  const observe = (decision, notification = false) => {
    try {
      options.logger?.event?.("late_tool_return", {
        host: hub.host, count: offer?.ids.size ?? 0, settlementReason: "upstream_cancel", decision, notification,
      });
    } catch {}
  };
  const minimal = minimalBatch(candidate) && ownsBatch(candidate) && candidate.ownerHash === reuse.ownerHash;
  if (!sameScope || reuse.sidechat || (!minimal && (!reuse.declaredScope || run.deltaInput || run.reuseEntry
    || request.previousResponseId || run.hasPreviousResponseId)) || options.nativeBridgePrimary === false
    || !reuse.useHeadless || !candidate.useHeadless || !offer || candidate.recoveryAttempt) {
    observe("scope_rejected");
    throw unconfirmedToolResult();
  }
  const input = classifyLateToolReturn(candidate, offer, request.messages, reuse.inputDigests(), { facts: reuse.facts });
  if (!input) {
    observe("history_rejected");
    throw unconfirmedToolResult();
  }
  const { indexes, notification } = input;
  const check = () => reuse.checks.checkRecoverySource(candidate);
  reuse.cancelledRecovery = { offer };
  try {
    check();
    if (indexes.size) {
      await recoverQuestion(ctx, candidate, indexes, prepareDevice, "上游已取消之前的工具请求。");
    } else {
      // 自动通知和纯回填不消耗一次性提问机会，也不注册、续订或关闭原桥。
      reuse.localConfirmation = true;
    }
    if (!canResumeCancelledOffer(candidate, offer, { hub, offersByEntry, clientRoot: bridgeClientRoot, markLate: true }))
      throw unconfirmedToolResult();
  } catch (error) {
    observe("blocked", notification);
    throw error;
  }
  run.recoveryTextOnly = true;
  observe(indexes.size ? "question" : "acknowledge", notification);
}

function prepareReuseInput(ctx, candidate, plan, sameScope) {
  const { options, run, request, promptInstruction, reuse } = ctx;
  const { historyBlocked, checkMemorySource } = reuse.checks;
  if (plan.action === "resume_interrupted") {
    resumeInterrupted(ctx, candidate, sameScope);
  } else if (plan.action === "fork") {
    const activity = activitySnapshot(ctx, candidate);
    if (activity.hasReservation || activity.timeoutInterrupting)
      throw threadUnavailable("pending");
    if (!reuse.checks.canFork(candidate, plan))
      historyBlocked(candidate, "branch_unavailable", plan.invalid?.mismatch);
    // 核验后的续聊已有独立的投递视图，其余受保护分支仍剥离全部工具轨迹。
    const protect = candidate.heldTool || candidate.filteredToolHistory;
    const history = reuse.freshHistory ?? (protect ? withoutToolHistory(request.messages, reuse.facts) : request.messages);
    const facts = reuse.freshFacts ?? (history.length === request.messages.length ? reuse.facts : turnFactsOf(history));
    const visible = promptMessages(history, Boolean(options.toolBridge), { facts });
    // 普通首问分支也叫 fresh_branch。只有 freshBranchPlan 核验过的续聊可收缩历史。
    const resume = plan.kind === "fresh_branch" && Boolean(reuse.freshHistory);
    let keptUsers;
    const prompt = buildPrompt(visible, {
      toolInstruction: promptInstruction, nonce: options.ids.uuid(),
      allowTruncation: resume, priorityUserIndex: resume
        ? (visible.length === history.length ? facts.findLastIndex(fact => fact.active) : visible.findLastIndex(isUserPrompt)) : undefined,
      onTruncate: indexes => { keptUsers = indexes; },
    });
    if (protect || keptUsers) {
      if (run.files?.length || run.fileEntries?.some(e => e?.file && (!Number.isSafeInteger(e.messageIndex)
        || e.messageIndex < 0 || e.messageIndex >= request.messages.length))) {
        if (protect) throw unconfirmedToolResult();
        throw new CapyError("invalid_request", "无法核对附件所属的消息，请携带原始附件和本轮问题重试");
      }
      // 剥离和投影都保序。按出现次序映回原下标，同一消息对象可在历史中出现多次。
      const view = keptUsers ? visible : history;
      let index = 0;
      reuse.branchIndexes = new Set();
      request.messages.forEach((m, i) => {
        if (m !== view[index] || (protect && isHistoryImageEcho(m, request.messages[i - 1], reuse.facts[i]))) return;
        if (m.role === "user" && (!keptUsers || keptUsers.has(index))) reuse.branchIndexes.add(i);
        index++;
      });
    }
    if (prompt === null)
      throw new CapyError("invalid_request", "此分支需要完整历史，提示词过长，已保留原会话。请另开会话并补充必要背景");
    reuse.rewind = {
      ...plan, prompt, ...keptUsers ? { truncated: true } : {},
      ...history.length !== request.messages.length ? { filteredToolHistory: true } : {},
    };
  } else if (plan.kind === "memory_shift") {
    if (run.files?.length || run.fileEntries?.some(e => e?.file && (!Number.isSafeInteger(e.messageIndex)
        || e.messageIndex < 0 || e.messageIndex >= request.messages.length)))
      throw new CapyError("invalid_request", "无法核对附件所属的消息，请携带原始附件和本轮问题重试");
    reuse.memoryTurn = plan;
    checkMemorySource(candidate);
  } else {
    reuse.deltaMessages = request.messages.slice(plan.start);
    const deltaFacts = deltaFactsOf(request.messages, reuse.deltaMessages, reuse.facts);
    if (isContextOnly(reuse.deltaMessages, 0, isPassiveUser, deltaFacts)) historyBlocked(candidate, "snapshot_only");
    if (plan.kind !== "repeated") checkReplyEcho(ctx, candidate, reuse.deltaMessages, deltaFacts);
    if (plan.kind !== "reconciled") matchReturn(ctx, candidate, deltaFacts);
  }
}

async function applyConversationPlan(ctx, candidate, plan, sameScope, prepareDevice, deltaConversation) {
  const { options, request, nativeReturn, reuse } = ctx;
  const { key, hasPending, probeState, probeReuse, checks: { checkSwitchSource, checkMemorySource, checkDisk } } = reuse;
  const { invalid } = plan;
  if (plan.action === "create") return;
  if (plan.action === "compact" || plan.action === "compact_switch") {
    const automatic = plan.action === "compact_switch";
    if (automatic) {
      checkSwitchSource(candidate);
      reuse.shortPrompt = compactionPrompt(ctx, candidate);
      if (reuse.shortPrompt === null)
        throw new CapyError("invalid_request", "压缩后的完整历史过长，无法无损切换线程，已保留原会话。请进一步压缩后重试");
    }
    const state = await probeState(candidate, undefined, true, true);
    if (automatic && state === "missing") {
      checkSwitchSource(candidate);
      return dropForRebuild(ctx, candidate, plan, deltaConversation);
    }
    if (state !== "idle" && state !== "failed") throw threadUnavailable(state);
    checkSwitchSource(candidate);
    if (automatic) {
      reuse.autoCompactionSwitch = true;
      options.logger?.event?.("compaction_auto_switched", {
        jamId: candidate.jamId, mode: plan.mode, oldSentCount: candidate.sentCount, messages: request.messages.length,
      });
    }
    reuse.entry = candidate;
    reuse.historyKind = "compacted";
    return;
  }
  if (plan.action === "replace") return dropForRebuild(ctx, candidate, plan, deltaConversation);
  if (plan.action === "recover_tools") return recoverTools(ctx, candidate, plan);
  if (plan.action === "reuse" && sameScope && nativeReturn && ctx.incoming?.userTail && !ctx.incoming.historyOnly
      && reuse.declaredScope && !ctx.run.deltaInput && reuse.checks.restarted(candidate)) {
    options.logger?.event?.("host_restart_recovery", { jamId: candidate.jamId, kind: plan.kind });
    return recoverTools(ctx, candidate, { ...plan, probe: "read_only" }, { allowHostRestart: true });
  }

  prepareReuseInput(ctx, candidate, plan, sameScope);
  if (nativeReturn && !reuse.returnBatch) checkDisk();
  if (nativeReturn) await prepareDevice();
  const shouldProbe = !reuse.returnBatch && plan.probe !== "none" && (plan.probe !== "after_return"
    || reuse.timedOutRecovery || needsReuseProbe(candidate, options.clock.now()));
  const state = shouldProbe ? await probeReuse(candidate, undefined, plan.probe === "read_only") : undefined;
  if (invalid && hasPending(candidate.jamId)) throw threadUnavailable("pending");
  if (!shouldProbe || state === "idle" || state === "failed") {
    if (reuse.memoryTurn) {
      checkMemorySource(candidate);
      reuse.deltaMessages = plan.indexes.map(i => request.messages[i]);
    }
    reuse.entry = candidate;
    reuse.reused = plan.action !== "fork";
    reuse.matchedPrefix = plan.kind === "matched";
    reuse.historyKind = plan.kind;
    if (plan.kind === "reconciled") {
      reuse.compactionNotice = "（客户端历史有变化，可能已压缩或整理，也可能经过编辑。请以本轮用户提供的信息为准。）";
      options.logger?.event?.("reuse_compaction_reconciled", { jamId: candidate.jamId, oldSentCount: candidate.sentCount, messages: request.messages.length, tail: plan.length });
    }
  } else if (state === "missing") {
    return dropForRebuild(ctx, candidate, plan, deltaConversation);
  } else if (!reuse.sidechat && !invalid && state === "busy" && recoverStaleHeldTool(options, key, candidate, reuse.hasReservation)) {
    reuse.selfHealed = true;
    return dropForRebuild(ctx, candidate, plan, deltaConversation);
  } else {
    throw threadUnavailable(state);
  }
}

async function reuseConversation(ctx) {
  const { session, run, options, resolveTarget, nativeReturn, acquire, release, reuse } = ctx;
  const { assertCurrent, declaredKey, checkDisk } = reuse.checks;
  const deltaConversation = run.deltaInput === true && Boolean(run.conversation?.conversationId);
  if (deltaConversation) requireReuse(ctx);

  const target = await resolveTarget(session, run);
  const targetKey = targetKeyOf(target);
  const targetDeviceId = target?.deviceId;
  const useHeadless = !targetDeviceId || await options.device.owns?.(session, targetDeviceId);
  Object.assign(reuse, { target, targetKey, useHeadless });
  let devicePrepared = false;
  const prepareDevice = async () => {
    reuse.device = useHeadless ? await options.device.ensure(session, run.signal) : null;
    reuse.deviceId = targetDeviceId || reuse.device.id;
    if (reuse.acquired) assertCurrent(reuse.acquired.entry);
    devicePrepared = true;
  };
  // 回填需要先核对锁、历史与本机交付关系。普通请求保留原来的设备准备顺序。
  if (!nativeReturn) await prepareDevice();
  reuse.projectId = target?.projectId;
  reuse.workspace = target?.workspace;
  const resultJam = reuse.reuseAllowed ? await selectConversation(ctx) : undefined;
  const { key, declaredScope } = reuse;
  if (key) {
    const acquired = await acquire(key);
    reuse.acquired = acquired;
    reuse.startGeneration = acquired.entry?.generation ?? 0;
    if (acquired.busy) {
      options.logger?.event?.("reuse_busy", { jamId: acquired.entry?.jamId ?? "", heldTool: acquired.entry?.heldTool === true });
      release();
      reuse.acquired = null;
      throw threadUnavailable("local");
    }
    if (reuse.selfHealed) {
      if (acquired.entry.jamId) throw rebuildConflict();
      assertCurrent(acquired.entry);
    }
    if (declaredScope && declaredKey() !== key)
      throw new CapyError("invalid_request", "等待期间会话分支已变化，请核对最近答复后再继续");
    if (!ctx.nativeReturn) checkDisk();
    if (resultJam && acquired.entry?.jamId !== resultJam)
      throw new CapyError("invalid_request", "工具结果对应的会话已变化");
    const candidate = acquired.entry;
    if (nativeReturn && !ctx.nativeReturn) await prepareDevice();
    if (candidate.jamId) checkRecoveryRoot(ctx, candidate);
    const sameScope = matchesBranchTarget(ctx, candidate);
    if (hasCancelledOffer(ctx.toolBridgeHub, candidate))
      return recoverCancelled(ctx, candidate, sameScope, prepareDevice);
    if (await recoverClosedBatch(ctx, candidate, sameScope, prepareDevice)) return;
    const plan = planConversation(ctx, candidate, sameScope);
    await applyConversationPlan(ctx, candidate, plan, sameScope, prepareDevice, deltaConversation);
  }
  if (reuse.historyRecovery && !devicePrepared) await prepareDevice();
  if (nativeReturn && !devicePrepared) throw unconfirmedToolResult();
  if (!key && (isContextOnly(ctx.request.messages, 0, isPassiveUser, reuse.facts) || hasPassiveOnlyTail(ctx.request.messages, reuse.facts)))
    throw historyBlockError({}, "snapshot_only");
}

// 一个对象对应一次请求。stream 持有并最终释放租约，复用阶段仅在放弃当前映射时提前释放。
// 返回的 checks 在上传、广告预检和提交前沿用，始终从 reuse.acquired 取当前租约。
export async function prepareTurnReuse({
  options, request, session, run, compaction, account, withJwt, modelId, acquire, release,
  resolveTarget, readThreadDetail, threadState, offersByEntry, timeoutInterrupts,
  realtimeClient = options.realtime, realtimeAvailable, requestNo, toolBridgeHub = options.toolBridge,
  toolBridge, bridgeClientRoot, promptInstruction, responseDirective, cwdNote,
}) {
  const facts = turnFactsOf(request.messages, run.turnInput);
  const hasPending = jamId => {
    // 选路也会查询其他分支。只结算已取得租约的当前 jam，父桥和竞争者保持只读。
    if (jamId && reuse.acquired?.entry?.jamId === jamId && !reuse.acquired.busy && reuse.acquired.isCurrent?.() === true
      && !options.conversations?.persistedHeld?.has(reuse.acquired.entry))
      toolBridgeHub?.sweepAbandoned?.(jamId);
    return Boolean(toolBridgeHub?.hasPending?.(jamId) || toolBridgeHub?.pendingFor?.(jamId)?.length);
  };
  // 设备请求可能已在隧道登记，但尚未进入工具桥队列。
  const hasReservation = jamId => toolBridgeHub?.invocations?.hasPendingForJam?.(jamId);
  const sidechat = inspectSidechat(request.messages, facts);
  if (sidechat && (run.deltaInput || run.reuseEntry || request.previousResponseId || !options.conversations
    || options.reuseEnabled === false || !toolBridgeHub || !realtimeAvailable || options.nativeBridgePrimary === false))
    throw unconfirmedToolResult();
  const incoming = !sidechat?.opening && toolBridgeHub && realtimeClient ? latestToolReturn(request.messages, facts) : null;
  const nativeReturn = incoming && options.nativeBridgePrimary !== false;
  if (nativeReturn && !incoming.userTail && !realtimeAvailable)
    throw new CapyError("upstream_unavailable", "Capy 实时通道暂时不可用，请稍后重试");
  let digests;
  const reuse = {
    facts, hasPending, hasReservation, sidechat,
    ownerHash: !request.previousResponseId && !run.conversation && run.reuseEntry?.ownerHash || executorHash(run.conversation),
    inputDigests: () => (digests ??= withToolChoice(compaction?.digests ?? messageDigestsOf(request.messages), request.toolChoice)),
    toolBridgeActive: Boolean(toolBridgeHub && realtimeAvailable && Array.isArray(request.tools)),
    reuseAllowed: Boolean(options.conversations && options.reuseEnabled !== false && realtimeAvailable),
    hadReuseEntry: Boolean(run.reuseEntry),
    acquired: null, entry: null, key: "", startGeneration: 0, device: null, deviceId: "",
    deltaMessages: request.messages, historyKind: "incremental", compactionNotice: "",
    reused: false, matchedPrefix: false, selfHealed: false, recoveredWaiting: false,
  };
  const ctx = {
    options, request, session, run, compaction, account, withJwt, modelId, acquire, release,
    resolveTarget, readThreadDetail, threadState, offersByEntry, timeoutInterrupts,
    realtimeClient, realtimeAvailable, requestNo, toolBridgeHub, toolBridge, bridgeClientRoot,
    promptInstruction, responseDirective, cwdNote, incoming, nativeReturn, reuse,
  };
  reuse.checks = createReuseChecks(ctx);
  Object.assign(reuse, createProbe(ctx));
  if (request.previousResponseId && !run.reuseEntry) throw incoming ? unconfirmedToolResult() : previousUnavailable();
  if (run.reuseEntry) await reusePrevious(ctx, run.reuseEntry);
  if (!reuse.reused && !reuse.historyRecovery && !reuse.localConfirmation) await reuseConversation(ctx);

  const { hadReuseEntry, entry, reused, deltaMessages, matchedPrefix, interruptedRecovery,
    timedOutRecovery, historyRecovery, returnBatch } = reuse;
  // 已发前缀只覆盖上轮输入，不含上轮答复。增量、重写或缺答复后，即使下一次前缀
  // 再次匹配，也不能证明这份历史足以重建旧线程。附件的载荷也不在前缀哈希里。
  const incremental = Boolean(hadReuseEntry || (run.deltaInput && !reuse.sidechat));
  if (interruptedRecovery) reuse.historyKind = "after_tool_error";
  if (timedOutRecovery) reuse.checks.recheckRecovery(entry);
  const switchClaim = compaction?.claim;
  const historyComplete = !reuse.sidechat && !switchClaim && !reuse.autoCompactionSwitch && !historyRecovery && !incremental
    && !reuse.rewind?.truncated && !reuse.rewind?.filteredToolHistory && !entry?.filteredToolHistory
    && !(reuse.rewind && entry.heldTool && request.messages.some(m => m.role === "tool"))
    && !run.uploadFiles && !run.fileEntries?.length && !run.files?.length
    && (!reused || (entry.rotationHistoryComplete === true && matchedPrefix
      && Boolean(entry.replyHash) && replyDigest(deltaMessages[0]) === entry.replyHash));
  // 即使上游报告 idle，本地已交付的工具也可能仍在执行。不能用普通新消息覆盖其上下文。
  if (reused && entry.heldTool && hasPending(entry.jamId) && !returnBatch)
    throw threadUnavailable("pending");
  return Object.assign(reuse, { incremental, historyComplete, switchClaim });
}
