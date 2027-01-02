import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CapyError } from "../../domain/errors.mjs";
import { readCapyInstall } from "./local-login.mjs";
import { UA } from "./client-version.mjs";
import { CAPY_SIGN_IN_URL } from "./endpoints.mjs";
const POLL_MS = 500;
const DEFAULT_TIMEOUT_MS = 5 * 60000;
const WIN_BROWSERS = [
  ["Google", "Chrome", "Application", "chrome.exe"],
  ["Microsoft", "Edge", "Application", "msedge.exe"],
  ["Chromium", "Application", "chrome.exe"],
  ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
  ["Vivaldi", "Application", "vivaldi.exe"]
];
const CHROMIUM_EXECUTABLES = new Set([
  "chrome.exe",
  "msedge.exe",
  "chromium.exe",
  "brave.exe",
  "vivaldi.exe",
  "opera.exe",
  "arc.exe",
  "thorium.exe",
  "centbrowser.exe",
  "ungoogled-chromium.exe",
  "google chrome",
  "google chrome canary",
  "google chrome beta",
  "microsoft edge",
  "microsoft edge beta",
  "microsoft edge dev",
  "microsoft edge canary",
  "chromium",
  "brave browser",
  "vivaldi",
  "opera",
  "arc",
  "google-chrome",
  "google-chrome-stable",
  "chromium-browser",
  "microsoft-edge",
  "microsoft-edge-stable",
  "brave-browser",
  "vivaldi-stable"
]);
const MAC_DEFAULT_BUNDLE_MAP = {
  "com.google.chrome": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "com.microsoft.edgemac": "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "org.chromium.chromium": "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "com.brave.browser": "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "com.vivaldi.vivaldi": "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
  "company.thebrowser.browser": "/Applications/Arc.app/Contents/MacOS/Arc",
  "com.operasoftware.opera": "/Applications/Opera.app/Contents/MacOS/Opera"
};
const LINUX_DEFAULT_DESKTOP_MAP = [
  ["microsoft-edge", ["microsoft-edge", "microsoft-edge-stable"]],
  ["google-chrome", ["google-chrome", "google-chrome-stable"]],
  ["chromium", ["chromium", "chromium-browser"]],
  ["brave", ["brave-browser"]],
  ["vivaldi", ["vivaldi", "vivaldi-stable"]],
  ["opera", ["opera"]]
];
function exists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
function defaultExecFile(file, args) {
  return execFileSync(file, args, {
    encoding: "utf8",
    timeout: 1500,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"]
  });
}
export function parseWinCommandExe(commandText, env = process.env) {
  const raw = String(commandText ?? "").trim();
  if (!raw)
    return "";
  let exe = "";
  const quoted = raw.match(/^"([^"]+)"/u);
  if (quoted) {
    exe = quoted[1].trim();
  } else {
    const exeMatch = raw.match(/^(.+?\.exe)(?=\s|$)/iu);
    exe = exeMatch ? exeMatch[1].trim() : raw.split(/\s+/u)[0].trim();
  }
  if (!exe)
    return "";
  return exe.replace(/%([A-Za-z0-9_()]+)%/gu, (match, key) => {
    const found = Object.entries(env ?? {}).find(([k]) => k.toLowerCase() === key.toLowerCase());
    return found && typeof found[1] === "string" ? found[1] : match;
  });
}
export function isChromiumBrowserExecutable(exePath) {
  const text = String(exePath ?? "").trim();
  if (!text)
    return false;
  const base = text.split(/[\\/]/u).pop()?.trim().toLowerCase() ?? "";
  return CHROMIUM_EXECUTABLES.has(base);
}
export function resolveDefaultChromiumBrowser(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const existsFn = deps.existsFn ?? exists;
  const execFile = deps.execFile ?? defaultExecFile;
  try {
    if (platform === "win32") {
      for (const scheme of ["https", "http"]) {
        let userChoice = "";
        try {
          userChoice = String(execFile("reg", [
            "query",
            `HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\${scheme}\\UserChoice`,
            "/v",
            "ProgId"
          ]) ?? "");
        } catch {
          continue;
        }
        const progId = userChoice.match(/ProgId\s+REG_SZ\s+(\S+)/iu)?.[1]?.trim() ?? "";
        if (!progId || !/^[A-Za-z0-9._-]{1,128}$/u.test(progId))
          continue;
        let cmdOut = "";
        try {
          cmdOut = String(execFile("reg", ["query", `HKCR\\${progId}\\shell\\open\\command`, "/ve"]) ?? "");
        } catch {
          continue;
        }
        const cmdLine = cmdOut.match(/REG_(?:EXPAND_)?SZ\s+(.+)/iu)?.[1]?.trim() ?? "";
        const exe = parseWinCommandExe(cmdLine, env);
        if (exe && isChromiumBrowserExecutable(exe) && existsFn(exe))
          return exe;
      }
      return "";
    }
    if (platform === "darwin") {
      const out = String(execFile("defaults", [
        "read",
        "com.apple.LaunchServices/com.apple.launchservices.secure",
        "LSHandlers"
      ]) ?? "");
      const blocks = out.split(/\},\s*\{/u);
      for (const block of blocks) {
        if (!/LSHandlerURLScheme\s*=\s*"?https"?\s*;/iu.test(block))
          continue;
        const bundleId = block.match(/LSHandlerRoleAll\s*=\s*"?([A-Za-z0-9._-]+)"?\s*;/iu)?.[1]?.toLowerCase() ?? "";
        const mapped = MAC_DEFAULT_BUNDLE_MAP[bundleId];
        if (mapped && existsFn(mapped))
          return mapped;
      }
      return "";
    }
    const desktop = String(execFile("xdg-settings", ["get", "default-web-browser"]) ?? "").trim().toLowerCase();
    if (!desktop)
      return "";
    const pathDirs = String(env.PATH ?? "").split(":").filter(Boolean);
    for (const [token, binaries] of LINUX_DEFAULT_DESKTOP_MAP) {
      if (!desktop.includes(token))
        continue;
      for (const name of binaries) {
        for (const dir of pathDirs) {
          const file = path.posix.join(dir, name);
          if (existsFn(file))
            return file;
        }
      }
    }
    return "";
  } catch {
    return "";
  }
}
export function findBrowser(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const existsFn = deps.existsFn ?? exists;
  const explicit = String(env.MAGPIE_CAPY_BROWSER ?? "").trim().replace(/^"|"$/gu, "");
  if (explicit && existsFn(explicit))
    return explicit;
  const defaultBrowser = resolveDefaultChromiumBrowser({ ...deps, platform, env, existsFn });
  if (defaultBrowser)
    return defaultBrowser;
  const candidates = [];
  if (platform === "win32") {
    const roots = [
      env.PROGRAMFILES,
      env["PROGRAMFILES(X86)"],
      env.LOCALAPPDATA
    ].filter((value) => Boolean(value));
    for (const root of roots) {
      for (const parts of WIN_BROWSERS)
        candidates.push(path.win32.join(root, ...parts));
    }
  } else if (platform === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi");
  } else {
    const pathDirs = String(env.PATH ?? "").split(":");
    for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge", "brave-browser", "vivaldi"]) {
      for (const dir of pathDirs) {
        const file = path.posix.join(dir, name);
        if (existsFn(file))
          candidates.push(file);
      }
    }
  }
  return candidates.find(existsFn) ?? "";
}

