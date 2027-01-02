import { textOfContent } from "../domain/chat.mjs";
import { CapyError, nativeToolLimitExceeded, unconfirmedToolResult } from "../domain/errors.mjs";
import { toolImagesByCall } from "./attachments.mjs";
import { isUserPrompt } from "./turn-projection.mjs";
import { forcedToolName, isBridgeableHandler, nativeToolCode, rewriteCapyTools } from "./tool-bridge.mjs";
import { matchesSettledBatch, pendingBelongsTo, subscriptionFailureReason } from "./tool-recovery.mjs";
import { sealToolCalls } from "./turn-finalize.mjs";

const RESULT_PROGRESS = new Set(["delta", "final", "reasoning", "held_tool", "native_tool", "done", "failed", "error", "compact"]);

function unwrittenResultError() {
  return new CapyError("upstream_unavailable",
    "工具结果暂未能送达 Capy 云端，云端可能已放弃等待。工具可能已执行，请检查文件或进程状态后再重试，避免盲目重复执行。",
    { status: 409, retryable: false, hint: "" });
}

// 一次请求只持有一条订阅。锁、磁盘复核和线程提交仍由调用方负责。
export function createToolBridgeLifecycle({
  hub, jamId, toolBridgeActive, nativeToolGuard, requestNo, continuation,
  hasPending, hasReservation, run, turn, finalizeThread, interrupt,
}) {
  let session = null;
  let preservePending = continuation;
  let returnStarted = false;
  let batchSettled = false;
  let heldToolEmitted = false;
  let finished = false;
  let watching = [];
  let resultTimer;
  let expiredResults;
  let wakeFollowUp;
  const closeOnAbort = () => {
    stopWatching();
    session?.close();
  };
  const detachAbort = () => run.signal?.removeEventListener("abort", closeOnAbort);

  function stopWatching() {
    clearTimeout(resultTimer);
    resultTimer = undefined;
    for (const result of watching) result.listeners.delete(delivered);
    watching = [];
    expiredResults = undefined;
    wakeFollowUp?.();
    wakeFollowUp = undefined;
  }

  function delivered() {
    if (watching.every(result => result.delivered)) stopWatching();
  }

  function watchUnwritten(unwritten, graceMs) {
    watching = unwritten.filter(result => !result.delivered);
    if (!watching.length) return;
    for (const result of watching)
      (result.listeners ??= new Set()).add(delivered);
    // 让超时与真实事件按同一队列的顺序消费。客户端暂停在心跳上时，先到的进展仍优先。
    resultTimer = setTimeout(() => {
      if (wakeFollowUp) return stopWatching();
      stopWatching();
      // 保留同一批结果的引用，出队前仍可能有 GET 完成写回。
      expiredResults = unwritten;
      session?.push({ type: "unwritten_result_timeout" });
    }, Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : 30_000);
    resultTimer.unref?.();
  }

  function observeProgress(type) {
    if (!watching.length && !expiredResults) return;
    if (type === "unwritten_result_timeout" && expiredResults) {
      const stillUnwritten = expiredResults.some(result => !result.delivered);
      stopWatching();
      if (!stillUnwritten) return;
      return unwrittenResultError();
    }
    if (RESULT_PROGRESS.has(type)) stopWatching();
  }

  const sealHeldCalls = calls => sealToolCalls(calls, run);

  function openSession(options) {
    if (session || heldToolEmitted || finished) throw unconfirmedToolResult();
    session = hub.sessionFor(jamId, options);
    // 迟到的并行调用按实际交付它的订阅封存，不能继承入队时的旧上限。
    session.sealHeldCalls = sealHeldCalls;
    run.signal?.addEventListener("abort", closeOnAbort, { once: true });
    if (run.signal?.aborted)
      throw new DOMException("Aborted", "AbortError");
  }

  // 等待工具写回期间原运行可能已经结束。旧正文和 done 不能充当尚未发送的追问的答复。
  // closeSession 会把仍挂起的并行调用移回原桥，下一条订阅可以继续交付。
  function closeCompletedSession() {
    if (!session || hub.sessionOf(jamId) !== session) throw unconfirmedToolResult();
    if (!session.queue.closed || session.queue.items?.at(-1)?.type !== "done") return false;
    detachAbort();
    hub.closeSession(jamId, session);
    session = null;
    return true;
  }

  async function settleToolReturn({
    recheckReturn, returnBatch, deltaMessages, deliveredCallIds, entry, delivery, bridgeClientRoot,
    nativeBridgeEvents, declaredScope, incremental, clock, logger, unwrittenResultGraceMs,
  }) {
    if (!session || !preservePending || returnStarted || finished) throw unconfirmedToolResult();
    returnStarted = true;
    const matchedToolResults = returnBatch.results;
    const startedAt = clock.now();
    const subscribed = await session.waitSubscribed();
    if (run.signal?.aborted)
      throw new DOMException("Aborted", "AbortError");
    // 等待期间，原批可能已取消或超时。先复核归属，失败时保留其他待办和原引用。
    recheckReturn();
    if (!subscribed || hub.sessionOf(jamId) !== session) {
      const cause = session.subscriptionError;
      logger?.event?.("bridge_subscription_failed", {
        request: requestNo, count: matchedToolResults.length, reason: subscriptionFailureReason(session),
        elapsedMs: Math.max(0, clock.now() - startedAt),
      });
      if (cause instanceof CapyError) throw cause;
      throw new CapyError("upstream_unavailable", "实时订阅未确认，工具结果尚未回填。请稍后重试回填，不要重复执行工具。", { cause });
    }

    if (delivery?.offer?.proof && !delivery.offer.beginSettlement(matchedToolResults.length)) throw unconfirmedToolResult();
    const { settled, unwritten, followUp } = settleMatchedResults(hub, jamId, requestNo, matchedToolResults,
      deltaMessages, delivery, returnBatch.followUp);
    preservePending = false;
    const offered = incremental && delivery?.offer?.proof && !deliveredCallIds.size ? delivery.offer.ids : deliveredCallIds;
    // userTail 还包括切换通知等被动输入。只有真实追问会启动独立投递。
    batchSettled = Boolean(nativeBridgeEvents && ((declaredScope && !incremental) || delivery?.offer?.proof) && !followUp
      && matchesSettledBatch(entry, settled, offered, () => hub.contextOf(jamId)?.clientRoot ?? bridgeClientRoot));

    // 只清理上轮已交付却未回传的调用。迟到的并行调用仍要留给下一次交付。
    for (const pending of hub.pendingFor(jamId)) {
      if (!settled.has(pending.callId) && offered.has(pending.callId)
        && pendingBelongsTo(pending, hub.contextOf(jamId), delivery)) {
        hub.fail(jamId, pending.callId, "客户端返回了同批其他工具的结果，但缺少本次调用的结果。工具可能已执行，请先检查文件或进程状态，避免重复操作。",
          { reason: "missing_result" });
        if (pending.completion?.delivered === false) unwritten.push(pending.completion);
      }
    }
    watchUnwritten(unwritten, unwrittenResultGraceMs);
    if (returnBatch.userTail && followUp) {
      // 追问本身也能触发正文，不能用它的进展代替原批写回。沿用同一个宽限期和取消清理。
      if (watching.length && !run.signal?.aborted) await new Promise(resolve => { wakeFollowUp = resolve; });
      run.signal?.throwIfAborted();
      if (unwritten.some(result => !result.delivered)) throw unwrittenResultError();
      if (hub.sessionOf(jamId) !== session) throw unconfirmedToolResult();
      return followUp;
    }
  }

  function* emitHeldCalls(calls, nativeTools) {
    // 即使事件中的参数无需限幅，也只能交付原桥核准的计划。无桥适配器保留旧封存入口。
    const sealedCalls = hub.callsForDelivery
      ? hub.callsForDelivery(jamId, calls, sealHeldCalls) : sealHeldCalls(calls);
    if (!sealedCalls.length) throw new CapyError("invalid_request", "封存后的参数不符合当前工具声明，本次调用未交付。");
    nativeTools.clearFallbackTimers();
    run.needsProbe = true;
    if (session) {
      // 释放锁前退订旧队列，未消费的并行调用由桥放回上下文。
      hub.closeSession(jamId, session);
      session = null;
    }
    finalizeThread(true, false, sealedCalls);
    const context = hub.contextOf(jamId);
    if (context) context.offeredCallIds = new Set(sealedCalls.map(call => call.id));
    const items = sealedCalls.map(call => context?.pending.get(call.id));
    const noticeBatch = { reported: false };
    for (const pending of items) {
      if (pending) {
        pending.noticeBatch = noticeBatch;
        pending.offered = true;
        pending.clientState = "offered";
      }
    }
    const entry = context?.recoveryOffer?.entry;
    if (context?.delivery && entry && hub.invocations?.recordDelivery?.(entry, items) === false) {
      context.offeredCallIds.clear();
      for (const pending of items) if (pending) pending.offered = false;
      throw unconfirmedToolResult("未能保存交付证明，已停止发送本批工具。");
    }
    for (const pending of items) {
      hub.delivery?.("offered", { request: requestNo, call: pending?.deliveryId });
    }
    heldToolEmitted = true;
    turn.completedNormally = true;
    yield { type: "tool", calls: sealedCalls };
  }

  async function interruptThread() {
    // 中断请求失败也可能已经生效。收尾时不再对同一 jam 发起第二次中断。
    turn.interruptAttempted = true;
    try {
      const interruptSignal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(5000)
        : undefined;
      await interrupt(jamId, interruptSignal);
      return true;
    } catch {
      turn.guardSticky = true;
      return false;
    }
  }

  // done 或错误可能先于生成器退出交给客户端。锁内完成一次清理，旧流退出时不再拆桥。
  function finishBridge() {
    if (finished) return;
    stopWatching();
    finished = true;
    if (!jamId) return;
    if (batchSettled && (hasPending(jamId) || hasReservation(jamId)))
      batchSettled = false;
    if (session) hub?.closeSession?.(jamId, session);
    if (preservePending || heldToolEmitted) return;
    const current = hub?.sessionOf?.(jamId);
    if (current && current !== session) return;
    if (toolBridgeActive) hub?.unregister?.(jamId, "工具桥已关闭");
    if (!turn.guardSticky) nativeToolGuard?.unblock(jamId);
  }

  return {
    openSession, closeCompletedSession, settleToolReturn, observeProgress, stopWatching, emitHeldCalls, interruptThread, detachAbort, finishBridge,
    get queue() { return session?.queue; },
    get context() { return hub?.contextOf?.(jamId); },
    push(event) { session?.push(event); },
    get preservePending() { return preservePending; },
    get batchSettled() { return batchSettled; },
    get heldToolEmitted() { return heldToolEmitted; },
    get finished() { return finished; },
  };
}

