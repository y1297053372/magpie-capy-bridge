import { buildPrompt, fitPromptText } from "../domain/chat.mjs";
import { CapyError, isAccountSuspended, isAdsNotLoadedError, isAdsNotLoadedMessage, missingFinalReply, unconfirmedToolResult } from "../domain/errors.mjs";
import { compactMetadata } from "../adapters/capy/realtime-events.mjs";
import { PublicSseNormalizer, waitWithKeepalive } from "./stream.mjs";
import { runWithAdsResume } from "./ads-resume.mjs";
import { threadUnavailable } from "./thread-state.mjs";
import {
  askError, errorMessage, findPostSendCompaction, isAbort, isEmptyReplyError, isMissingThreadError, onceRelease, recordUsage,
} from "./thread-ops.mjs";
import { createNativeToolTracker, createToolBridgeLifecycle } from "./tool-session.mjs";
import { invocationScopeOf } from "./invocations.mjs";
import { deliveryMatches } from "./tool-recovery.mjs";
import { finalizeTurnThread, sealToolCalls } from "./turn-finalize.mjs";
import { extractUserFollowupText, HISTORY_RECOVERY_INSTRUCTION, HISTORY_RECOVERY_NOTICE } from "./turn-prompt.mjs";
import { missingRecoveryThread } from "./turn-reuse.mjs";
import { hashDigests } from "./conversation.mjs";
import { promptMessages } from "./turn-projection.mjs";
import { sniffToolStream } from "./tool-sniff.mjs";
import { validateToolTrackCalls } from "./legacy-tool-envelope.mjs";

function isAdsBlocked(error) {
  return isAdsNotLoadedError(error) || error?.detail === "ads_not_loaded" || error?.code === "ads_not_loaded"
    || isAdsNotLoadedMessage(error?.message);
}

// 同一复用键的上一轮可能还在跑工具（实测工具轮次可持续数分钟）。
// 等待太短会把并发请求直接拒成 503，客户端重试后仍撞同一把锁。
// 默认等 90 秒让上一轮收尾，可用环境变量调整（0 = 不等待，立即拒绝）。
export function turnLeaseWaitMs(env = process.env) {
  const raw = Number(env.MAGPIE_CAPY_TURN_LEASE_WAIT_MS);
  if (!Number.isFinite(raw) || raw < 0) return 90000;
  return Math.min(raw, 600000);
}

// 覆盖复用探测、预检、流前暂停和生成器提前关闭。重建时 release 始终指向最新租约。
export async function* withTurnLease({ options, run, compaction }, streamTurn) {
  const finish = compaction?.summary ? undefined : options.conversations?.beginRequest?.();
  let unlock = () => {};
  const acquire = async (key) => {
    const lease = await options.conversations.acquire(key, { waitMs: turnLeaseWaitMs() });
    if (!lease.busy)
      unlock = onceRelease(lease.release);
    if (run.signal?.aborted)
      throw new DOMException("Aborted", "AbortError");
    return lease;
  };
  try {
    yield* streamTurn(acquire, () => unlock());
  } finally {
    try {
      unlock();
      // finalizeThread 释放租约时尚未写交付证明。等工具事件和流收尾后再退役。
      finish?.();
    } finally {
      // 清空后再释放，避免异常退出或重试误用旧票据。
      const claim = compaction?.claim;
      if (claim) {
        compaction.claim = undefined;
        claim.release();
      }
    }
  }
}

function registerTools(ctx, jamId, recovery) {
  const { chat, options, session, request, track, reuse, continuation, toolBridgeActive, attachmentTypes } = ctx;
  const { toolBridgeHub, toolBridge, clientTools, nativeToolBlockReason, bridgeClientRoot } = track;
  if (recovery) {
    chat.registerBridgeContext(jamId, session, { tools: [], toolChoice: "none", recoveryTextOnly: true },
      [], HISTORY_RECOVERY_INSTRUCTION, bridgeClientRoot, attachmentTypes, reuse.ownerHash);
  } else if (toolBridgeActive) {
    if (reuse.reused && !continuation)
      toolBridgeHub.failAll(jamId, "调用方没有回传工具结果，请重新发起。", { reason: "missing_result" });
    const context = chat.registerBridgeContext(jamId, session, request, clientTools, nativeToolBlockReason, bridgeClientRoot, attachmentTypes, reuse.ownerHash, reuse.delivery);
    // 设备提示只能引用同一账号、组织和设备上的活动声明。回填不能改变原桥归属。
    if (context && ctx.account && session.orgId && reuse.deviceId)
      context.invocationScope ??= invocationScopeOf(ctx.account, session.orgId, reuse.deviceId);
  } else if (toolBridge) {
    options.nativeToolGuard?.block(jamId, nativeToolBlockReason);
  } else if (reuse.reused) {
    toolBridgeHub?.clearJamTools?.(jamId);
    options.nativeToolGuard?.unblock(jamId);
  }
}

async function replaceMissingThread(ctx) {
  const { options, run, reuse, release, request, track } = ctx;
  const { entry, key, historyKind, timedOutRecovery, interruptedRecovery } = reuse;
  if (historyKind === "memory_shift" || reuse.sidechat) throw threadUnavailable("missing");
  if (timedOutRecovery || interruptedRecovery || entry?.recoveryRootHash || entry?.filteredToolHistory)
    throw missingRecoveryThread();
  const dropped = key && options.conversations?.dropIfCurrent(key, entry);
  if (!key && entry) entry.dropped = true;
  release();
  reuse.acquired = null;
  reuse.reused = false;
  reuse.entry = null;
  if (run.reuseEntry)
    throw new CapyError("invalid_request", "previous_response_id 对应的线程已不存在，请重发完整对话历史");
  if (run.deltaInput && run.conversation?.conversationId)
    throw new CapyError("invalid_request", "conversation 对应的线程已不存在，请重发完整对话历史");
  if (dropped === false)
    throw new CapyError("upstream_unavailable", "会话已由其他请求重建，请核对后重试");
  if (key) await reuse.checks.acquireReplacement(true);
  ctx.prompt = buildPrompt(promptMessages(request.messages, Boolean(track.toolBridgeHub)), { toolInstruction: track.promptInstruction, nonce: options.ids.uuid() });
  await ctx.restoreHistoryFiles();
}

