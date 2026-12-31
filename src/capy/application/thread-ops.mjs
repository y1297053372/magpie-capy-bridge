import { accountKey } from "../domain/account.mjs";
import { buildPrompt } from "../domain/chat.mjs";
import { CapyError, adsNotLoadedError, isAdsNotLoadedMessage, missingFinalReply } from "../domain/errors.mjs";
import { defaultSleep } from "../adapters/platform/http.mjs";
import { compactMetadata } from "../adapters/capy/realtime-events.mjs";
import { threadStateOf } from "./thread-state.mjs";
import { PublicSseNormalizer } from "./stream.mjs";
import { forcedToolName } from "./tool-bridge.mjs";
import { isSessionExpired, jwtExpiresAt, withFreshJwt } from "./session-jwt.mjs";

const JWT_TTL_MS = 35_000;
const MAX_JWT_ENTRIES = 128;
const PROBE_MAX_READS = 3;

export function onceRelease(fn) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fn();
  };
}

// 原生工具桥主轨下的 tool_choice 约束：旧 JSON 信封模式的 PromptToolBridge.instruction
// 已经自带同类文字要求，这里只为主轨补一句简短指令；真正的硬约束由流结束校验兜底。
export function toolChoiceDirective(toolChoice) {
  const forced = forcedToolName(toolChoice);
  if (forced)
    return `本轮 tool_choice 指定必须调用工具 "${forced}"，不能调用其他工具，也不能只用文本回答。`;
  if (toolChoice === "required")
    return "本轮 tool_choice=required：必须至少调用一个工具，不能只用文本回答。";
  if (toolChoice === "none")
    return "本轮 tool_choice=none：禁止调用任何工具，请直接用文本回答。";
  return "";
}

export function toolChoiceRequiresCall(toolChoice) {
  return toolChoice === "required" || Boolean(forcedToolName(toolChoice));
}

export function recordUsage(realUsage, u) {
  if (!u || typeof u !== "object") return;
  realUsage.samples = (realUsage.samples ?? 0) + 1;
  if (u.inputTokens !== undefined) realUsage.promptTokens = u.inputTokens;
  if (u.outputTokens !== undefined) realUsage.completionTokens = (realUsage.completionTokens ?? 0) + u.outputTokens;
  if (u.cacheReadTokens !== undefined) realUsage.cachedTokens = u.cacheReadTokens;
  if (u.cacheWriteTokens !== undefined) realUsage.cacheWriteTokens = (realUsage.cacheWriteTokens ?? 0) + u.cacheWriteTokens;
  if (u.reasoningTokens !== undefined) realUsage.reasoningTokens = (realUsage.reasoningTokens ?? 0) + u.reasoningTokens;
}

export function targetKeyOf(target) {
  if (!target)
    return "";
  return JSON.stringify({
    projectId: target.projectId ?? "",
    deviceId: target.deviceId ?? "",
    workspace: target.workspace ?? null,
  });
}

export function isMissingThreadError(error) {
  if (!(error instanceof CapyError) || !["upstream_error", "not_found"].includes(error.kind))
    return false;
  // getJam 的 missing 由按 ID 查询的结果给出。权限、附件等其他资源缺失都不能据此重发。
  const detail = typeof error.detail === "string" ? error.detail : "";
  const direct = error.status === 404 || error.status === 410;
  if (!detail) return direct;
  return (direct || error.status === 502)
    && (detail === "missing" || /^(?:capy\/)?(?:Jam|Thread)NotFound$/iu.test(detail));
}

export function askError(detail) {
  const ask = detail?.ask;
  if (!ask)
    return null;
  if (ask.kind === "credits") {
    return new CapyError("insufficient_quota", ask.text || "Capy 额度不足");
  }
  if (ask.kind === "desktop") {
    return new CapyError("upstream_unavailable", ask.text || "Capy 线程需要人工/桌面端操作", {
      hint: "本轮正在等待人工操作。请在 Capy 桌面端查看原会话的提示，处理后再继续。"
    });
  }
  return new CapyError("upstream_error", ask.text || `Capy 线程阻塞：${ask.kind}`);
}