// 只选择本批最后一项之后的真实输入。分类和附件选取都使用原始下标及其前一条消息。
export function toolFollowUp(results, messages, facts) {
  const last = messages.lastIndexOf(results.at(-1));
  if (last < 0) return;
  const input = Array.isArray(facts) && facts.length === messages.length ? facts : undefined;
  const indexes = new Set();
  for (let i = last + 1; i < messages.length; i++) {
    if (input ? input[i].active : isUserPrompt(messages[i], i, messages)) indexes.add(i);
  }
  if (indexes.size) return { indexes, messages: Array.from(indexes, i => messages[i]) };
}

export function settleMatchedResults(hub, jamId, requestNo, matchedToolResults, deltaMessages, delivery,
  followUp = toolFollowUp(matchedToolResults, deltaMessages)) {
  const pendingImages = toolImagesByCall(deltaMessages);
  const settled = new Set();
  const unwritten = [];
  for (const message of matchedToolResults) {
    const pending = hub.findByCallId?.(message.toolCallId);
    hub.delivery?.("matched", { request: requestNo, call: pending?.deliveryId });
    // 前一项的同步响应也可能触发下一项取消。每次写回都核实同一个活对象。
    if (!pending || pending.settled || hub.contextOf(jamId)?.pending.get(message.toolCallId) !== pending
      || hub.findByCallId(message.toolCallId) !== pending || !pendingBelongsTo(pending, hub.contextOf(jamId), delivery)) throw unconfirmedToolResult();
    const acceptsImages = pending.plan ? pending.plan.mediaMode !== "text" : pending.image || pending.mediaProbe;
    const images = acceptsImages ? pendingImages.get(message.toolCallId) ?? [] : [];
    const accepted = hub.settle(jamId, message.toolCallId, {
      content: textOfContent(message.content),
      isError: typeof message.isError === "boolean" ? message.isError : undefined,
      ...images.length > 0 ? { images } : {},
    });
    if (!accepted) throw unconfirmedToolResult();
    if (pending?.completion?.delivered === false) unwritten.push(pending.completion);
    settled.add(message.toolCallId);
  }
  return { settled, unwritten, ...followUp ? { followUp } : {} };
}

