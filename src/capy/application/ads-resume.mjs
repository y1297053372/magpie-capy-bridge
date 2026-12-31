import { spawn } from "node:child_process";
import { CAPY_ORIGIN } from "../adapters/capy/endpoints.mjs";
import { createAdsNotLoadedError, isAdsNotLoadedError } from "../domain/errors.mjs";
import { waitWithKeepalive } from "./stream.mjs";

const DEFAULT_WAIT_MS = 90_000;
const DEFAULT_RETRY_MS = 8000;
const DEFAULT_KEEPALIVE_MS = 10_000;

// 组织路径只在 App API 得到确认。网页链接只携带线程编号，不拼接会话或鉴权参数。
export function capyThreadUrl(jamId, orgId) {
  const id = typeof jamId === "string" ? jamId.trim() : "";
  if (!id || id === "." || id === "..") return `${CAPY_ORIGIN}/`;
  return `${CAPY_ORIGIN}/threads/${encodeURIComponent(id.toWellFormed())}`;
}

export function enrichAdsNotLoadedError(error, { jamId, waitedMs } = {}) {
  // 只接受线程编号，避免把误传的完整 URL 及其查询参数编码进路径。
  const id = typeof jamId === "string" ? jamId.trim() : "";
  const enriched = createAdsNotLoadedError({
    threadUrl: /^[\w-]+$/u.test(id) ? capyThreadUrl(id) : undefined,
    waitedSec: waitedMs > 0 ? waitedMs / 1000 : undefined,
  });
  enriched.cause = error;
  return enriched;
}

function enabled(value) {
  return /^(?:1|true)$/iu.test(String(value).trim());
}

function milliseconds(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || value == null || !String(value).trim()) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function resolveAdsResumeConfig(options = {}, env = process.env) {
  const waitOnAds = enabled(options.waitOnAds ?? env.MAGPIE_CAPY_WAIT_ON_ADS);
  return {
    waitOnAds,
    openOnAds: enabled(options.openOnAds ?? env.MAGPIE_CAPY_OPEN_ON_ADS ?? waitOnAds),
    waitMs: milliseconds(options.waitMs ?? env.MAGPIE_CAPY_ADS_WAIT_MS, DEFAULT_WAIT_MS, 5000, 600_000),
    retryMs: milliseconds(options.retryMs ?? env.MAGPIE_CAPY_ADS_RETRY_MS, DEFAULT_RETRY_MS, 1000, 60_000),
    keepaliveMs: milliseconds(options.keepaliveMs ?? env.MAGPIE_CAPY_ADS_KEEPALIVE_MS, DEFAULT_KEEPALIVE_MS, 1000, 60_000),
  };
}

// 只交给系统默认浏览器。URL 由上面的固定站点构造，绝不执行 shell 或处理广告内容。
function openInBrowser(url) {
  const [command, ...args] = process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
    : process.platform === "darwin" ? ["open", url] : ["xdg-open", url];
  const child = spawn(command, args, { shell: false, stdio: "ignore", detached: true, windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

function tryOpen(open, url, logger) {
  const failed = () => {
    try { logger?.event?.("ads_open_failed", {}); } catch {}
  };
  try { Promise.resolve(open(url)).catch(failed); } catch { failed(); }
}

export async function* runWithAdsResume({
  attempt, isAdsBlocked = isAdsNotLoadedError, jamId, config = resolveAdsResumeConfig(), signal,
  onOpenUrl = openInBrowser, onBeforeRetry, logger, canRetry = () => true,
}) {
  const waitOnAds = enabled(config.waitOnAds);
  const openOnAds = enabled(config.openOnAds ?? waitOnAds);
  const { waitMs = DEFAULT_WAIT_MS, retryMs = DEFAULT_RETRY_MS, keepaliveMs = DEFAULT_KEEPALIVE_MS } = config;
  let startedAt, heartbeat, threadId, lastError;
  let emittedOutput = false;
  const blocked = () => enrichAdsNotLoadedError(lastError, {
    jamId: threadId, waitedMs: startedAt === undefined ? 0 : Date.now() - startedAt,
  });
  for (;;) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      for await (const event of await attempt()) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (event.type === "error" && isAdsBlocked(event.error)) throw event.error;
        if (["delta", "final", "reasoning", "tool"].includes(event.type)) emittedOutput = true;
        yield event;
      }
      return;
    } catch (error) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (!isAdsBlocked(error)) throw error;
      lastError = error;
    }
    if (startedAt === undefined) {
      threadId = typeof jamId === "function" ? jamId() : jamId;
      if (emittedOutput) throw blocked();
      if (openOnAds) tryOpen(onOpenUrl, capyThreadUrl(threadId), logger);
      if (!waitOnAds) throw blocked();
      startedAt = Date.now();
      heartbeat = { interval: keepaliveMs, next: keepaliveMs > 0 ? startedAt + keepaliveMs : Infinity };
    }
    if (emittedOutput || !canRetry()) throw blocked();
    const deadline = startedAt + waitMs;
    const retryAt = Date.now() + retryMs;
    yield* waitWithKeepalive(undefined, heartbeat, signal, Math.min(deadline, retryAt));
    if (Date.now() >= deadline || !canRetry()) throw blocked();
    if (onBeforeRetry) {
      // 共享换票可能迟于截止时间返回。关闭本次预检，防止迟到的结果继续访问线程。
      const controller = new AbortController();
      const probe = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      try {
        const pending = Promise.resolve(onBeforeRetry(threadId, probe));
        yield* waitWithKeepalive(pending, heartbeat, signal, deadline);
      } finally {
        controller.abort();
      }
    }
    if (Date.now() >= deadline || !canRetry()) throw blocked();
  }
}
