import { finished } from "node:stream";
import { CapyError } from "../../domain/errors.mjs";
import { isSecretKey, redact, truncate } from "../../observability/redact.mjs";
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
// 超限时不能保留无法完整脱敏的前缀，也不能让空白前缀触发 400 重试。
const OMITTED_ERROR = "Capy 错误正文超过 64 KiB，已省略";
export const MAX_429_RETRIES = 2;
export const MAX_RETRY_AFTER_MS = 30000;
export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value === null)
    return null;
  const trimmed = value.trim();
  if (!trimmed)
    return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds))
      return null;
    return Number.isFinite(seconds * 1000) ? seconds * 1000 : null;
  }
  if (!/^[A-Za-z]{3},\s\d{1,2}\s[A-Za-z]{3}\s\d{4}\s\d{2}:\d{2}:\d{2}\sGMT$/.test(trimmed))
    return null;
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs))
    return null;
  return Math.max(0, dateMs - nowMs);
}
export function retryDelayMs(headers, attempt, nowMs = Date.now()) {
  const after = parseRetryAfterMs(headers.get("retry-after"), nowMs);
  if (after !== null)
    return after;
  const base = Math.min(1500 * 2 ** Math.max(0, attempt - 1), 12000);
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.min(Math.round(base * jitter), MAX_RETRY_AFTER_MS);
}
export async function defaultSleep(ms, signal) {
  if (ms <= 0)
    return;
  if (signal?.aborted)
    throw new DOMException("Aborted", "AbortError");
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
// lookup 和部分 fetch 实现没有原生取消能力。停止等待，清理迟到的响应。
export async function withSignal(signal, start, onLate, finishPendingPut = false) {
  signal.throwIfAborted();
  let abort;
  let timer;
  let stopped = false;
  const cancelled = new Promise((_, reject) => {
    const stop = () => {
      stopped = true;
      reject(signal.reason);
    };
    // PUT 已在同一轮确认时保留回执，避免把上传成功当成未提交而再次上传。
    // 传输层仍立即收到 signal，只有不响应取消的实现才会等到下一轮。
    abort = () => {
      if (finishPendingPut)
        timer = setTimeout(stop, 0);
      else
        stop();
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start();
    }).then((value) => {
      if (stopped) {
        onLate?.(value);
        throw signal.reason;
      }
      return value;
    });
    return await Promise.race([result, cancelled]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}
function attemptSignal(outerSignal, timeoutMs) {
  if (timeoutMs === undefined && outerSignal)
    return { signal: outerSignal, cleanup() {} };
  const controller = new AbortController;
  let timer;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  }
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted)
      controller.abort(outerSignal.reason);
    else
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timer,
    cleanup: () => {
      if (timer !== undefined)
        clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    }
  };
}
async function discard(response) {
  try { await response.body?.cancel(); } catch {}
}