class CdpConnection {
  ws;
  nextId = 1;
  pending = new Map;
  constructor(ws) {
    this.ws = ws;
    ws.addEventListener("message", (event) => this.onMessage(event));
    ws.addEventListener("close", () => {
      for (const item of this.pending.values())
        item.reject(new Error("CDP 连接已关闭"));
      this.pending.clear();
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
  onMessage(event) {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (typeof message.id !== "number")
      return;
    const item = this.pending.get(message.id);
    if (!item)
      return;
    this.pending.delete(message.id);
    if (message.error)
      item.reject(new Error(message.error.message || "CDP error"));
    else
      item.resolve(message.result);
  }
}
async function cdpJson(port, route) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { headers: { "user-agent": UA } });
  if (!response.ok)
    return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}
async function waitPort(port, signal, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const info = await cdpJson(port, "/json/version").catch(() => null);
    if (info && typeof info === "object")
      return true;
    await sleep(150, signal);
  }
  return false;
}
export function isCapyPageUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text)
    return false;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:")
      return false;
    const host = url.hostname.toLowerCase();
    return host === "capy.ai" || host === "clerk.capy.ai" || host.endsWith(".capy.ai");
  } catch {
    return false;
  }
}
async function connectPage(port, signal, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const list = await cdpJson(port, "/json/list").catch(() => null);
    if (Array.isArray(list)) {
      const page = list.find((item) => {
        if (!item || typeof item !== "object")
          return false;
        const record = item;
        return record.type === "page" && typeof record.webSocketDebuggerUrl === "string" && isCapyPageUrl(record.url);
      });
      if (page && typeof page.webSocketDebuggerUrl === "string") {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await waitOpen(ws, signal);
        return new CdpConnection(ws);
      }
    }
    await sleep(200, signal);
  }
  throw new CapyError("upstream_unavailable", "连不上浏览器调试端口，请确认浏览器没有禁用调试");
}
function waitOpen(ws, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
    };
    const finish = (callback, value) => {
      if (settled)
        return;
      settled = true;
      cleanup();
      callback(value);
    };
    const onAbort = () => {
      try {
        ws.close();
      } catch {}
      finish(reject, abortError());
    };
    const onOpen = () => finish(resolve);
    const onError = () => finish(reject, new CapyError("upstream_unavailable", "浏览器 CDP WebSocket 连接失败"));
    if (signal.aborted)
      return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onError, { once: true });
  });
}
async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  const record = result;
  return record?.result?.value ?? null;
}
const CLERK_STATE = `(() => {
  try {
    const clerk = window.Clerk;
    if (!clerk || !clerk.session || !clerk.user) return null;
    const sessionId = typeof clerk.session.id === "string" ? clerk.session.id : "";
    const userId = typeof clerk.user.id === "string" ? clerk.user.id : "";
    if (!sessionId || !userId) return null;
    return JSON.stringify({ sessionId, userId });
  } catch { return null; }
})()`;
const SELECTED_ORG = `(() => {
  try {
    return localStorage.getItem("capy-web:selected-org")
      || localStorage.getItem("capy-web:last-selected-org")
      || "";
  } catch { return ""; }
})()`;
export function isCapyCookieDomain(raw) {
  const domain = String(raw ?? "").trim().toLowerCase().replace(/^\./u, "");
  if (!domain)
    return false;
  return domain === "capy.ai" || domain === "clerk.capy.ai" || domain.endsWith(".capy.ai");
}
async function readCookie(cdp) {
  for (const method of ["Network.getAllCookies", "Storage.getCookies"]) {
    let result;
    try {
      result = await cdp.send(method);
    } catch {
      continue;
    }
    const record = result;
    const cookies = Array.isArray(record?.cookies) ? record.cookies : [];
    for (const cookie of cookies) {
      if (!cookie || typeof cookie !== "object")
        continue;
      const value = cookie;
      if (value.name !== "__client" || typeof value.value !== "string")
        continue;
      if (!isCapyCookieDomain(value.domain))
        continue;
      return value.value;
    }
  }
  return "";
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => port ? resolve(port) : reject(new Error("no free port")));
    });
  });
}
function launchArgs(port, profile, proxyUrl = "") {
  return [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    // 登录页必须和后续 API/WS 走同一个出口，否则账号会看到登录与使用 IP 跳变。
    ...proxyUrl ? [`--proxy-server=${proxyUrl}`] : [],
    CAPY_SIGN_IN_URL
  ];
}
function browserExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}
async function waitDevToolsFile(profile, signal, timeoutMs) {
  const file = path.join(profile, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    if (fs.existsSync(file)) {
      try {
        const port = Number(fs.readFileSync(file, "utf8").split(/\r?\n/u)[0]?.trim() ?? 0);
        if (Number.isInteger(port) && port > 0)
          return port;
      } catch {}
    }
    await sleep(150, signal);
  }
  return 0;
}
async function chromiumLogin(options = {}) {
  const exe = options.browser || findBrowser();
  if (!exe) {
    throw new CapyError("invalid_request", "没有找到 Chromium 浏览器（Chrome / Edge / Chromium / Brave）。请安装，或设置 MAGPIE_CAPY_BROWSER");
  }
  const signal = options.signal ?? new AbortController().signal;
  const timeoutMs = Math.max(1e4, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "capybridge-login-"));
  let child = null;
  try {
    let port = 0;
    for (let attempt = 0;attempt < 3 && !port; attempt += 1) {
      const tryPort = attempt === 0 ? 0 : await freePort();
      child = spawn(exe, launchArgs(tryPort, profile, options.proxyUrl), { stdio: "ignore", windowsHide: false });
      if (tryPort === 0) {
        port = await waitDevToolsFile(profile, signal, 15000);
        if (!port) {
          try {
            child.kill("SIGTERM");
          } catch {}
          child = null;
        }
      } else if (await waitPort(tryPort, signal, 15000)) {
        port = tryPort;
      } else {
        try {
          child.kill("SIGTERM");
        } catch {}
        child = null;
      }
    }
    if (!port)
      throw new CapyError("upstream_unavailable", "浏览器没有打开调试端口");
    const deadline = Date.now() + timeoutMs;
    let sawClerk = false;
    let sawCookieProblem = false;
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      if (child && browserExited(child)) {
        throw new CapyError("sign_in_required", "Capy 登录浏览器已关闭，请重新发起登录");
      }
      let cdp = null;
      try {
        cdp = await connectPage(port, signal, 5000);
        const stateRaw = await evaluate(cdp, CLERK_STATE);
        if (stateRaw) {
          sawClerk = true;
          let state = null;
          try {
            state = JSON.parse(stateRaw);
          } catch {}
          const clientJwt = await readCookie(cdp);
          if (!clientJwt) {
            sawCookieProblem = true;
          } else if (state?.sessionId && state.userId) {
            const orgId = await evaluate(cdp, SELECTED_ORG).catch(() => "");
            const credential = {
              clientJwt,
              sessionId: state.sessionId,
              userId: state.userId,
              ...orgId ? { orgId: String(orgId) } : {},
              source: "browser"
            };
            return credential;
          }
        }
      } catch (error) {
        if (signal.aborted)
          throw abortError();
        if (error instanceof CapyError && error.kind === "sign_in_required")
          throw error;
      } finally {
        cdp?.close();
      }
      await sleep(POLL_MS, signal);
    }
    if (sawClerk || sawCookieProblem) {
      throw new CapyError("sign_in_required", "已在 Capy 登录，但读不到 __client Cookie。请让浏览器停留在 capy.ai 页面后重试");
    }
    throw new CapyError("upstream_timeout", "等待 Capy 浏览器登录超时，请重试");
  } finally {
    try {
      child?.kill("SIGTERM");
    } catch {}
    // 浏览器退出释放文件句柄需要数百毫秒；异步延迟清理既避免阻塞登录返回，也能减少 Windows EBUSY 残留。
    const cleanupTimer = setTimeout(() => {
      void fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 }).catch((error) => {
        options.logger?.warn("browser profile cleanup failed", {
          message: error instanceof Error ? error.message : String(error)
        });
      });
    }, 300);
    cleanupTimer.unref?.();
  }
}

export class CapyLoginSources {
  logger;
  proxyUrl;
  constructor(logger, options = {}) {
    this.logger = logger;
    this.proxyUrl = String(options.proxyUrl ?? "");
  }
  async local() {
    return readCapyInstall();
  }
  async browser(signal) {
    return chromiumLogin({
      ...signal ? { signal } : {},
      ...this.logger ? { logger: this.logger } : {},
      ...this.proxyUrl ? { proxyUrl: this.proxyUrl } : {}
    });
  }
}
function abortError() {
  return new DOMException("Aborted", "AbortError");
}
function throwIfAborted(signal) {
  if (signal.aborted)
    throw abortError();
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted)
      return reject(abortError());
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
