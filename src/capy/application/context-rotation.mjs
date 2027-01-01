import { buildPrompt } from "../domain/chat.mjs";
import { tokenCount } from "../domain/context-usage.mjs";
import { CapyError } from "../domain/errors.mjs";
import { isAbort } from "./thread-ops.mjs";
import { threadUnavailable } from "./thread-state.mjs";
import { promptMessages } from "./turn-projection.mjs";

export const DEFAULT_CONTEXT_WARN_RATIO = 0.8;
export const DEFAULT_CONTEXT_ROTATE_RATIO = 0.95;
export const DEFAULT_CONTEXT_ROTATE_COOLDOWN_MS = 60_000;

// 单独设置轮换比例不启用预检。绝对轮换阈值不依赖总开关。
export function rotationConfigOf(options = {}) {
  const configuredRotate = Number(options.contextRotateTokens);
  const rotateEnabled = configuredRotate > 0 || options.contextRotateEnabled === true;
  const warnEnabled = Number(options.contextWarnTokens) > 0 || Number(options.contextWarnRatio) > 0;
  return { configuredRotate, rotateEnabled, warnEnabled };
}

// 已启用轮换时，即使没有单独配置预警，也按默认比例提前提醒。
export function evaluateContextThresholds(usage, options = {}, config = rotationConfigOf(options)) {
  const { configuredRotate, rotateEnabled, warnEnabled } = config;
  const used = tokenCount(usage?.usedTokens);
  const window = tokenCount(usage?.windowTokens);
  const compactAt = tokenCount(usage?.compactAtTokens);
  const ratioAt = ratio => window > 0 ? Math.floor(window * Number(ratio)) : 0;
  const ratioWarn = ratioAt(options.contextWarnRatio ?? DEFAULT_CONTEXT_WARN_RATIO);
  const ratioRotate = ratioAt(options.contextRotateRatio ?? DEFAULT_CONTEXT_ROTATE_RATIO);
  const warnTokens = Number(options.contextWarnTokens);
  const warnAt = warnTokens > 0 ? warnTokens : ratioWarn;
  const rotateAt = configuredRotate > 0 ? configuredRotate
    : options.contextRotateEnabled === true ? (compactAt > 0 ? compactAt : ratioRotate) : 0;
  const shouldWarn = (warnEnabled || rotateEnabled) && Number.isFinite(used)
    && warnAt > 0 && used >= warnAt && (!rotateAt || used < rotateAt);
  return { used, window, compactAt, warnAt, rotateAt, shouldWarn };
}

// 调用方持有原映射的锁，负责接管候选线程及失败清理。预检本身不发送消息。
export async function prepareContextRotation({
  options, config = rotationConfigOf(options), entry, run, session, withJwt, messages, promptInstruction,
  key, acquired, incremental, historyComplete, recoveredWaiting, probedState,
  hasPending, assertCurrent, probeState, startRotation,
}) {
  const { rotateEnabled, warnEnabled } = config;
  if (!rotateEnabled && !warnEnabled) return;
  const defer = (reason, fields = {}) => {
    if (rotateEnabled)
      options.logger?.event?.("jam_rotation_deferred", { jamId: entry.jamId, reason, ...fields });
  };
  const checkPending = () => {
    if (hasPending(entry.jamId)) {
      defer("pending_tools");
      throw new CapyError("upstream_unavailable", "会话有新到的工具调用，请先处理工具结果");
    }
  };
  if (hasPending(entry.jamId) || entry.heldTool)
    return defer("pending_tools");
  if (recoveredWaiting)
    return defer("waiting_recovered");
  const unsafe = incremental ? "incremental"
    : !key || !acquired?.isCurrent?.() ? "unverified_mapping"
    : !historyComplete || messages.at(-1)?.role !== "user" ? "incomplete_history" : "";
  if (unsafe && !warnEnabled)
    return defer(unsafe);

  let usage;
  try {
    if (options.app.getContextUsage) {
      run.contextBefore = { jamId: entry.jamId, status: "error" };
      usage = await withJwt(run.signal, jwt =>
        options.app.getContextUsage(jwt, session.orgId, entry.jamId, run.signal, session.clientId));
      run.contextBefore.usage = usage;
      run.contextBefore.status = Number.isFinite(usage?.usedTokens) ? "ok" : "missing";
    }
  } catch (error) {
    if (isAbort(error) || error?.name === "AbortError" || error instanceof CapyError) {
      defer("usage_error");
      throw error;
    }
  }
  assertCurrent(entry);
  checkPending();

  const { used, window, compactAt, warnAt, rotateAt, shouldWarn } = evaluateContextThresholds(usage, options, config);
  if (shouldWarn) {
    options.logger?.event?.("context_usage_warning", {
      usedTokens: used, warnAt, compactAtTokens: compactAt || undefined, windowTokens: window || undefined,
    });
  }
  if (!rotateEnabled) return;
  if (unsafe) return defer(unsafe);
  if (!(rotateAt > 0) || !Number.isFinite(used)) return defer("usage_unavailable");
  // 重建本身可能填满新窗口。冷却结束仍处于同一高位时，不应再次重建。
  if (used < rotateAt) {
    entry.rotationAwaitingLow = false;
    return;
  }
  const fields = { usedTokens: used, rotateAt };
  if (entry.lastRotationAt != null
      && options.clock.now() - entry.lastRotationAt < Number(options.contextRotateCooldownMs ?? DEFAULT_CONTEXT_ROTATE_COOLDOWN_MS))
    return defer("cooldown", fields);
  if (entry.rotationAwaitingLow) return defer("awaiting_low", fields);
  const prompt = buildPrompt(promptMessages(messages, Boolean(options.toolBridge)), {
    toolInstruction: promptInstruction, nonce: options.ids.uuid(), allowTruncation: false,
  });
  if (prompt === null)
    return defer("prompt_limit", fields);

  // 同一持锁请求已经确认过状态时不重复探测。仅为轮换探测时不做等待恢复。
  let state = probedState;
  if (!state) {
    try {
      state = await probeState(entry, undefined, true);
    } catch (error) {
      defer("probe_error");
      throw error;
    }
  }
  if (state !== "idle" && state !== "failed") {
    entry.needsProbe = true;
    defer("thread_state", { ...fields, state });
    throw threadUnavailable(state);
  }
  checkPending();
  const transition = startRotation(prompt);
  options.logger?.event?.("jam_rotation_start", { oldJamId: transition.sourceJamId, ...fields });
}
