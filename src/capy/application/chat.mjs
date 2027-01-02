import { accountKey } from "../domain/account.mjs";
import { CapyError, unconfirmedToolResult } from "../domain/errors.mjs";
import { threadUnavailable } from "./thread-state.mjs";
import { isSessionExpired, withFreshJwt } from "./session-jwt.mjs";
import {
  cancelJam, createJwtCache, jamFailure, preflightThreadAd, readThreadDetail, recoverWaitingThread,
  streamCompactionSummary, threadState, waitForIdle,
} from "./thread-ops.mjs";
import { messageDigestsOf } from "./conversation.mjs";
import {
  LATE_RETURN_NOTICE, RESTART_RETURN_NOTICE, latestToolReturn, recoverStaleHeldTool, settledHistory, verifyToolReturn,
} from "./tool-recovery.mjs";
import { prepareTurnReuse } from "./turn-reuse.mjs";
import { hasSyntheticToolResultInFacts, turnFactsOf } from "./turn-projection.mjs";
import { beginThreadTransition } from "./thread-transition.mjs";
import { prepareContextRotation, rotationConfigOf } from "./context-rotation.mjs";
import { buildTurnPrompt, filterSuppliedFiles, selectAttachmentScope } from "./turn-prompt.mjs";
import { toolFollowUp, watchDeviceStall } from "./tool-session.mjs";
import { bridgeContextBlockReason, resolveToolTrackStrategy } from "./legacy-tool-envelope.mjs";
import { streamThreadTurn, withTurnLease } from "./turn-stream.mjs";
import { resolveAdsResumeConfig } from "./ads-resume.mjs";

export { latestToolReturn, recoverStaleHeldTool };

const ATTACHMENTS_READY = Symbol("attachments-ready");
const DEFAULT_TIMEOUT_INTERRUPT_MS = 5000;

function timeoutSignal(timeoutMs) {
  if (typeof AbortSignal.timeout === "function")
    return { signal: AbortSignal.timeout(timeoutMs), dispose() {} };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), timeoutMs);
  timer.unref?.();
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
}

function untilAbort(pending, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    Promise.resolve(pending).then(value => finish(resolve, value), error => finish(reject, error));
  });
}

async function prepareTransition({ options, session, request, run, withJwt, release, track, reuse }) {
  const { bridgeClientRoot, promptInstruction } = track;
  const {
    entry, key, derived, rewind, historyRecovery, switchClaim, shortPrompt, incremental,
    historyComplete, hasPending, inputDigests, probedState, recoveredWaiting, probeState,
  } = reuse;
  const compacting = switchClaim || reuse.autoCompactionSwitch;
  const { assertCurrent, checkSwitchSource, checkRecoverySource, checkDisk, canFork } = reuse.checks;
  const checkForkSource = source => {
    assertCurrent(source);
    checkDisk();
  };
  const startTransition = (kind, prompt) => beginThreadTransition({
    kind, prompt, source: entry, responseId: run.responseId, rewind, recoveryState: historyRecovery?.state,
    session, options, release, checkSource: compacting ? checkSwitchSource : historyRecovery ? checkRecoverySource
      : rewind ? checkForkSource : assertCurrent,
    hasPending, canFork, messages: request.messages, digests: inputDigests(), clientRoot: bridgeClientRoot,
    derived: derived?.snapshot, historyComplete, facts: reuse.facts,
  });
  let transition = compacting ? startTransition("rotated", shortPrompt)
    : rewind ? startTransition(rewind.kind, rewind.prompt)
    : historyRecovery ? startTransition("recovered", historyRecovery.prompt) : undefined;
  const rotation = rotationConfigOf(options);
  if (reuse.reused && (rotation.rotateEnabled || rotation.warnEnabled)) {
    // 预检失败时尚未发送，不能走发送失败的结算去改写历史或清除 held 标记。
    try {
      await prepareContextRotation({
        options, config: rotation, entry, run, session, withJwt, messages: request.messages, promptInstruction,
        key, acquired: reuse.acquired, incremental, historyComplete, recoveredWaiting, probedState,
        hasPending, assertCurrent, probeState,
        startRotation: prompt => {
          transition = startTransition("rotated", prompt);
          reuse.reused = false;
          reuse.deltaMessages = request.messages;
          return transition;
        },
      });
      assertCurrent(entry);
    } catch (error) {
      transition?.fail();
      throw error;
    }
  }
  return transition;
}