export const NATIVE_TOOL_LIMIT = 5;
// 仅说明当前桥的同名声明，不根据发现缓存或相似工具名推断可执行性。
export function nativeToolClientStatus(context, name) {
  if (!context || context.closed || context.recoveryTextOnly) return "inactive";
  const matches = context.clientTools.filter(tool => tool.name === name);
  if (!matches.length) return "undeclared";
  if (matches.length > 1) return "ambiguous";
  const forced = forcedToolName(context.toolChoice);
  return context.toolChoice === "none" || (forced && forced !== name) ? "restricted" : "declared";
}

export function nativeToolCallOf(name, input, clientToolNames) {
  const params = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  if (name === "execute" && clientToolNames.has("execute")) {
    const code = typeof params.code === "string" ? rewriteCapyTools(params.code) : "";
    if (!code.trim())
      return null;
    return { name: "execute", arguments: JSON.stringify({ ...params, code }) };
  }
  if (clientToolNames.has(name))
    return { name, arguments: JSON.stringify(params) };
  if (!clientToolNames.has("execute"))
    return null;
  const code = nativeToolCode(name, params);
  return code ? { name: "execute", arguments: JSON.stringify({ code }) } : null;
}

// 每条实时流独立计数。普通通知同步处理，只有需要交付调用或熔断时才由调用方中断线程。
export function createNativeToolTracker({
  nativeBridgeEvents, toolBridgeActive, clientToolNames, toolChoice, run, turn, bridge, logger,
}) {
  let nativeToolCount = 0;
  const nativeCountsByName = new Map();
  const fallbackTimers = new Set();

  function clearFallbackTimers() {
    for (const timer of fallbackTimers) clearTimeout(timer);
    fallbackTimers.clear();
  }

  function track(event) {
    const fallback = event.type === "native_tool_fallback";
    const bridgeNotification = event.name === "execute" || isBridgeableHandler(event.name);
    if (fallback) {
      if (nativeBridgeEvents || bridge.heldToolEmitted || toolChoice === "none") return;
    } else {
      // 主轨的设备调用只由隧道交付。其他通知跨名称累计，延迟回退不重复计数。
      if (nativeBridgeEvents && bridgeNotification) return;
      nativeToolCount += 1;
      nativeCountsByName.set(event.name, (nativeCountsByName.get(event.name) ?? 0) + 1);
      run.needsProbe = true;
    }
    if (fallback || !toolBridgeActive) {
      turn.abandonThread = true;
      const call = nativeToolCallOf(event.name, event.input, clientToolNames);
      const forced = fallback && forcedToolName(toolChoice);
      if (call && forced && call.name !== forced) return;
      if (call) return { call };
    }
    if (nativeToolCount > NATIVE_TOOL_LIMIT) {
      turn.abandonThread = false;
      const context = nativeBridgeEvents ? bridge.context : null;
      return { guard: {
        tool: bridgeNotification || ["wait", "web_search", "web_fetch"].includes(event.name) ? event.name : "other",
        count: nativeToolCount, limit: NATIVE_TOOL_LIMIT, sameNameCount: nativeCountsByName.get(event.name),
        client: nativeToolClientStatus(context, event.name),
      } };
    }
    if (fallback || !toolBridgeActive || nativeBridgeEvents || bridgeNotification) return;
    const timer = setTimeout(() => {
      fallbackTimers.delete(timer);
      bridge.push({ type: "native_tool_fallback", name: event.name, input: event.input });
    }, 150);
    timer.unref?.();
    fallbackTimers.add(timer);
  }

  function limitError(guard, interrupted) {
    const fields = { ...guard, interrupt: interrupted ? "succeeded" : "unconfirmed" };
    logger?.event?.("native_tool_guard_triggered", fields);
    return nativeToolLimitExceeded(fields);
  }

  return { track, limitError, clearFallbackTimers, get count() { return nativeToolCount; } };
}