export function isEmptyReplyError(error) {
  if (!error)
    return false;
  if (error instanceof CapyError && (error.status < 500 || !["upstream_error", "upstream_unavailable"].includes(error.kind)))
    return false;
  const parts = [error.message, error.detail, error.code].filter((value) => typeof value === "string");
  return /empty reply|answered nothing|empty[_-]?(?:turn|reply)/iu.test(parts.join(" "));
}

export function mapJamError(code, message) {
  if (isAdsNotLoadedMessage(message))
    return adsNotLoadedError();
  if (code === "region_unsupported")
    return new CapyError("region_unsupported", message, { detail: code });
  if (code === "unauthorized")
    return new CapyError("session_expired", message, { detail: code });
  if (code === "forbidden")
    return new CapyError("upstream_error", message, { status: 403, detail: code });
  if (code === "rate_limited")
    return new CapyError("rate_limited", message, { detail: code });
  if (/quota|credit/iu.test(code))
    return new CapyError("insufficient_quota", message, { detail: code });
  if (/ModelSelection/iu.test(code))
    return new CapyError("model_not_found", message, { detail: code });
  return new CapyError("upstream_error", message, { detail: code });
}

export function isAbort(error) {
  return error instanceof DOMException && error.name === "AbortError";
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// 每个 ChatUseCase 实例独立缓存。同一账户的不同 Clerk 会话不能共用结果；命中不改变插入顺序。
export function createJwtCache({ app, clock, ttlMs = JWT_TTL_MS, maxEntries = MAX_JWT_ENTRIES }) {
  const jwtCache = new Map();
  const jwtInflight = new Map();
  const refreshes = new WeakMap();
  const keyOf = session => `${accountKey(session)}:${session.clerk.sessionId}`;

  function invalidate(session, staleJwt) {
    const key = keyOf(session);
    if (staleJwt === undefined || jwtCache.get(key)?.jwt === staleJwt)
      jwtCache.delete(key);
  }

  async function sessionJwt(session, signal, { forceRefresh = false } = {}) {
    const key = keyOf(session);
    const inflight = jwtInflight.get(key);
    const now = clock.now();
    // 强刷只合并近期发起的强刷，绝不等待先前的普通取票。
    const refresh = refreshes.get(inflight);
    if (inflight && (!forceRefresh || (refresh?.until > now && !refresh.signal?.aborted)))
      return inflight;
    const hit = jwtCache.get(key);
    if (hit && !forceRefresh) {
      if (hit.expiresAt > now)
        return hit.jwt;
      jwtCache.delete(key);
    }
    const task = (async () => {
      const jwt = await app.sessionJwt(session.clerk, signal);
      // 被强刷取代的旧请求可能更晚返回，不能回写或淘汰新票。
      if (jwtInflight.get(key) !== task || maxEntries <= 0) return jwt;
      const received = clock.now();
      const expiresAt = jwtExpiresAt(jwt, received, ttlMs);
      jwtCache.delete(key);
      if (expiresAt <= received) return jwt;
      while (jwtCache.size >= maxEntries) {
        const oldest = jwtCache.keys().next().value;
        if (oldest === undefined)
          break;
        jwtCache.delete(oldest);
      }
      jwtCache.set(key, { jwt, expiresAt });
      return jwt;
    })();
    jwtInflight.set(key, task);
    if (forceRefresh) refreshes.set(task, { until: now + ttlMs, signal });
    try {
      return await task;
    } finally {
      if (jwtInflight.get(key) === task)
        jwtInflight.delete(key);
    }
  }

  const auth = { sessionJwt, invalidate };
  return { jwtCache, jwtInflight, ...auth, withFreshJwt: withFreshJwt.bind(null, auth) };
}

// 回合传入已绑定会话的 withJwt。独立调用这些低层函数时仍可显式提供固定票。
function requestWithJwt(auth, signal, fn) {
  return typeof auth === "function" ? auth(signal, fn) : fn(auth);
}

function optionalDetail(error) {
  if (isSessionExpired(error)) throw error;
  return null;
}

export async function readThreadDetail(options, auth, orgId, jamId, signal, clientId) {
  try {
    const detail = await requestWithJwt(auth, signal, jwt =>
      options.app.getJam(jwt, orgId, jamId, signal, clientId, { maxRetries: 0 }));
    return { detail };
  } catch (error) {
    return { error };
  }
}

export async function threadState(
  { toolBridge, readThreadDetail: readDetail, recoverWaitingThread: recoverWaiting },
  auth, orgId, jamId, signal, clientId = "",
  { lease, prefetched, readOnly, probe = { reads: 0 }, deviceOffline, singleRead } = {},
) {
  for (let attempt = 0; attempt < PROBE_MAX_READS; attempt += 1) {
    if (signal?.aborted)
      return "aborted";
    if (lease?.isCurrent?.() === false)
      throw new CapyError("invalid_request", "会话引用已失效，请重发完整对话历史");
    if (deviceOffline?.()) return "offline";
    const early = attempt === 0 && prefetched;
    if (!early) probe.reads++;
    const sample = await (early || readDetail(auth, orgId, jamId, signal, clientId));
    if (signal?.aborted)
      return "aborted";
    if (lease?.isCurrent?.() === false)
      throw new CapyError("invalid_request", "会话引用已失效，请重发完整对话历史");
    const { detail, error } = sample;
    if ("error" in sample) {
      if (isAbort(error) || error?.name === "AbortError")
        throw error;
      // 限流/鉴权失败必须原样上抛（带 retryAfter），不能在探测循环里被吞成 busy 再放大重试。
      if (error instanceof CapyError && ([401, 402, 403, 429].includes(error.status) || error.kind === "rate_limited" || error.kind === "model_not_found" || error.code === "rate_limited" || error.retryAfterMs != null))
        throw error;
      if (isMissingThreadError(error))
        return "missing";
      if (!singleRead && attempt + 1 < PROBE_MAX_READS && (!(error instanceof CapyError) || error.retryable)) {
        await defaultSleep(250 * 2 ** attempt + Math.floor(Math.random() * 100), signal);
        continue;
      }
      if (error instanceof CapyError)
        throw error;
      throw new CapyError("upstream_unavailable", "读取会话状态失败，请稍后重试", { cause: error });
    }
    if (detail?.id && detail.id !== jamId)
      throw new CapyError("upstream_unavailable", "返回的会话与探测目标不符，请稍后重试");
    if (deviceOffline?.()) return "offline";
    const state = threadStateOf(detail);
    if (state === "waiting") {
      if (readOnly || detail.ask !== null || !lease?.isCurrent?.() || lease.entry?.jamId !== jamId
        || toolBridge?.contextOf?.(jamId) || toolBridge?.hasPending?.(jamId))
        return "waiting";
      // 设备准备期间状态可能变化。只对可能触发中断的预读结果再确认一次。
      if (early)
        continue;
      const result = await recoverWaiting(auth, orgId, jamId, signal, clientId);
      probe.recovered = result === "idle";
      return result;
    }
    if (singleRead || state !== "running") return state;
    probe.running = true;
    if (attempt + 1 < PROBE_MAX_READS)
      await defaultSleep(200, signal);
  }
  return "busy";
}

export async function recoverWaitingThread(options, auth, orgId, jamId, signal, clientId) {
  let ok = false;
  try {
    const timeout = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(5000) : undefined;
    const interruptSignal = signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout;
    await requestWithJwt(auth, interruptSignal, jwt => options.app.interruptJam(jwt, orgId, jamId, interruptSignal, clientId));
    ok = true;
  } catch (error) {
    if (isSessionExpired(error)) throw error;
  }
  options.logger?.event?.("waiting_auto_interrupt", { jamId, ok });
  return ok ? "idle" : "waiting";
}

export async function waitForIdle(options, auth, orgId, jamId, signal, clientId = "") {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (signal?.aborted)
      return false;
    const detail = await requestWithJwt(auth, signal, jwt =>
      options.app.getJam(jwt, orgId, jamId, signal, clientId)).catch(optionalDetail);
    const status = String(detail?.status ?? "").toLowerCase();
    const runStatus = String(detail?.runStatus ?? "").toLowerCase();
    if (signal?.aborted || !detail || status === "failed" || status === "waiting" || runStatus === "failed" || runStatus === "waiting")
      return false;
    const idle = (value) => value === "idle" || value === "done";
    if ((idle(status) || idle(runStatus)) && status !== "working" && status !== "running" && runStatus !== "running" && runStatus !== "working")
      return true;
    if (attempt < 9) {
      try {
        await defaultSleep(200, signal);
      } catch (error) {
        if (signal?.aborted || isAbort(error) || error?.name === "AbortError") return false;
        throw error;
      }
    }
  }
  return false;
}