async function postThreadMessage(ctx, jamId, text, followUpDelivery) {
  const { options, session, withJwt, run, reuse, track, modelId, files } = ctx;
  const { entry, interruptedRecovery, memoryTurn, delivery } = reuse;
  ctx.clientKey ??= options.ids.uuid();
  const input = {
    text, modelId, clientKey: ctx.clientKey,
    ...followUpDelivery ? { delivery: followUpDelivery } : {},
    ...run.reasoningMode ? { reasoningMode: run.reasoningMode } : {},
    ...files.length > 0 ? { files } : {},
  };
  // 换票只重试这次投递，沿用已选定的线程和 clientKey。
  const receipt = await withJwt(run.signal, jwt => {
    if (followUpDelivery || ctx.request.previousResponseId) {
      reuse.checks.assertCurrent(entry);
      reuse.checks.checkDisk();
    }
    if (followUpDelivery && (entry.jamId !== jamId || !ctx.bridge.context
      || !deliveryMatches(entry, ctx.bridge.context, delivery)
      || (run.currentClientRoot && run.currentClientRoot() !== track.bridgeClientRoot))) throw unconfirmedToolResult();
    return options.app.sendMessage(jwt, session.orgId, jamId, input,
      run.signal, session.clientId, followUpDelivery || interruptedRecovery || memoryTurn ? { retry: false } : undefined);
  });
  if (typeof receipt?.id === "string" && receipt.id.trim())
    ctx.sentReceipt = { id: receipt.id, deduped: receipt.deduped === true };
}

async function sendToThread(ctx) {
  const { chat, options, session, withJwt, run, reuse, track, continuation, adsModel, prompt } = ctx;
  const { entry, historyKind, interruptedRecovery, timedOutRecovery, deltaMessages, returnBatch } = reuse;
  const { toolBridgeHub, requestNo } = track;
  const thread = { id: entry.jamId, primaryMachine: { kind: "device" }, reused: true };
  options.logger?.event?.("reuse_continue", {
    jamId: entry.jamId, matched: returnBatch?.results.length ?? 0,
    pending: toolBridgeHub?.pendingFor(entry.jamId)?.length ?? 0, delta: deltaMessages.length,
  });
  if (continuation) {
    if (ctx.toolBridgeActive) registerTools(ctx, entry.jamId);
    ctx.thread = thread;
    return;
  }
  registerTools(ctx, entry.jamId, interruptedRecovery);
  try {
    // 恢复及记忆换位在认领前已预检。普通复用仅在发送新消息前加载一次线程广告。
    if (adsModel && !ctx.retryingAds && !timedOutRecovery && !interruptedRecovery && historyKind !== "memory_shift")
      await chat.preflightThreadAd(session, withJwt, entry.jamId, run.signal);
    await postThreadMessage(ctx, thread.id, prompt);
    ctx.thread = thread;
    if (timedOutRecovery)
      toolBridgeHub.delivery?.("timeout_recovered", { request: requestNo, count: timedOutRecovery.offer.ids.size });
  } catch (error) {
    if (ctx.toolBridgeActive)
      toolBridgeHub.unregister(thread.id, "发送消息失败");
    if (track.toolBridge)
      options.nativeToolGuard?.unblock(thread.id);
    if (ctx.retryingAds || !isMissingThreadError(error)) throw error;
    await replaceMissingThread(ctx);
  }
}

function checkTransition(ctx, jamId) {
  const { options, run, reuse, transition, track: { toolBridgeHub } } = ctx;
  const { entry, rewind, historyRecovery, device, deviceId, hasPending } = reuse;
  const { assertCurrent, canFork, checkDisk, checkRecoverySource, rejectRecovery } = reuse.checks;
  const { sourceJamId } = transition;
  assertCurrent(entry);
  if (rewind && (!canFork(entry) || hasPending(sourceJamId)))
    throw new CapyError("upstream_unavailable", "回退前的会话状态已变化，请核对工具和最近答复");
  if (rewind) checkDisk();
  if (historyRecovery) {
    checkRecoverySource(entry);
    if (!entry.toolRecovery && !toolBridgeHub.invocations.legacyRecoveryReady()) rejectRecovery(entry, "legacy_ledger");
    if (!device?.id || deviceId !== device.id) throw threadUnavailable("offline");
    if ((reuse.cancelledRecovery || reuse.closedBatch) && (hasPending(jamId) || reuse.hasReservation(jamId)
      || toolBridgeHub.contextOf(jamId) || toolBridgeHub.sessionOf(jamId))) throw threadUnavailable("pending");
    if (options.conversations.hasJam(jamId)) rejectRecovery(entry, "claim_failed");
    if (reuse.hostRestart) reuse.checks.consumeRestart(entry);
    if (!options.conversations.claimRecovery(entry, run.responseId, jamId))
      rejectRecovery(entry, "claim_failed");
    if (reuse.hostRestart) reuse.hostRestart.claim = entry.recoveryAttempt;
    if (reuse.cancelledRecovery) reuse.cancelledRecovery.claim = hashDigests([jamId]);
  }
  if (hasPending(sourceJamId) || jamId === sourceJamId || options.conversations.hasJam(jamId))
    throw new CapyError("upstream_unavailable", "原线程状态已变化，无法轮换");
}