// 上传可能刷新会话。发送时若发现旧线程不存在，补传历史也沿用同一个上下文和新租约。
async function* prepareAttachments(ctx, preflightFiles) {
  const { request, run, session, chat, reuse, continuation, attachmentTypes } = ctx;
  const { deltaMessages, rewind, interruptedRecovery, timedOutRecovery, historyRecovery, memoryTurn, hasPending } = reuse;
  const { assertCurrent } = reuse.checks;
  // 只保留当前映射已投递的编号与类型，不用上传缓存查本机路径，也不写入快照。
  const prepareFileTypes = (files) => {
    attachmentTypes.clear();
    if (reuse.reused) {
      for (const [id, type] of chat.attachmentTypesByEntry.get(reuse.entry) ?? [])
        attachmentTypes.set(id, type);
    }
    for (const file of files) {
      if (file?.fileId) attachmentTypes.set(file.fileId, file.mediaType ?? "");
    }
    while (attachmentTypes.size > 256) attachmentTypes.delete(attachmentTypes.keys().next().value);
  };
  const followUp = reuse.returnBatch?.followUp;
  const { selectedIndexes, deltaStart } = followUp
    ? { selectedIndexes: followUp.indexes, deltaStart: followUp.indexes.values().next().value }
    : selectAttachmentScope({
      sidechat: reuse.sidechat, branchIndexes: reuse.branchIndexes, facts: reuse.facts,
      messages: request.messages, deltaMessages, reused: reuse.reused, interruptedRecovery, timedOutRecovery, historyRecovery, memoryTurn,
    });
  const uploadRange = async (start, end) => {
    const files = await run.uploadFiles(start, end, selectedIndexes);
    run.signal?.throwIfAborted();
    // 大附件传输可能超过会话缓存的有效期。正常命中时不增加网络请求。
    if (files.length) await chat.sessionJwt(session, run.signal);
    if (reuse.acquired) assertCurrent(reuse.acquired.entry);
    if (continuation) ctx.recheckReturn();
    else if ((reuse.reused || rewind) && hasPending(reuse.entry.jamId)) throw threadUnavailable("pending");
    return files;
  };
  // 首次上传失败时尚未投递，交给 stream 的 finally 解锁，不改写历史或桥接状态。
  ctx.files = continuation && !followUp ? [] : run.uploadFiles ? await uploadRange(deltaStart)
    : filterSuppliedFiles(run, deltaStart, selectedIndexes);
  if (preflightFiles) {
    yield ATTACHMENTS_READY;
    run.signal?.throwIfAborted();
    if (reuse.acquired) assertCurrent(reuse.acquired.entry);
    if (reuse.reused && !continuation && hasPending(reuse.entry.jamId)) throw threadUnavailable("pending");
  }
  prepareFileTypes(ctx.files);
  ctx.restoreHistoryFiles = async () => {
    if (run.uploadFiles) {
      const history = await uploadRange(0, deltaStart);
      ctx.files = history.concat(ctx.files);
    } else {
      ctx.files = filterSuppliedFiles(run, 0, selectedIndexes);
    }
    prepareFileTypes(ctx.files);
  };
}

async function preflightRecovery({ chat, options, reuse, session, withJwt, run, adsModel }) {
  const { entry, device, deviceId, historyKind, interruptedRecovery, timedOutRecovery } = reuse;
  const { checkMemorySource, checkInterruptedSource, historyBlocked, recheckRecovery, deviceOffline } = reuse.checks;
  // 换位只能在原线程续发。上传、流前暂停及广告预检都可能让已核对的映射过时。
  if (historyKind === "memory_shift") {
    checkMemorySource(entry);
    if (adsModel) {
      await chat.preflightThreadAd(session, withJwt, entry.jamId, run.signal);
      checkMemorySource(entry);
    }
  }
  if (interruptedRecovery) {
    checkInterruptedSource(entry);
    if (adsModel) {
      await chat.preflightThreadAd(session, withJwt, entry.jamId, run.signal);
      checkInterruptedSource(entry);
    }
    if (!device?.id || deviceId !== device.id || deviceOffline()) throw threadUnavailable("offline");
    if (!options.conversations.claimInterruptedTurn(entry, interruptedRecovery.point))
      historyBlocked(entry, "claim_failed");
  }
  if (timedOutRecovery) {
    recheckRecovery(entry);
    if (adsModel) {
      await chat.preflightThreadAd(session, withJwt, entry.jamId, run.signal);
      recheckRecovery(entry);
    }
    // 一旦开始投递就不能以相同的超时凭据再发一次，网络失败也无法证明未送达。
    chat.offersByEntry.delete(entry);
  }
}