// 只认有序列表中的明确边界。分页截断导致找不到回执时，不能把末尾的历史压缩算作本轮。
export function findPostSendCompaction(events, sentMessageId, priorCompactIds) {
  if (!Array.isArray(events)) return;
  let start = 0;
  if (typeof sentMessageId === "string" && sentMessageId.trim()) {
    const index = events.findLastIndex(event => event?.kind === "message" && event.id === sentMessageId);
    if (index < 0) return;
    start = index + 1;
  } else if (!(priorCompactIds instanceof Set)) {
    return;
  }
  let evidence;
  for (let i = start; i < events.length; i++) {
    const event = events[i];
    if (!event) continue;
    const state = event.state ?? event.payload?.state;
    if (event.kind === "error" || event.kind === "failed" || state === "failed" || event.status === "failed") {
      // 只有旧 ID 集合时，首个新 compact 之前的失败可能也属于历史。
      if (start > 0 || evidence) return;
      continue;
    }
    if (event.kind !== "compact" || typeof event.id !== "string" || !event.id.trim()
      || priorCompactIds?.has(event.id) || (state != null && state !== "committed")) continue;
    evidence = { id: event.id, ...compactMetadata(event) };
  }
  return evidence;
}

export async function jamFailure(options, auth, orgId, jamId, signal, clientId = "") {
  const detail = await requestWithJwt(auth, signal, jwt =>
    options.app.getJam(jwt, orgId, jamId, signal, clientId)).catch(optionalDetail);
  const blocked = askError(detail);
  if (blocked)
    return blocked;
  const status = String(detail?.status ?? "").toLowerCase();
  const runStatus = String(detail?.runStatus ?? "").toLowerCase();
  if (status !== "failed" && runStatus !== "failed")
    return null;
  const events = await requestWithJwt(auth, signal, jwt =>
    options.app.getJamEvents(jwt, orgId, jamId, signal, clientId)).catch(optionalDetail) ?? [];
  for (const event of [...events].reverse()) {
    if (event.kind !== "error")
      continue;
    const code = event.payload?.code ?? "";
    const message = event.payload?.message ?? "Capy 线程失败";
    return mapJamError(code, message);
  }
  return new CapyError("upstream_error", "Capy 线程失败，但没有返回错误详情");
}