// finished 对 Web 流的通知可能晚于 read() 返回。自行读流时在 finally 同步清理，
// 直接交给调用方的流仍由 finished 观察，不锁定或替换原流。
const bodyCleanups = new WeakMap();
export function onBodyFinished(body, cleanup) {
  if (!(body instanceof ReadableStream))
    return cleanup();
  const callbacks = bodyCleanups.get(body);
  if (callbacks) {
    callbacks.push(cleanup);
    return;
  }
  bodyCleanups.set(body, [cleanup]);
  finished(body, { cleanup: true }, () => finishBody(body));
}
function finishBody(body) {
  const callbacks = bodyCleanups.get(body);
  if (!callbacks)
    return;
  bodyCleanups.delete(body);
  for (const cleanup of callbacks)
    cleanup();
}
async function readBody(response, signal) {
  try {
    return await readLimitedBody(response, signal);
  } finally {
    finishBody(response.body);
  }
}
// 按实际解码后的字节计数。成功数据需要完整解析，错误正文仅供诊断。
async function readLimitedBody(response, signal) {
  const limit = response.ok ? MAX_JSON_BYTES : MAX_ERROR_BYTES;
  signal.throwIfAborted();
  if (!response.body?.getReader || Object.hasOwn(response, "text")) {
    const text = await withSignal(signal, () => response.text());
    if (Buffer.byteLength(text) <= limit)
      return text;
    if (response.ok)
      throw new CapyError("upstream_error", "Capy 响应体超过 16 MiB");
    return OMITTED_ERROR;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = limit;
  let text = "";
  try {
    return await withSignal(signal, async () => {
      for (;;) {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done)
          return text + decoder.decode();
        if (value.byteLength > remaining) {
          if (response.ok)
            throw new CapyError("upstream_error", "Capy 响应体超过 16 MiB");
          void reader.cancel().catch(() => {});
          return OMITTED_ERROR;
        }
        text += decoder.decode(value, { stream: true });
        remaining -= value.byteLength;
      }
    });
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
export function fetchWith429Retry(fetchImpl, url, init, options = {}) {
  return runAttempts(fetchImpl, url, init, options, false);
}
async function runAttempts(fetchImpl, url, init, options, readFinal) {
  const maxRetries = options.maxRetries ?? MAX_429_RETRIES;
  const sleep = options.sleep ?? defaultSleep;
  const outerSignal = init.signal ?? undefined;
  for (let attempt = 0; ; attempt++) {
    const { signal, timer, cleanup } = attemptSignal(outerSignal, options.attemptTimeoutMs);
    let response;
    try {
      response = await withSignal(signal, () => fetchImpl(url, { ...init, signal }), discard);
      const probe400 = options.retryEmpty400 && response.status === 400;
      const canRetry = attempt < maxRetries && (response.status === 429 || probe400);
      const after = canRetry ? parseRetryAfterMs(response.headers.get("retry-after")) : null;
      let retry = canRetry && (after === null || after <= MAX_RETRY_AFTER_MS);
      if (retry && probe400) {
        const text = await readBody(response, signal);
        if (text.trim() !== "" || Buffer.byteLength(text) >= MAX_ERROR_BYTES) {
          response = new Response(text, { status: 400, statusText: response.statusText, headers: response.headers });
          retry = false;
        }
      }
      if (!retry) {
        if (!readFinal)
          return response;
        // 正文单独计时，仍用传输层收到的信号，让取消能到达已返回响应头的连接。
        timer?.refresh?.();
        return { response, text: await readBody(response, signal) };
      }
      if (!probe400)
        void discard(response);
    } finally {
      cleanup();
    }
    await sleep(retryDelayMs(response.headers, attempt + 1), outerSignal);
  }
}
function isAbortError(error) {
  return error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError");
}
function errorField(key, value) {
  if (isSecretKey(key))
    return "[redacted]";
  return typeof value === "string" ? redact(value) : value;
}
export async function requestJson(fetchImpl, url, init = {}, timeoutMs = 30000, retry) {
  const outerSignal = init.signal ?? undefined;
  try {
    let { response, text } = await runAttempts(fetchImpl, url, init, {
      ...retry ?? { maxRetries: 0 },
      attemptTimeoutMs: timeoutMs
    }, true);
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text, response.ok ? undefined : errorField);
        if (!response.ok)
          text = JSON.stringify(body);
      } catch {
        // 成功响应还可能是 NDJSON，由调用方继续解析原文。
        if (!response.ok)
          text = redact(text);
      }
    }
    // 脱敏替换或重新序列化也可能使诊断文本增大。
    if (!response.ok && Buffer.byteLength(text) > MAX_ERROR_BYTES)
      text = OMITTED_ERROR;
    return { response, body, text };
  } catch (error) {
    if (error instanceof CapyError)
      throw error;
    if (isAbortError(error) && !outerSignal?.aborted)
      throw new CapyError("upstream_timeout", "连接 Capy 超时，请检查网络/代理后重试");
    const message = outerSignal?.aborted ? "请求已取消" : truncate(redact(error instanceof Error ? error.message : error));
    throw new CapyError("upstream_unavailable", "连接 Capy 失败：" + message);
  }
}
