import fs from "node:fs";
import path from "node:path";

export const CAPY_DOWNLOAD_URL = "https://capy.ai/download";
export const CAPY_UPDATE_MANIFEST_URL = "https://downloads.capy.ai/stable/latest.yml";
export const FALLBACK_DESKTOP_VERSION = "0.14.0";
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
const VERSION_RE = /Version\s+(\d+\.\d+\.\d+)/;
const MANIFEST_VERSION_RE = /^version:\s*(\d+\.\d+\.\d+)\s*$/m;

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

export function createDesktopVersionProbe(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const downloadUrl = options.downloadUrl ?? CAPY_DOWNLOAD_URL;
  const ttlMs = options.ttlMs ?? DEFAULT_VERSION_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
  const manifestTimeoutMs = Number(options.manifestTimeoutMs) > 0 ? Number(options.manifestTimeoutMs) : Math.min(timeoutMs, 4000);
  const now = options.now ?? Date.now;
  const cacheFile = typeof options.stateDir === "string" && options.stateDir.trim()
    ? path.join(options.stateDir, "desktop-version.json")
    : "";
  let cached = null;
  if (cacheFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (typeof saved?.version === "string" && /^\d+\.\d+\.\d+$/u.test(saved.version)) {
        // atMs=0 表示本地落盘缓存仅供兜底与首屏 UA，不命中新鲜 TTL，后台照常探测最新版本。
        cached = { version: saved.version, atMs: 0 };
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
    if (cacheFile) {
      const dir = path.dirname(cacheFile);
      void fs.promises.mkdir(dir, { recursive: true })
        .then(() => fs.promises.writeFile(cacheFile, JSON.stringify({ version, at: now() }), "utf8"))
        .catch(() => {});
    }
  }

  async function fetchManifestVersion() {
    // manifest 与下载页使用各自的超时信号：此前共用一个 6s controller，
    // manifest 超时后 controller 已 abort，随后的下载页请求一发出就失败。
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), Math.max(1, manifestTimeoutMs));
    try {
      const response = await fetchImpl(CAPY_UPDATE_MANIFEST_URL, {
        signal: controller.signal,
        headers: { "user-agent": UA, accept: "text/yaml, text/plain;q=0.9, */*;q=0.1" }
      });
      if (!response?.ok)
        return null;
      return parseManifestVersion(await response.text());
    } catch {
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function probe() {
    const manifestVersion = await fetchManifestVersion();
    if (manifestVersion) {
      noteSuccess(manifestVersion);
      return manifestVersion;
    }
    const controller = new AbortController;
    const timeoutId = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    try {
      const response = await fetchImpl(downloadUrl, {
        signal: controller.signal,
        headers: { "user-agent": UA }
      });
      if (!response.ok) {
        noteFailure(`HTTP ${response.status}`);
        return fallbackVersion();
      }
      const html = await response.text();
      const version = parseDesktopVersion(html);
      if (!version) {
        noteFailure("下载页与 manifest 都没有版本号");
        return fallbackVersion();
      }
      noteSuccess(version);
      return version;
    } catch (error) {
      noteFailure(error instanceof Error ? error.message : String(error));
      return fallbackVersion();
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return {
    cachedVersion: () => cached?.version ?? FALLBACK_DESKTOP_VERSION,
    async currentVersion() {
      if (cached && now() - cached.atMs < ttlMs)
        return cached.version;
      if (now() < negativeUntil)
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