export class ChatUseCase {
  options;
  attachmentTypesByEntry = new WeakMap();
  // 原地续聊专用。落盘核对点不能接管原桥或补交结果。
  offersByEntry = new WeakMap();
  timeoutInterrupts = new Set();
  jwtCache;
  jwtInflight;
  invalidate;
  withFreshJwt;
  #getSessionJwt;
  constructor(options) {
    this.options = options;
    const cache = createJwtCache({ app: options.app, clock: options.clock });
    this.jwtCache = cache.jwtCache;
    this.jwtInflight = cache.jwtInflight;
    this.#getSessionJwt = cache.sessionJwt;
    this.invalidate = cache.invalidate;
    this.withFreshJwt = withFreshJwt.bind(null, this);
  }
  // 每回合读取一次热开关，等待中的回合沿用自己的窗口和打开策略。
  adsResumeConfig() {
    const { adsResume } = this.options;
    const config = typeof adsResume === "function" ? adsResume() : adsResume;
    return resolveAdsResumeConfig(typeof config === "boolean" ? { waitOnAds: config } : config ?? {});
  }
  async resolveTarget(session, run) {
    if (this.options.projectId || this.options.workspace || this.options.deviceId) {
      return {
        projectId: this.options.projectId,
        deviceId: this.options.deviceId,
        workspace: this.options.workspace,
      };
    }
    if (!run.workDir || !this.options.workspaceResolver)
      return undefined;
    const headlessDeviceId = await this.options.device.storedId?.(session)
      || this.options.device.peek?.(session)?.id
      || "";
    try {
      return await this.withFreshJwt(session, run.signal, jwt =>
        this.options.workspaceResolver.resolve(session, jwt, run.workDir, run.signal, { headlessDeviceId }));
    } catch (error) {
      if (isSessionExpired(error)) throw error;
      return undefined;
    }
  }
  registerBridgeContext(jamId, session, request, clientTools, reason, clientRoot = "", attachmentTypes, ownerHash, delivery) {
    const hub = this.options.toolBridge;
    if (!hub || !jamId)
      return null;
    const active = hub.contextOf?.(jamId);
    if ((active?.ownerHash && active.ownerHash !== ownerHash)
      || (delivery?.offer?.proof && active?.delivery !== delivery.offer.proof))
      throw unconfirmedToolResult();
    const context = hub.register(jamId, {
      attachmentTypes, ownerHash,
      // 只有匹配工具结果的续轮可能省略声明，此时沿用本 jam 仍在等待的上下文。
      clientTools: request.tools === undefined ? undefined : clientTools,
      ...(request.clientCapabilities !== undefined ? { clientCapabilities: request.clientCapabilities } : {}),
      clientRoot: clientRoot || undefined,
      toolChoice: request.toolChoice,
      recoveryTextOnly: request.recoveryTextOnly === true,
      parallel: request.parallelToolCalls,
      onTimeout: () => {
        this.timeoutInterrupts.add(jamId);
        const offered = context.recoveryOffer;
        void this.interruptJamForTimeout(session, jamId).then(() => {
          if (offered && hub.invocations?.allTimedOut?.(jamId, offered.ids))
            this.options.conversations?.markToolTimeout(offered.entry, offered.checkpoint);
        }).finally(() => this.timeoutInterrupts.delete(jamId));
      }
    });
    const blockReason = bridgeContextBlockReason(this.options, context?.clientTools ?? clientTools, reason);
    this.options.nativeToolGuard?.block(jamId, blockReason);
    return context;
  }
  async interruptJamForTimeout(session, jamId) {
    const configured = Number(this.options.timeoutInterruptMs);
    const timeoutMs = Number.isFinite(configured) && configured > 0
      ? Math.floor(configured) : DEFAULT_TIMEOUT_INTERRUPT_MS;
    const timeout = timeoutSignal(timeoutMs);
    try {
      await untilAbort(this.withFreshJwt(session, timeout.signal, jwt =>
        this.options.app.interruptJam(jwt, session.orgId, jamId, timeout.signal, session.clientId)), timeout.signal);
    } catch {}
    finally {
      timeout.dispose();
    }
  }
  // 入口先等首次上传确认再返回 SSE 响应。只在这里消费准备标记，不等首个模型事件。
  async openAttachmentStream(session, request, run) {
    const events = this.stream(session, request, run, true);
    const first = await events.next();
    if (first.value !== ATTACHMENTS_READY) {
      await events.return();
      throw new CapyError("upstream_error", "附件准备阶段异常结束");
    }
    return events;
  }
  // 网关需要在查找旧引用和识别工具信封前知道是否为摘要。直接使用 stream 时在这里做同一份核对。
  prepareCompaction(conversation, modelId, messages) {
    const sessionId = conversation?.sessionId;
    if (!sessionId || !this.options.compactionBridge) return;
    const digests = messageDigestsOf(messages);
    const summary = this.options.compactionBridge.matchSummary({ sessionId, modelId, messages, digests });
    return { sessionId, digests, summary: Boolean(summary) };
  }
  async* streamCompactionSummary(session, request, run, preflightFiles, modelId) {
    yield* streamCompactionSummary(this.options, {
      sessionJwt: this.sessionJwt.bind(this),
      withJwt: this.withFreshJwt.bind(null, session),
      resolveTarget: this.resolveTarget.bind(this),
      jamFailure: this.jamFailure.bind(this),
      attachmentsReady: ATTACHMENTS_READY,
    }, session, request, run, preflightFiles, modelId);
  }
  async* stream(session, request, run = {}, preflightFiles = false) {
    const compaction = this.options.compactionBridge && (run.compaction
      ?? this.prepareCompaction(run.conversation, run.modelId ?? request.model, request.messages));
    if (!compaction?.summary && request.previousResponseId && run.reuseEntry
      && !this.options.conversations?.isCurrentResponse?.(request.previousResponseId, run.reuseEntry, run.conversation)) {
      const reason = "previous_response_id 已失效，请去掉引用并重发完整对话历史。";
      if (latestToolReturn(request.messages, run.turnInput)) throw unconfirmedToolResult(reason);
      throw new CapyError("invalid_request", reason);
    }
    yield* withTurnLease({ options: this.options, run, compaction }, (acquire, release) =>
      this.streamTurn(session, request, run, acquire, release, preflightFiles, compaction));
  }
  async* streamTurn(session, request, run, acquire, release, preflightFiles, compaction) {
    if (compaction?.summary) {
      if (hasSyntheticToolResultInFacts(turnFactsOf(request.messages, run.turnInput)))
        throw new CapyError("invalid_request", "侧边对话继承的工具历史无法直接用于摘要");
      yield* this.streamCompactionSummary(session, request, run, preflightFiles, run.modelId ?? request.model);
      return;
    }
    // 保留入口鉴权。排队、探测和上传之后，每次请求都从本会话重新取有效票。
    await this.sessionJwt(session, run.signal);
    const withJwt = this.withFreshJwt.bind(null, session);
    run.realUsage = {};
    run.contextBefore = undefined;
    const account = accountKey(session);
    const modelId = run.modelId ?? request.model;
    const adsModel = run.adsModel === true || /-ads$/iu.test(modelId);
    const track = resolveToolTrackStrategy({ options: this.options, request, run });
    const reuse = await prepareTurnReuse({
      ...track, options: this.options, request, session, run, compaction, account, withJwt, modelId, acquire, release,
      resolveTarget: this.resolveTarget.bind(this), readThreadDetail: this.readThreadDetail.bind(this),
      threadState: this.threadState.bind(this), offersByEntry: this.offersByEntry, timeoutInterrupts: this.timeoutInterrupts,
    });
    if (reuse.localConfirmation) {
      if (preflightFiles) yield ATTACHMENTS_READY;
      const { entry } = reuse.acquired;
      if (reuse.hostRestart) {
        const settled = settledHistory(request.messages, reuse.inputDigests());
        reuse.checks.consumeRestart(entry);
        if (!this.options.conversations.commitRestartReturn(entry, reuse.closedBatch, settled, RESTART_RETURN_NOTICE, run.responseId))
          throw unconfirmedToolResult("未能保存本地回填确认。");
        run.historyKind = "host_restart_return";
      } else {
        reuse.checks.checkRecoverySource(entry);
        reuse.cancelledRecovery.offer.acknowledged = true;
        run.historyKind = "late_tool_return";
      }
      release();
      yield { type: "delta", text: reuse.hostRestart ? RESTART_RETURN_NOTICE : LATE_RETURN_NOTICE };
      yield { type: "done" };
      return;
    }
    const continuation = Boolean(reuse.returnBatch?.results.length);
    if (continuation && reuse.returnBatch.userTail)
      reuse.returnBatch.followUp = toolFollowUp(reuse.returnBatch.results, request.messages, reuse.facts);
    const ctx = {
      chat: this, options: this.options, session, request, run, withJwt, account, modelId, adsModel, compaction,
      release, track, reuse, continuation, attachmentTypes: new Map(),
      adsResume: this.adsResumeConfig(), openUrl: this.options.openUrl,
      ...track.delivery(reuse.toolBridgeActive, continuation),
    };
    ctx.transition = await prepareTransition(ctx);
    if (reuse.autoCompactionSwitch) {
      // 自动切换的认领仅在本请求内有效。沿用投递层的创建前复核、禁重试和返回编号校验。
      const { entry, startGeneration } = reuse;
      const { jamId, prefixHash, replyHash } = entry;
      const claim = {
        confirm: () => ctx.compaction.claim === claim && entry.generation === startGeneration
          && entry.jamId === jamId && entry.prefixHash === prefixHash && entry.replyHash === replyHash,
      };
      ctx.compaction = { claim };
      reuse.switchClaim = claim;
    }
    const { prompt, reused, entry } = buildTurnPrompt({
      ...track, ...reuse, request, run, continuation, transition: ctx.transition, ids: this.options.ids,
    });
    ctx.prompt = prompt;
    reuse.reused = reused;
    reuse.entry = entry;

    // 在上传、流前暂停和重新订阅后分别复核，不能把失效的回填转成普通消息。
    ctx.recheckReturn = () => {
      reuse.checks.assertCurrent(entry);
      verifyToolReturn(track.toolBridgeHub, entry, reuse.returnBatch, reuse.incremental, reuse.delivery);
      if (run.currentClientRoot && run.currentClientRoot() !== track.bridgeClientRoot) throw unconfirmedToolResult();
    };
    yield* prepareAttachments(ctx, preflightFiles);
    if (continuation) ctx.recheckReturn();
    if (reuse.historyKind === "memory_shift" || reuse.interruptedRecovery || reuse.timedOutRecovery)
      await preflightRecovery(ctx);
    yield* streamThreadTurn(ctx);
  }
  watchDeviceStall(events, session, { signal, clock = this.options.deviceStallClock } = {}) {
    const { deviceOfflineGraceMs, device, logger } = this.options;
    return watchDeviceStall(events, session, { deviceOfflineGraceMs, device, logger, signal, clock });
  }
  async readThreadDetail(auth, orgId, jamId, signal, clientId) {
    return readThreadDetail(this.options, auth, orgId, jamId, signal, clientId);
  }
  async threadState(auth, orgId, jamId, signal, clientId = "", { lease, prefetched, readOnly, probe = { reads: 0 }, deviceOffline, singleRead } = {}) {
    return threadState({
      toolBridge: this.options.toolBridge,
      readThreadDetail: this.readThreadDetail.bind(this),
      recoverWaitingThread: this.recoverWaitingThread.bind(this),
    }, auth, orgId, jamId, signal, clientId, { lease, prefetched, readOnly, probe, deviceOffline, singleRead });
  }
  async recoverWaitingThread(auth, orgId, jamId, signal, clientId) {
    return recoverWaitingThread(this.options, auth, orgId, jamId, signal, clientId);
  }
  async waitForIdle(auth, orgId, jamId, signal, clientId = "") {
    return waitForIdle(this.options, auth, orgId, jamId, signal, clientId);
  }
  async jamFailure(auth, orgId, jamId, signal, clientId = "") {
    return jamFailure(this.options, auth, orgId, jamId, signal, clientId);
  }
  async preflightThreadAd(session, auth, jamId, signal) {
    return preflightThreadAd(this.options, session, auth, jamId, signal);
  }
  async cancel(session, jamId) {
    return cancelJam(this.options, this, session, jamId);
  }
  async sessionJwt(session, signal, options) {
    return this.#getSessionJwt(session, signal, options);
  }
}