// 无头设备隧道断开后 Capy 会把线程挂起等设备重连，实时流可能长时间既无事件也无
// turn-end/run-end（实测 11 分钟挂到用户手动取消）。设备确认离线且流也静默超过该
// 宽限期时主动结束请求并给出明确错误；可用设备离线宽限选项覆盖。
const DEFAULT_DEVICE_OFFLINE_GRACE_MS = 30_000;
export async function* watchDeviceStall(events, session, {
  deviceOfflineGraceMs, device, logger, signal, clock = { now: () => Date.now() },
}) {
  const graceMs = Number(deviceOfflineGraceMs) > 0
    ? Number(deviceOfflineGraceMs)
    : DEFAULT_DEVICE_OFFLINE_GRACE_MS;
  const probeEveryMs = Math.max(20, Math.min(5000, Math.floor(graceMs / 3)));
  const iterator = events[Symbol.asyncIterator]();
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  };
  let probeStoppedRead = false;
  try {
    checkAbort();
    let lastActivityAt = clock.now();
    for (;;) {
      checkAbort();
      let offlineSince;
      let offlineDevice = "";
      let timer;
      // 每次 next 只登记一对回调。静默期间反复探测不向挂起的 Promise 累积处理器。
      const waiting = Promise.withResolvers();
      const wake = () => waiting.resolve();
      const probe = () => {
        let info;
        try { info = device.peek(session); } catch {}
        try {
          // id 为空是“尚未连过设备”的占位读数，不是掉线信号。
          if (info?.connected === false && info.id) {
            const now = clock.now();
            if (offlineSince === undefined) {
              offlineSince = now;
              offlineDevice = info.name || info.id;
            }
            if (now - Math.max(lastActivityAt, offlineSince) >= graceMs) {
              probeStoppedRead = true;
              wake();
              return;
            }
          } else {
            offlineSince = undefined;
          }
          timer = setTimeout(probe, probeEveryMs);
        } catch (error) {
          probeStoppedRead = true;
          waiting.reject(error);
        }
      };
      let step;
      try {
        signal?.addEventListener("abort", wake, { once: true });
        timer = setTimeout(probe, probeEveryMs);
        Promise.resolve(iterator.next()).then(waiting.resolve, waiting.reject);
        step = await waiting.promise;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", wake);
        // 同一轮收到掉线、读失败或末帧时，主动取消优先。
        checkAbort();
      }
      if (probeStoppedRead) {
        const label = offlineDevice ? `（${offlineDevice}）` : "";
        logger?.event?.("device_stall_aborted", { device: offlineDevice });
        yield { type: "error", error: new CapyError("upstream_unavailable", `无头设备${label}已掉线，Capy 线程在等待设备重连，本次请求已中止。设备会自动重连；恢复后请重试。`) };
        return;
      }
      if (step.done) return;
      lastActivityAt = clock.now();
      checkAbort();
      yield step.value;
    }
  } finally {
    // 异步生成器的 return 会排在挂起的 next 后面。取消或探测中止时只接住收尾拒绝，不等静默源。
    if (probeStoppedRead || signal?.aborted) {
      void closeIterator(iterator);
    } else if (!signal) {
      await closeIterator(iterator);
    } else {
      // 先监听再调用 return，覆盖收尾回调本身同步触发的取消。
      const stopped = Promise.withResolvers();
      signal.addEventListener("abort", stopped.resolve, { once: true });
      try {
        await Promise.race([closeIterator(iterator), stopped.promise]);
        checkAbort();
      } finally {
        signal.removeEventListener("abort", stopped.resolve);
      }
    }
  }
}

// 收尾错误不能覆盖读取错误或主动取消。即使不等待关闭，拒绝也已在这里处理。
async function closeIterator(iterator) {
  try {
    await iterator.return?.();
  } catch {}
}