async function createThread(ctx) {
  const { options, session, withJwt, reuse, run, transition, compaction, prompt, modelId, files } = ctx;
  const { entry, historyRecovery, useHeadless, deviceId, projectId, workspace, switchClaim } = reuse;
  const { checkSwitchSource } = reuse.checks;
  const jamId = `jam_${options.ids.ulid()}`;
  ctx.requestJamId = jamId;
  const requestId = options.ids.ulid();
  const sidechat = reuse.sidechat?.opening;
  const create = async (promptVariant) => {
    if (transition) checkTransition(ctx, jamId);
    if (sidechat) {
      reuse.checks.assertCurrent(reuse.acquired.entry);
      reuse.checks.checkDisk();
      if (options.conversations.hasJam(jamId) || reuse.hasPending(jamId) || reuse.hasReservation(jamId)
        || ctx.track.toolBridgeHub.contextOf?.(jamId) || ctx.track.toolBridgeHub.sessionOf?.(jamId)
        || (run.currentClientRoot && run.currentClientRoot() !== ctx.track.bridgeClientRoot))
        throw new CapyError("upstream_unavailable", "无法确认独立的侧边线程或工作目录");
      options.conversations.protectIsolatedJam(jamId);
    }
    registerTools(ctx, jamId, historyRecovery || sidechat);
    if (useHeadless && workspace?.kind === "linked" && workspace.root)
      options.device.bindWorkspace?.(session, jamId, workspace.root);
    try {
      if (switchClaim) {
        checkSwitchSource(entry);
        if (!switchClaim.confirm())
          throw new CapyError("upstream_unavailable", "压缩检查点已失效，已保留原会话");
        compaction.claim = undefined;
      }
      const input = {
        jamId,
        requestId,
        clientKey: requestId,
        message: prompt,
        modelId,
        deviceId,
        ...projectId ? { projectId } : {},
        ...workspace ? { workspace } : {},
        ...run.reasoningMode ? { reasoningMode: run.reasoningMode } : {},
        ...files.length > 0 ? { files } : {},
        ...promptVariant ? { promptVariant } : {}
      };
      const created = await withJwt(run.signal, jwt => {
        if (reuse.freshHistory) checkTransition(ctx, jamId);
        if (reuse.cancelledRecovery || reuse.closedBatch) reuse.checks.checkRecoverySource(entry);
        return options.app.createJam(jwt, session.orgId, input,
          run.signal, session.clientId, historyRecovery || switchClaim || sidechat ? { retry: false } : undefined);
      });
      if ((historyRecovery || switchClaim || sidechat) && created?.id !== jamId)
        throw new CapyError("upstream_unavailable", "恢复返回的线程与请求不符，已保留原会话");
      return created;
    } catch (error) {
      if (ctx.toolBridgeActive) ctx.track.toolBridgeHub.unregister(jamId, "创建线程失败");
      if (ctx.track.toolBridge || historyRecovery || sidechat) options.nativeToolGuard?.unblock(jamId);
      throw error;
    }
  };
  try {
    return await create(run.promptVariant);
  } catch (error) {
    if (isAccountSuspended(error)) {
      options.device.noteSuspended?.(session);
      throw error;
    }
    if (isAdsBlocked(error)) throw error;
    if (!historyRecovery && !switchClaim && !sidechat && run.promptVariant === "minimal" && error instanceof CapyError && error.status === 403) {
      run.onVariantFallback?.();
      try {
        return await create();
      } catch (fallbackError) {
        if (isAccountSuspended(fallbackError))
          options.device.noteSuspended?.(session);
        throw fallbackError;
      }
    } else {
      throw error;
    }
  }
}

async function dispatchThread(ctx) {
  if (ctx.reuse.reused) await sendToThread(ctx);
  if (!ctx.reuse.reused) ctx.thread = await createThread(ctx);
  const { thread, options, session, run, withJwt, continuation, transition, reuse } = ctx;
  const { reused, rewind, switchClaim, historyKind } = reuse;
  if (transition && (!thread?.id || thread.id === transition.sourceJamId || options.conversations.hasJam(thread.id))) {
    ctx.thread = undefined;
    throw new CapyError("upstream_unavailable", rewind ? "回退未获得独立线程，已保留原会话" : "轮换未返回新的线程");
  }
  if (thread.primaryMachine.kind !== "device") {
    throw new CapyError("upstream_unavailable", "Capy 没有把线程放到设备（返回了云端机器）");
  }
  run.historyKind = reuse.sidechat?.opening ? (reuse.sidechat.kind === "sidechat" ? "sidechat" : "branch") : switchClaim ? "compacted"
    : transition?.kind ?? (!reused ? "new" : continuation ? "tool" : historyKind);
  run.historyTruncated = rewind?.truncated === true;
  run.onThread?.(thread);
  if (run.signal?.aborted) {
    if (continuation) throw new DOMException("Aborted", "AbortError");
    try {
      await withJwt(undefined, jwt => options.app.interruptJam(jwt, session.orgId, thread.id, undefined, session.clientId));
    } catch {}
    throw new DOMException("Aborted", "AbortError");
  }
}

function startDetailCheck({ options, session, withJwt, run, reuse, thread }) {
  if (reuse.reused) return;
  const blocked = askError(thread);
  if (blocked) throw blocked;
  if (thread.ask !== undefined) return;
  return withJwt(run.signal, jwt => options.app.getJam(jwt, session.orgId, thread.id, run.signal, session.clientId))
    .catch((error) => {
      if (isAccountSuspended(error))
        options.device.noteSuspended?.(session);
      throw error;
    });
}

// 预读与详情查询并行。直接转发 return，避免它在包装生成器中排队等待静默的首帧。
function prefetchedEvents(iterator, first) {
  let closed = false;
  async function close() {
    if (!closed) {
      closed = true;
      await iterator.return?.();
    }
    return { done: true };
  }
  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      let step;
      try {
        step = await (first ?? iterator.next());
        first = undefined;
        return step;
      } finally {
        if (!step || step.done) await close();
      }
    },
    return: close,
  };
}

function openBridge(ctx) {
  const { options, session, withJwt, turn, run, thread, track, reuse, toolBridgeActive, continuation, finalizeThread } = ctx;
  return createToolBridgeLifecycle({
    hub: track.toolBridgeHub, jamId: thread.id || reuse.entry?.jamId, toolBridgeActive,
    nativeToolGuard: options.nativeToolGuard, requestNo: track.requestNo, continuation,
    hasPending: reuse.hasPending, hasReservation: reuse.hasReservation, run, turn, finalizeThread,
    interrupt: (id, signal) => withJwt(signal, jwt => options.app.interruptJam(jwt, session.orgId, id, signal, session.clientId)),
  });
}