// 读取线程广告（广告赞助模型的展示凭据），对应官方客户端打开线程时的 GET /ad。
// 只用于广告模型的复用线程预检；结果只记是否成功与字段数，不记录广告内容。
export async function preflightThreadAd(options, session, auth, jamId, signal) {
  const app = options.app;
  if (!app || typeof app.getThreadAd !== "function")
    return null;
  try {
    const ad = await requestWithJwt(auth, signal, jwt =>
      app.getThreadAd(jwt, session.orgId, jamId, signal, session.clientId));
    const fields = ad && typeof ad === "object" && !Array.isArray(ad) ? Object.keys(ad).length : 0;
    options.logger?.event?.("thread_ad_preflight", { jamId, ok: true, fields });
    return ad;
  } catch (error) {
    if (isSessionExpired(error) || isAbort(error) || error?.name === "AbortError")
      throw error;
    options.logger?.event?.("thread_ad_preflight", { jamId, ok: false, error: errorMessage(error).slice(0, 200) });
    return null;
  }
}

export async function cancelJam(options, auth, session, jamId) {
  try {
    options.toolBridge?.cancel(jamId);
    options.nativeToolGuard?.unblock(jamId);
    await withFreshJwt(auth, session, undefined, jwt =>
      options.app.interruptJam(jwt, session.orgId, jamId, undefined, session.clientId));
  } catch {}
}

