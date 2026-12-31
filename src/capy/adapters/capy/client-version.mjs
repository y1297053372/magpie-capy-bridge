import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const CAPY_DOWNLOAD_URL = "https://capy.ai/download";
export const CAPY_UPDATE_MANIFEST_URL = "https://downloads.capy.ai/stable/latest.yml";
export const FALLBACK_DESKTOP_VERSION = "0.14.1";
export const DESKTOP_CHROME_VERSION = "156.0.8078.100";
export const DESKTOP_ELECTRON_VERSION = "45.3.3";
// 进程级唯一客户端画像：任何通道探测到新版本后，UA 与 clientVersion 一起更新。
let activeVersion = FALLBACK_DESKTOP_VERSION;
export let UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Capy/${activeVersion} Chrome/${DESKTOP_CHROME_VERSION} Electron/${DESKTOP_ELECTRON_VERSION} Safari/537.36`;
export function activeDesktopVersion() {
  return activeVersion;
}
export function rememberDesktopVersion(version) {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version))
    return;
  activeVersion = version;
  UA = desktopUserAgent(version);
}
export const DEFAULT_VERSION_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_VERSION_TIMEOUT_MS = 6000;
export const VERSION_FAILURE_TTL_MS = 5 * 60 * 1000;
const VERSION_RE = /\bVersion\s+(\d+\.\d+\.\d+)(?=$|[\s<"'])/u;
const MANIFEST_VERSION_RE = /^version:[ \t]*(\d+\.\d+\.\d+)[ \t]*$/mu;

export function parseManifestVersion(text) {
  return MANIFEST_VERSION_RE.exec(String(text ?? ""))?.[1] ?? null;
}

export function parseDesktopVersion(html) {
  const match = VERSION_RE.exec(html);
  const version = match?.[1];
  return version ? version : null;
}

export function desktopUserAgent(version) {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Capy/${version} Chrome/${DESKTOP_CHROME_VERSION} Electron/${DESKTOP_ELECTRON_VERSION} Safari/537.36`;
}

export function desktopSecChUa() {
  const major = DESKTOP_CHROME_VERSION.split(".")[0] ?? "";
  return `"Not:A-Brand";v="8", "Chromium";v="${major}"`;
}

// 同一进程内按探测成功的顺序替换文件。写入失败不影响上次完整缓存。
const pendingWrites = new Map();
function persistVersion(file, version, at) {
  const previous = pendingWrites.get(file) ?? Promise.resolve();
  const pending = previous.then(async () => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + "." + randomUUID() + ".tmp";
    let written = false;
    try {
      await fs.promises.writeFile(tmp, JSON.stringify({ version, at }), { flag: "wx", mode: 0o600 });
      written = true;
      await fs.promises.rename(tmp, file);
    } catch (error) {
      if (written || error?.code !== "EEXIST") await fs.promises.unlink(tmp).catch(() => {});
    }
  }).catch(() => {}).finally(() => {
    if (pendingWrites.get(file) === pending) pendingWrites.delete(file);
  });
  pendingWrites.set(file, pending);
}

export function createDesktopVersionProbe(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const downloadUrl = options.downloadUrl ?? CAPY_DOWNLOAD_URL;
  const ttlMs = options.ttlMs ?? DEFAULT_VERSION_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
  const manifestTimeoutMs = Number(options.manifestTimeoutMs) > 0 ? Number(options.manifestTimeoutMs) : Math.min(timeoutMs, 4000);
  const now = options.now ?? Date.now;
  const cacheFile = typeof options.stateDir === "string" && options.stateDir.trim()
    ? path.resolve(options.stateDir, "desktop-version.json")
    : "";
  let cached = null;
  if (cacheFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (typeof saved?.version === "string" && /^\d+\.\d+\.\d+$/u.test(saved.version)) {
        // atMs=null 表示本地落盘缓存仅供兜底与首屏 UA，不命中新鲜 TTL，后台照常探测最新版本。
        cached = { version: saved.version, atMs: null };
        rememberDesktopVersion(saved.version);
      }
    } catch {}
  }
  let inFlight = null;
  let negativeUntil = 0;
  let warned = false;

  function fallbackVersion() {
    return cached?.version ?? FALLBACK_DESKTOP_VERSION;
  }

  function noteFailure(reason) {
    negativeUntil = now() + VERSION_FAILURE_TTL_MS;
    if (warned)
      return;
    warned = true;
    try {
      options.onWarn?.(`Capy 桌面版本探测失败，回退 ${fallbackVersion()}：${reason}`);
    } catch {}
  }

  function noteSuccess(version) {
    cached = { version, atMs: now() };
    negativeUntil = 0;
    warned = false;
    rememberDesktopVersion(version);
    if (cacheFile) persistVersion(cacheFile, version, cached.atMs);
  }

  // 两个来源各有独立的截止时间，覆盖响应正文读取和忽略取消信号的实现。
  async function fetchText(url, ms, headers = {}) {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(controller.signal.reason);
      }, Math.max(1, ms));
    });
    async function read() {
      const response = await fetchImpl(url, {
        signal: controller.signal,
        headers: { "user-agent": UA, ...headers }
      });
      if (!response?.ok) throw new Error("HTTP " + response?.status);
      return response.text();
    }
    try {
      return await Promise.race([read(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function probe() {
    const manifestVersion = await fetchText(CAPY_UPDATE_MANIFEST_URL, manifestTimeoutMs, {
      accept: "text/yaml, text/plain;q=0.9, */*;q=0.1"
    }).then(parseManifestVersion).catch(() => null);
    if (manifestVersion) {
      noteSuccess(manifestVersion);
      return manifestVersion;
    }
    try {
      const html = await fetchText(downloadUrl, timeoutMs);
      const version = parseDesktopVersion(html);
      if (!version) {
        noteFailure("下载页与 manifest 都没有版本号");
        return fallbackVersion();
      }
      noteSuccess(version);
      return version;
    } catch (error) {
      const reason = /^HTTP [1-5]\d{2}$/u.test(error?.message) ? error.message
        : error?.name === "AbortError" || error?.name === "TimeoutError" ? "请求超时" : "请求失败";
      noteFailure(reason);
      return fallbackVersion();
    }
  }

  return {
    cachedVersion: () => cached?.version ?? FALLBACK_DESKTOP_VERSION,
    async currentVersion({ force = false } = {}) {
      if (!force && cached && cached.atMs !== null && now() - cached.atMs < ttlMs)
        return cached.version;
      if (!force && now() < negativeUntil)
        return fallbackVersion();
      if (!inFlight) {
        inFlight = probe()
          .catch(() => fallbackVersion())
          .finally(() => {
            inFlight = null;
          });
      }
      return fallbackVersion();
    }
  };
}