async function* withFirstEvent(first, iterator) {
  try {
    yield first;
    for (;;) {
      const step = await iterator.next();
      if (step.done) return;
      yield step.value;
    }
  } finally {
    try { await iterator.return?.(undefined); } catch {}
  }
}

function recoveryEnvelopeStart(text) {
  const value = String(text ?? "").trimStart();
  return value.startsWith("{") || /^```(?:json)?(?:\s|$)/iu.test(value);
}

function isRecoveryToolEnvelope(text) {
  let candidate = String(text ?? "").trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(candidate);
  if (fenced) candidate = fenced[1].trim();
  try {
    const parsed = JSON.parse(candidate);
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0);
  } catch {
    return false;
  }
}

async function* omitRecoveryToolEnvelope(events) {
  let pending = "";
  let buffered = [];
  const flush = function* () {
    yield* buffered;
    buffered = [];
    pending = "";
  };
  for await (const event of events) {
    if (event?.type === "delta" && typeof event.text === "string") {
      if (!pending && !recoveryEnvelopeStart(event.text)) {
        yield event;
        continue;
      }
      pending += event.text;
      buffered.push(event);
      if (isRecoveryToolEnvelope(pending)) {
        pending = "";
        buffered = [];
      } else if (pending.length > 64 * 1024) {
        yield* flush();
      }
      continue;
    }
    if (buffered.length) {
      if (!isRecoveryToolEnvelope(pending)) yield* flush();
      else {
        pending = "";
        buffered = [];
      }
    }
    yield event;
  }
  if (buffered.length && !isRecoveryToolEnvelope(pending)) yield* flush();
}

// 旧信封必须在回合封存前进入工具交付边界。策略在 ChatUseCase 首次取流时写入 run，
// 因此这里先取一个事件再决定是否装配嗅探器，主轨不会经过旧信封解析器。
async function* legacyEnvelopeEvents(ctx, events) {
  const iterator = events?.[Symbol.asyncIterator]?.();
  if (!iterator) {
    yield* events;
    return;
  }
  const first = await iterator.next();
  if (first.done) return;
  const strategy = ctx.track.toolTrackStrategy;
  const enabled = strategy?.mode === "legacy" && strategy.acceptTextEnvelope
    && strategy.allowNewCalls && !ctx.run.recoveryTextOnly;
  if (!enabled) {
    if (ctx.run.recoveryTextOnly) {
      yield* omitRecoveryToolEnvelope(withFirstEvent(first.value, iterator));
      return;
    }
    try {
      yield first.value;
      for (;;) {
        const step = await iterator.next();
        if (step.done) return;
        yield step.value;
      }
    } finally {
      try { await iterator.return?.(undefined); } catch {}
    }
  }
  // 统一在消费端校验并封存，拒绝的信封不能标记为成功交付。
  yield* sniffToolStream(withFirstEvent(first.value, iterator), strategy.allowedNames);
}

function observeCompaction(ctx, event, source) {
  if (ctx.cloudCompaction) return;
  ctx.cloudCompaction = compactMetadata(event);
  const { triggeredBy, tokensBefore } = ctx.cloudCompaction;
  ctx.options.logger?.event?.("cloud_compaction_observed", { jamId: ctx.thread.id, triggeredBy, tokensBefore, source });
}

// JWT 共享请求和第三方迭代器不一定响应 signal。等待本身也必须可取消。
async function untilAbort(pending, signal) {
  const result = Promise.withResolvers();
  // 一开始就接管两种结果。先到的异常原样上抛，取消后迟到的拒绝也有处理器。
  Promise.resolve(pending).then(result.resolve, result.reject);
  const stop = () => result.reject(new DOMException("Aborted", "AbortError"));
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await result.promise;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function confirmCompaction(ctx, signal) {
  if (ctx.cloudCompaction) return true;
  const { options, session, thread, withJwt, sentReceipt } = ctx;
  if (!options.app.getJamEvents) return false;
  const deadline = new AbortController();
  const probe = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), options.cloudCompactionProbeMs ?? 3000);
  try {
    timer.unref?.();
    const events = await untilAbort(withJwt(probe, jwt => {
      probe.throwIfAborted();
      return options.app.getJamEvents(jwt, session.orgId, thread.id, probe, session.clientId, { maxRetries: 0 });
    }), probe);
    const evidence = findPostSendCompaction(events, sentReceipt.id);
    if (evidence) observeCompaction(ctx, evidence, "events");
    return Boolean(evidence);
  } catch {
    signal.throwIfAborted();
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// 在 JamSession 收到 done 并关闭工具队列之前判定空边界。每次投递至多一次核验、一次续流。
async function* streamAfterSend(ctx, realtime, params) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([params.signal, deadline.signal].filter(Boolean));
  const subscribe = holdEmptyRunEnd => realtime.stream({ ...params, signal, holdEmptyRunEnd })[Symbol.asyncIterator]();
  let iterator = subscribe(true);
  let hasText = false;
  let resubscribed = false;
  let timer;
  try {
    for (;;) {
      const waiting = ctx.cloudCompactionWait && !hasText;
      const step = await untilAbort(iterator.next(), signal);
      signal.throwIfAborted();
      const event = step.value;
      if (event?.type === "compact") {
        observeCompaction(ctx, event, "realtime");
        continue;
      }
      if (waiting && event?.type === "empty_run_end") {
        // 重复的空边界不是终态。让出事件循环，避免同步连续来帧饿死原来的截止计时器。
        await new Promise(resolve => setImmediate(resolve));
        signal.throwIfAborted();
        continue;
      }
      if (step.done || event.type === "empty_run_end" || event.type === "done") {
        if (!waiting) {
          if (hasText || ctx.run.toolCallDetected || ctx.bridge.heldToolEmitted
            || ctx.reuse.hasPending(params.jamId) || !await confirmCompaction(ctx, signal)) {
            if (!step.done) yield event.type === "empty_run_end" ? { type: "done" } : event;
            return;
          }
          signal.throwIfAborted();
          ctx.cloudCompactionWait = true;
          timer = setTimeout(() => deadline.abort(), ctx.options.cloudCompactionWaitMs ?? 15_000);
          timer.unref?.();
        }
        // 优先用原连接。只有单次订阅真正耗尽时才允许在同一窗口内重新订阅一次。
        if (step.done && !resubscribed) {
          resubscribed = true;
          iterator = subscribe(false);
        } else if (waiting) {
          yield { type: "cloud_compaction_empty" };
          return;
        }
        continue;
      }
      if ((event.type === "delta" || event.type === "final") && event.text?.trim()) {
        hasText = true;
        clearTimeout(timer);
      }
      yield event;
      if (event.type === "error" || event.type === "failed" || event.type === "tool") return;
    }
  } catch (error) {
    if (params.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (!ctx.cloudCompactionWait || hasText || error instanceof CapyError || isAdsBlocked(error)) throw error;
    // 续流连接中途关闭也不能引导网关重投已送达的消息。
    yield { type: "cloud_compaction_empty" };
  } finally {
    clearTimeout(timer);
    if (signal.aborted) {
      void Promise.resolve(iterator.return?.()).catch(() => {});
    } else {
      await iterator.return?.();
    }
  }
}

function openRealtime(ctx, client, jwt) {
  const { chat, session, run, thread, bridge, toolBridgeActive } = ctx;
  const afterSend = ctx.reuse.reused && ctx.sentReceipt && !ctx.cloudCompactionWait && !run.recoveryTextOnly && run.historyKind !== "compaction_summary";
  const realtime = {
    connectTimeoutMs: client.connectTimeoutMs,
    stream(params) {
      const options = {
        ...params, logger: ctx.options.logger,
        // held_tool 可能还在合批，必须在发出不可撤回的兜底文字前核对。
        hasPendingTool: () => ctx.track.toolBridgeHub?.hasPending?.(thread.id) || ctx.reuse.hasReservation?.(thread.id),
      };
      return afterSend ? streamAfterSend(ctx, client, options) : client.stream(options);
    },
  };
  const auth = { token: jwt, refreshToken: () => chat.sessionJwt(session, run.signal, { forceRefresh: true }) };
  if (toolBridgeActive) {
    bridge.openSession({ realtime, ...auth });
    return;
  }
  return realtime.stream({
    ...auth, jamId: thread.id,
    signal: ctx.readSignal,
  })[Symbol.asyncIterator]();
}

async function settleReturn(ctx) {
  const { options, bridge, track, reuse, recheckReturn, nativeBridgeEvents } = ctx;
  const { entry, returnBatch, deltaMessages, deliveredCallIds, declaredScope, incremental } = reuse;
  const followUp = await bridge.settleToolReturn({
    recheckReturn, returnBatch, deltaMessages, deliveredCallIds, entry, delivery: reuse.delivery, bridgeClientRoot: track.bridgeClientRoot,
    nativeBridgeEvents, declaredScope, incremental, clock: options.clock, logger: options.logger,
    unwrittenResultGraceMs: options.unwrittenResultGraceMs,
  });
  if (!followUp) return;
  // 独立消息发回原 jam。不能重新注册、清理迟到调用或在失败时重建线程。
  if (ctx.adsModel) await ctx.chat.preflightThreadAd(ctx.session, ctx.withJwt, ctx.thread.id, ctx.run.signal);
  const text = fitPromptText([extractUserFollowupText(followUp.messages), track.turnInstruction].filter(Boolean).join("\n\n"));
  const completed = bridge.closeCompletedSession();
  await postThreadMessage(ctx, ctx.thread.id, text, completed ? "queue" : "steer");
  if (completed) openRealtime(ctx, options.realtime, await ctx.chat.sessionJwt(ctx.session, ctx.run.signal));
  ctx.run.historyKind = reuse.historyKind;
}

// 仅整批回填已结算的失败需要在错误帧交付前完成中断和快照，避免立即重载后重复回填。
async function failureEvent(ctx, error) {
  const { bridge, turn } = ctx;
  if (isAdsBlocked(error)) ctx.upstreamEnded = true;
  if (bridge.batchSettled && !turn.finalized) {
    if (!turn.interruptAttempted && !ctx.upstreamEnded) await bridge.interruptThread();
    bridge.finishBridge();
    ctx.finalizeThread(false, true);
  }
  return { type: "error", error };
}

function outputError(ctx, error) {
  if (!ctx.emittedText && !ctx.nativeTools.count && isEmptyReplyError(error)) {
    ctx.upstreamEnded = true;
    return missingFinalReply();
  }
  return error;
}

async function* finishRealtime(ctx, event) {
  const { nativeTools, emittedText, transition, run, turn, bridge, finalizeThread } = ctx;
  const { toolChoiceRequired, toolChoiceMiss, responseDirective } = ctx.track;
  if (transition?.kind === "rotated" && !emittedText)
    throw new CapyError("upstream_unavailable", "轮换时未收到最终答复，已保留原会话");
  if (nativeTools.count && !emittedText) {
    yield await failureEvent(ctx, new CapyError("upstream_unavailable", "收到了 Capy 内置工具通知，但没有返回客户端工具调用或正文"));
    return;
  }
  if (!emittedText) {
    ctx.upstreamEnded = true;
    yield await failureEvent(ctx, missingFinalReply());
    return;
  }
  if (toolChoiceRequired) {
    yield await failureEvent(ctx, toolChoiceMiss());
    return;
  }
  const notice = run.recoveryTextOnly && !ctx.reuse.sidechat && !responseDirective ? HISTORY_RECOVERY_NOTICE : "";
  ctx.replyText += notice;
  turn.completedNormally = true;
  bridge.finishBridge();
  finalizeThread();
  if (notice) yield { type: "delta", text: notice };
  yield event;
}

async function* deliverNativeAction(ctx, action) {
  const { bridge, turn, finalizeThread, nativeTools } = ctx;
  const interrupted = await bridge.interruptThread();
  if (action.call) {
    const calls = sealToolCalls([action.call], ctx.run);
    turn.completedNormally = true;
    finalizeThread(false, false, calls);
    yield { type: "tool", calls };
  } else {
    yield await failureEvent(ctx, nativeTools.limitError(action.guard, interrupted));
  }
}

// 只有未交付正文、推理或工具且未提交的新线程可转去公开流。正常结束和错误均不重放。
const PUBLIC_FALLBACK = Symbol("public-fallback");

// 放在设备掉线探测与压缩续流之外，避免把下游心跳当成 Capy 活动或重置续流期限。
async function* readWithKeepalive(ctx, events) {
  const interval = Number(ctx.options.streamKeepaliveMs ?? ctx.options.keepaliveMs ?? 15_000);
  if (!(interval > 0 && Number.isFinite(interval))) return yield* events;
  const heartbeat = { interval, next: Date.now() + interval };
  const iterator = events[Symbol.asyncIterator]?.() ?? events[Symbol.iterator]();
  let reading = false, exhausted = false;
  try {
    for (;;) {
      const pending = iterator.next();
      reading = true;
      const step = yield* waitWithKeepalive(pending, heartbeat, ctx.readSignal);
      reading = false;
      if (step.done) {
        exhausted = true;
        return;
      }
      // usage、内部工具通知和 run 状态有可能持续到达，下游仍然没有可读内容。
      if (["delta", "final", "reasoning", "keepalive"].includes(step.value?.type)
          || ["assistant", "transcript"].includes(step.value?.event))
        heartbeat.next = Date.now() + interval;
      yield step.value;
    }
  } catch (error) {
    if (!ctx.readSignal.aborted) reading = false;
    throw error;
  } finally {
    if (reading) {
      // 消费者可在心跳处直接 return。先唤醒静默源，不能等待排在 next 后面的 return。
      ctx.readAbort.abort();
      void Promise.resolve(iterator.return?.()).catch(() => {});
    } else if (!exhausted) {
      await iterator.return?.();
    }
  }
}

async function* consumeRealtime(ctx, events) {
  const { chat, options, session, withJwt, run, request, thread, reuse, transition, track,
    toolBridgeActive, nativeBridgeEvents, bridge, turn } = ctx;
  const { reused, useHeadless, reuseAllowed, historyRecovery, rewind } = reuse;
  const { toolBridgeHub, clientToolNames } = track;
  const nativeTools = createNativeToolTracker({
    nativeBridgeEvents, toolBridgeActive, clientToolNames, toolChoice: request.toolChoice,
    run, turn, bridge, logger: options.logger,
  });
  ctx.nativeTools = nativeTools;
  let emitted = false;
  try {
    const watchedEvents = useHeadless && typeof options.device?.peek === "function"
      ? chat.watchDeviceStall(events, session, { signal: ctx.readSignal })
      : events;
    for await (const event of legacyEnvelopeEvents(ctx, readWithKeepalive(ctx, watchedEvents))) {
      if (run.signal?.aborted)
        throw new DOMException("Aborted", "AbortError");
      const deliveryError = bridge.observeProgress(event.type);
      if (event.type === "unwritten_result_timeout") {
        if (!deliveryError) continue;
        yield await failureEvent(ctx, deliveryError);
        return;
      }
      if (event.type === "usage") {
        recordUsage(run.realUsage, event.usage);
        continue;
      }
      if (event.type === "compact") {
        observeCompaction(ctx, event, "realtime");
        continue;
      }
      if (run.recoveryTextOnly && ["held_tool", "native_tool_fallback", "tool"].includes(event.type))
        throw new CapyError("invalid_request", "恢复首轮只允许文字答复，未交付工具。请先核实旧操作。");
      if (event.type === "tool") {
        nativeTools.clearFallbackTimers();
        const strategy = track.toolTrackStrategy;
        const error = strategy?.mode === "legacy"
          ? validateToolTrackCalls(strategy, event.calls, { recoveryTextOnly: run.recoveryTextOnly })
          : null;
        if (error) {
          yield await failureEvent(ctx, error);
          return;
        }
        if (!Array.isArray(event.calls) || event.calls.length === 0) {
          yield await failureEvent(ctx, new CapyError("upstream_error", "上游工具调用为空"));
          return;
        }
        const calls = sealToolCalls(event.calls, run);
        if (strategy?.mode === "legacy") {
          // 嗅探器已提前关闭订阅。释放会话锁前中断仍在生成的原线程，续轮须先探测。
          run.toolCallDetected = true;
          if (!turn.interruptAttempted) await bridge.interruptThread();
        }
        turn.completedNormally = true;
        bridge.finishBridge();
        ctx.finalizeThread(false, false, calls);
        yield { ...event, calls };
        return;
      }
      if (event.type === "held_tool") {
        const calls = toolBridgeHub?.callsForDelivery(thread.id, event.calls) ?? [];
        if (calls.length === 0)
          continue;
        yield* bridge.emitHeldCalls(calls, nativeTools);
        return;
      }
      if (event.type === "native_tool" || event.type === "native_tool_fallback") {
        const action = nativeTools.track(event);
        if (!action) continue;
        yield* deliverNativeAction(ctx, action);
        return;
      }
      if (event.type === "reasoning") {
        emitted = true;
        yield event;
        continue;
      }
      if (event.type === "delta" && event.fallback === true) {
        yield await failureEvent(ctx, missingFinalReply());
        return;
      }
      if (event.type === "delta" || event.type === "final") {
        emitted = true;
        if (reuseAllowed && (event.type === "delta" || !ctx.replyText)) ctx.replyText += event.text ?? "";
        if (event.text?.trim()) ctx.emittedText = true;
        yield event;
        continue;
      }
      if (event.type === "done" || event.type === "cloud_compaction_empty") {
        nativeTools.clearFallbackTimers();
        if (!run.recoveryTextOnly && !bridge.heldToolEmitted && toolBridgeActive) {
          const calls = toolBridgeHub.callsForDelivery(thread.id, toolBridgeHub.flushHeld(thread.id, { includeQueued: true }));
          if (calls.length > 0) {
            yield* bridge.emitHeldCalls(calls, nativeTools);
            return;
          }
        }
        if (event.type === "cloud_compaction_empty") {
          ctx.upstreamEnded = true;
          run.needsProbe = true;
          yield await failureEvent(ctx, new CapyError("upstream_error",
            "Capy 服务端刚完成上下文自动压缩，但本轮尚未产出答复。原消息已送达，请先核对或重新发送你的问题，避免重复提交。",
            { status: 502, retryable: false, hint: "" }));
          return;
        }
        if (!emitted) break;
        yield* finishRealtime(ctx, event);
        return;
      }
      if (event.type === "failed") {
        nativeTools.clearFallbackTimers();
        const failure = await chat.jamFailure(withJwt, session.orgId, thread.id, run.signal, session.clientId);
        yield await failureEvent(ctx, outputError(ctx, failure) ?? new CapyError("upstream_error", "Capy 线程失败，但没有返回错误详情"));
        return;
      }
      if (event.type === "error") {
        nativeTools.clearFallbackTimers();
        if (isAccountSuspended(event.error))
          options.device.noteSuspended?.(session);
        yield await failureEvent(ctx, outputError(ctx, event.error));
        return;
      }
      yield event;
    }
    nativeTools.clearFallbackTimers();
    if (transition)
      throw new CapyError("upstream_unavailable", historyRecovery ? "恢复时实时流在完成前中断，已保留原会话" : rewind ? "回退时实时流在完成前中断，已保留原会话" : "轮换时实时流在完成前中断");
    if (run.signal?.aborted)
      throw new DOMException("Aborted", "AbortError");
    if (emitted || reused || nativeTools.count) {
      yield await failureEvent(ctx, emitted && !ctx.emittedText && !nativeTools.count
        ? missingFinalReply() : new CapyError("upstream_unavailable", "实时流在完成前中断"));
      return;
    }
  } catch (error) {
    nativeTools.clearFallbackTimers();
    if (isAbort(error) || transition || isAdsBlocked(error))
      throw error;
    // 首批工具可能早于正文。提交一旦开始，失败也不能再从公开流补发答复。
    if (turn.finalized || emitted || reused || nativeTools.count || error instanceof CapyError || isEmptyReplyError(error)) {
      if (isAccountSuspended(error))
        options.device.noteSuspended?.(session);
      yield await failureEvent(ctx, outputError(ctx, error instanceof CapyError
        ? error : new CapyError("upstream_unavailable", errorMessage(error), { cause: error })));
      return;
    }
  } finally {
    bridge.stopWatching();
    nativeTools.clearFallbackTimers();
  }
  return PUBLIC_FALLBACK;
}

async function* consumePublic(ctx) {
  const { options, session, withJwt, chat, run, thread, turn, finalizeThread, bridge } = ctx;
  if (ctx.reuse.reused) {
    yield { type: "error", error: new CapyError("upstream_unavailable", "复用线程需要实时流") };
    return;
  }
  const normalizer = new PublicSseNormalizer();
  const frames = options.publicApi.streamThread(session.accessToken, thread.id, ctx.readSignal);
  for await (const frame of readWithKeepalive(ctx, frames)) {
    for (const event of normalizer.push(frame))
      yield event;
    if (normalizer.completed)
      break;
  }
  if (!normalizer.text && !normalizer.hasError) {
    const failure = await chat.jamFailure(withJwt, session.orgId, thread.id, run.signal, session.clientId);
    if (failure) {
      yield { type: "error", error: failure };
      return;
    }
  }
  const finishEvents = normalizer.finish();
  ctx.replyText = normalizer.text ?? "";
  for (const event of finishEvents) {
    if (event.type === "done") {
      turn.completedNormally = true;
      bridge.finishBridge();
      finalizeThread();
    }
    yield event;
  }
}

async function settleStream(ctx, started) {
  const { options, thread, run, turn, reuse, bridge, finalizeThread, upstreamEnded } = ctx;
  const { reused, entry, key } = reuse;
  bridge.detachAbort();
  const activeJamId = thread?.id || entry?.jamId || "";
  // 复用提交失败也已释放原锁。错误帧之后再中断整个 jam 会误伤接手的下一轮。
  const releasedReuse = reused && reuse.acquired && turn.finalized;
  if (!releasedReuse && !bridge.preservePending && (started || run.signal?.aborted)
      && !turn.completedNormally && activeJamId && !turn.interruptAttempted && !upstreamEnded) {
    await bridge.interruptThread();
  }
  bridge.finishBridge();
  if (!bridge.preservePending) {
    if (turn.completedNormally || run.toolCallDetected) {
      finalizeThread();
    } else if ((reused && entry && !entry.dropped) || (thread?.id && thread.primaryMachine?.kind === "device")) {
      turn.abandonThread = false;
      run.needsProbe = true;
      finalizeThread(false, true);
    } else if (turn.abandonThread) {
      turn.abandonThread = false;
      finalizeThread();
    } else if (reused) {
      if (key)
        options.conversations?.dropIfCurrent(key, entry);
      else if (entry)
        entry.dropped = true;
    }
  }
}

async function* consumeStream(ctx) {
  const realtime = !ctx.publicStream && ctx.options.realtime;
  const jwt = realtime ? await ctx.chat.sessionJwt(ctx.session, ctx.run.signal) : undefined;
  const detailPromise = startDetailCheck(ctx);
  ctx.bridge = openBridge(ctx);
  ctx.readAbort = new AbortController();
  ctx.readSignal = AbortSignal.any([ctx.readAbort.signal, ctx.run.signal].filter(Boolean));
  let iterator, first;
  ctx.streamStarted = false;
  try {
    if (realtime) {
      iterator = openRealtime(ctx, realtime, jwt);
      if (iterator) {
        // 首帧与详情并行。若无前置检查，同步挂上掉线探测，不能在 next 后额外让出一轮。
        first = iterator.next();
        first.catch(() => {});
      } else if (ctx.continuation) {
        await settleReturn(ctx);
      }
    }
    if (detailPromise) {
      const blocked = askError(await detailPromise);
      if (blocked) throw blocked;
    }
    ctx.streamStarted = true;
    if (realtime) {
      const events = ctx.bridge.queue ?? prefetchedEvents(iterator, first);
      const result = yield* consumeRealtime(ctx, events);
      if (result !== PUBLIC_FALLBACK) return;
    }
    ctx.publicStream = true;
    yield* consumePublic(ctx);
  } catch (error) {
    if (!ctx.streamStarted) {
      ctx.readAbort.abort();
      await iterator?.return?.();
      throw error;
    }
    if (isAbort(error) || isAdsBlocked(error)) throw error;
    yield {
      type: "error",
      error: error instanceof CapyError ? error : new CapyError("upstream_unavailable", errorMessage(error), { cause: error }),
    };
  }
}

function failTurn(ctx) {
  const { options, run, turn, thread, transition, bridge, continuation, reuse, toolBridgeActive,
    track: { toolBridgeHub }, finalizeThread } = ctx;
  const { entry, reused, timedOutRecovery } = reuse;
  if ((bridge?.preservePending ?? continuation) || (timedOutRecovery && !thread)) return;
  if (transition) {
    transition.fail(thread?.id);
  } else if (!turn.completedNormally && !run.toolCallDetected && !turn.abandonThread) {
    if (reused && entry && !entry.dropped) {
      run.needsProbe = true;
      finalizeThread(false, true);
    } else if (thread?.id && thread.primaryMachine?.kind === "device") {
      run.needsProbe = true;
      finalizeThread(false, true);
    }
  }
  if (thread?.id && !bridge?.heldToolEmitted && !bridge?.finished) {
    if (toolBridgeActive) {
      toolBridgeHub?.closeSession?.(thread.id);
      toolBridgeHub?.unregister?.(thread.id, "请求失败");
    }
    if (!turn.guardSticky)
      options.nativeToolGuard?.unblock(thread.id);
  }
}

// 发送失败重建可能更换映射、租约和附件。只在提交时读取这些字段。
function finalize(ctx, keepForTool, keepForError, calls) {
  const { options, chat, session, request, run, release, track, reuse, turn, thread, transition, bridge,
    account, modelId, replyText, attachmentTypes } = ctx;
  const continued = ctx.cloudCompactionWait && !turn.finalized && !keepForError;
  const result = finalizeTurnThread({
    ...reuse, turn, run, thread, transition, bridge, release, account, modelId, replyText, attachmentTypes,
    conversations: options.conversations, clock: options.clock, logger: options.logger, messages: request.messages, orgId: session.orgId,
    toolHash: track.toolHash, toolBridgeHub: track.toolBridgeHub, bridgeClientRoot: track.bridgeClientRoot,
    offersByEntry: chat.offersByEntry, attachmentTypesByEntry: chat.attachmentTypesByEntry,
    keepForTool, keepForError, calls,
  });
  if (continued) options.logger?.event?.("cloud_compaction_continued", { jamId: thread.id });
  return result;
}

function canResumeAds(ctx) {
  const { thread, reuse, turn, continuation, run } = ctx;
  const jamId = thread?.id ?? reuse.entry?.jamId;
  // 工具回填只能结算一次。新建未受理时没有可供续订的线程，也不能另建一个。
  return Boolean(jamId && (thread || reuse.reused) && !continuation && !turn.finalized
    && !run.toolCallDetected && !ctx.nativeTools?.count && !reuse.hasPending(jamId) && !reuse.hasReservation(jamId));
}

async function* attemptTurn(ctx) {
  if (!ctx.thread) {
    // 只有投递本身被拒才再次发消息。保留同一份提示、附件和 clientKey。
    await dispatchThread(ctx);
  } else {
    // 已受理的消息只重开原订阅，不能重复建线程、投递、回填或释放租约。
    ctx.bridge?.detachAbort();
    ctx.bridge?.finishBridge();
    registerTools(ctx, ctx.thread.id, ctx.reuse.historyRecovery || ctx.reuse.interruptedRecovery || ctx.reuse.sidechat?.opening);
  }
  ctx.upstreamEnded = false;
  yield* consumeStream(ctx);
}

async function* resumeTurn(ctx) {
  const { chat, session, withJwt, run, options, reuse } = ctx;
  const jamId = () => ctx.thread?.id ?? ctx.requestJamId ?? reuse.entry?.jamId;
  try {
    yield* runWithAdsResume({
      attempt: () => attemptTurn(ctx),
      jamId, config: ctx.adsResume, signal: run.signal, logger: options.logger, onOpenUrl: ctx.openUrl,
      isAdsBlocked(error) {
        if (!isAdsBlocked(error)) return false;
        // 广告拒绝已经是终态。等待、取消和报错收尾均不能中断此后接手的运行。
        ctx.upstreamEnded = true;
        return true;
      },
      canRetry: () => canResumeAds(ctx),
      async onBeforeRetry(id, signal) {
        await chat.sessionJwt(session, signal, { forceRefresh: true });
        signal.throwIfAborted();
        await chat.preflightThreadAd(session, withJwt, id, signal);
        signal.throwIfAborted();
        if (reuse.acquired) reuse.checks.assertCurrent(reuse.acquired.entry);
        if (jamId() !== id) throw threadUnavailable("missing");
        ctx.retryingAds = true;
      },
    });
  } catch (error) {
    if (!ctx.streamStarted || !isAdsBlocked(error)) throw error;
    yield await failureEvent(ctx, error);
  } finally {
    if (ctx.bridge) await settleStream(ctx, ctx.streamStarted);
  }
}

export async function* streamThreadTurn(ctx) {
  Object.assign(ctx, {
    replyText: "", upstreamEnded: false, emittedText: false,
    turn: { finalized: false, abandonThread: false, completedNormally: false, guardSticky: false, interruptAttempted: false },
  });
  ctx.finalizeThread = (keepForTool, keepForError, calls) => finalize(ctx, keepForTool, keepForError, calls);
  try {
    yield* resumeTurn(ctx);
  } catch (error) {
    failTurn(ctx);
    throw error;
  } finally {
    ctx.release();
  }
}