export async function* streamCompactionSummary(
  options, { sessionJwt, withJwt, resolveTarget, jamFailure, attachmentsReady },
  session, request, run, preflightFiles, modelId,
) {
  run.historyKind = "compaction_summary";
  const realUsage = (run.realUsage = {});
  run.contextBefore = undefined;
  const { ids, app, device, realtime } = options;
  const jamId = "jam_" + ids.ulid();
  let createAttempted = false, created = false, finished = false;
  try {
    const message = buildPrompt(request.messages, { allowTruncation: false, nonce: ids.uuid() });
    if (message === null)
      throw new CapyError("invalid_request", "摘要输入过长，无法完整发送");
    await sessionJwt(session, run.signal);
    const target = await resolveTarget(session, run);
    const deviceId = target?.deviceId || (await device.ensure(session, run.signal)).id;
    const files = run.uploadFiles ? await run.uploadFiles(0)
      : run.fileEntries?.filter(e => e?.file).map(e => e.file) ?? run.files ?? [];
    if (preflightFiles) yield attachmentsReady;
    run.signal?.throwIfAborted();
    const requestId = ids.ulid();
    const input = {
      jamId, requestId, clientKey: requestId, modelId, deviceId, message,
      ...target?.projectId ? { projectId: target.projectId } : {},
      ...target?.workspace ? { workspace: target.workspace } : {},
      ...run.reasoningMode ? { reasoningMode: run.reasoningMode } : {},
      ...files.length ? { files } : {},
    };
    const thread = await withJwt(run.signal, jwt => {
      createAttempted = true;
      return app.createJam(jwt, session.orgId, input, run.signal, session.clientId, { retry: false });
    });
    if (thread?.id !== jamId || thread.primaryMachine?.kind !== "device")
      throw new CapyError("upstream_unavailable", "摘要未获得独立设备线程");
    created = true;
    run.onThread?.(thread);
    const detail = thread.ask === undefined
      ? await withJwt(run.signal, jwt => app.getJam(jwt, session.orgId, jamId, run.signal, session.clientId)) : thread;
    const blocked = askError(detail);
    if (blocked) throw blocked;

    const publicEvents = async function* (api) {
      const normalizer = new PublicSseNormalizer();
      for await (const frame of api.streamThread(session.accessToken, jamId, run.signal)) {
        yield* normalizer.push(frame);
        if (normalizer.completed) break;
      }
      yield* normalizer.finish();
    };
    const events = realtime ? realtime.stream({
      token: await sessionJwt(session, run.signal),
      refreshToken: () => sessionJwt(session, run.signal, { forceRefresh: true }), jamId, signal: run.signal,
    }) : publicEvents(options.publicApi);
    let hasText = false;
    for await (const event of events) {
      run.signal?.throwIfAborted();
      if (event.type === "error") throw event.error;
      if (event.type === "failed")
        throw await jamFailure(withJwt, session.orgId, jamId, run.signal, session.clientId)
          ?? new CapyError("upstream_error", "摘要线程失败");
      if (event.type === "delta" || event.type === "final") {
        if (event.fallback) throw missingFinalReply();
        if (event.text?.trim()) hasText = true;
        yield event;
      } else if (event.type === "done") {
        finished = true;
        if (!hasText) throw missingFinalReply();
        yield event;
        return;
      } else if (event.type === "usage") {
        recordUsage(realUsage, event.usage);
      } else if (event.type !== "reasoning" && event.type !== "compact") {
        throw new CapyError("upstream_unavailable", "摘要线程只接受文字答复");
      }
    }
    throw new CapyError("upstream_unavailable", "摘要流在完成前中断");
  } finally {
    if (created && !finished) {
      try {
        const timeout = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(5000) : undefined;
        await withJwt(timeout, jwt => app.interruptJam(jwt, session.orgId, jamId, timeout, session.clientId));
      } catch {}
    }
    if (createAttempted) {
      try { await options.onCompactionSummaryFinished?.(jamId, session); } catch {}
    }
  }
}
