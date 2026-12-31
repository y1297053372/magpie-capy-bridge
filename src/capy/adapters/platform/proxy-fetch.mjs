import { execFileSync } from "node:child_process";
import { CapyError } from "../../domain/errors.mjs";
const REG_PATH = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const PROXY_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy"
];
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);
const SYSTEM_PROXY_TTL_MS = 60000;
let cachedSystemProxy = { at: 0, value: "" };
function regQuery(name) {
  if (process.platform !== "win32")
    return "";
  const reg = `${process.env.SystemRoot || "C:\\Windows"}\\System32\\reg.exe`;
  try {
    const out = execFileSync(reg, ["query", REG_PATH, "/v", name], {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    const match = new RegExp(`${name}\\s+REG_\\w+\\s+(.+?)\\s*$`, "imu").exec(out);
    return match?.[1]?.trim() ?? "";
  } catch {
    return "";
  }
}
function normalizeProxyUrl(raw) {
  let text = String(raw ?? "").trim().replace(/^"|"$/gu, "");
  if (!text)
    return "";
  if (/^(?:off|false|none)$/iu.test(text))
    return "";
  if (/^(?:https?|socks|ftp)=/iu.test(text)) {
    const map = new Map;
    for (const part of text.split(";")) {
      const [key, ...rest] = part.split("=");
      const value = rest.join("=");
      if (key && value)
        map.set(key.trim().toLowerCase(), value.trim());
    }
    text = map.get("https") ?? map.get("http") ?? "";
  }
  if (!text)
    return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(text))
    text = `http://${text}`;
  try {
    const url = new URL(text);
    if (!url.hostname)
      return "";
    return url.toString().replace(/\/$/u, "");
  } catch {
    return "";
  }
}
export function describeProxy(raw) {
  const text = normalizeProxyUrl(raw);
  if (!text)
    return "configured";
  try {
    const url = new URL(text);
    const scheme = url.protocol.replace(/:$/u, "") || "http";
    const port = url.port || (scheme === "https" ? "443" : "80");
    return `${scheme}://${url.hostname}:${port}`;
  } catch {
    return "configured";
  }
}
function allowDirectFallback() {
  return String(process.env.MAGPIE_CAPY_PROXY_FALLBACK ?? "").trim().toLowerCase() === "direct";
}
function systemProxy() {
  if (process.platform !== "win32")
    return "";
  if (Date.now() - cachedSystemProxy.at < SYSTEM_PROXY_TTL_MS)
    return cachedSystemProxy.value;
  const enabled = regQuery("ProxyEnable").toLowerCase();
  const server = regQuery("ProxyServer");
  const value = /0x0*1\b|^1$/iu.test(enabled) || !enabled && server ? normalizeProxyUrl(server) : "";
  cachedSystemProxy = { at: Date.now(), value };
  return value;
}
function plainHost(host) {
  return host.toLowerCase().replace(/\.$/u, "").replace(/^\[|\]$/gu, "");
}
export function shouldBypassProxy(target) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  const host = plainHost(url.hostname);
  if (LOCAL_HOSTS.has(host))
    return true;
  const port = url.port || (["https:", "wss:"].includes(url.protocol) ? "443" : "80");
  for (const item of (process.env.NO_PROXY ?? process.env.no_proxy ?? "").split(",")) {
    const rule = item.trim();
    if (rule === "*")
      return true;
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/u.exec(rule);
    if (match && match[2] !== port)
      continue;
    const domain = plainHost((match?.[1] ?? rule).replace(/^\*?\./u, ""));
    if (domain && (host === domain || host.endsWith("." + domain)))
      return true;
  }
  return false;
}
function configuredProxy(value) {
  const url = normalizeProxyUrl(value);
  if (!url && !/^"?(?:off|false|none)"?$/iu.test(String(value).trim()))
    throw new CapyError("upstream_unavailable", "代理地址无效，请检查代理配置");
  return url;
}
export function resolveProxyUrl(options = {}) {
  if (options.proxy === false)
    return "";
  if (typeof options.proxy === "string") {
    const explicit = options.proxy.trim().toLowerCase();
    if (explicit === "off" || explicit === "false" || explicit === "none")
      return "";
    if (explicit)
      return configuredProxy(options.proxy);
  }
  const env = options.env ?? process.env;
  const envOff = String(env.MAGPIE_CAPY_PROXY ?? "").trim().toLowerCase();
  if (envOff === "off" || envOff === "false" || envOff === "none")
    return "";
  if (envOff)
    return configuredProxy(env.MAGPIE_CAPY_PROXY);
  for (const key of PROXY_KEYS) {
    const value = normalizeProxyUrl(env[key]);
    if (value)
      return value;
  }
  return systemProxy();
}
function proxyConnectionError(error) {
  return /ECONNREFUSED|ConnectionRefused|Unable to connect|proxy connect|proxy server/iu.test(String(error?.message ?? error));
}
// 仅在真正直连时执行附件的本地 DNS 校验，不把内部回调交给运行时。
export const CHECK_DIRECT = Symbol("checkDirect");
export function createProxyFetch(baseFetch, proxyUrl, options = {}) {
  const url = normalizeProxyUrl(proxyUrl);
  if (!url)
    return baseFetch;
  const label = describeProxy(url);
  let warned = false;
  let agentPromise;
  const warn = (message) => {
    if (warned)
      return;
    warned = true;
    options.onWarn?.(message);
  };
  return async function proxyFetch(input, options = {}) {
    const { [CHECK_DIRECT]: checkDirect, ...init } = options;
    const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const signal = init.signal ?? input?.signal;
    signal?.throwIfAborted();
    const direct = async () => {
      if (checkDirect)
        await checkDirect();
      signal?.throwIfAborted();
      return baseFetch(input, init);
    };
    if (shouldBypassProxy(target))
      return direct();
    let transport;
    if (typeof Bun !== "undefined") {
      transport = { proxy: url };
    } else {
      agentPromise ??= import("undici").then(({ ProxyAgent }) => new ProxyAgent(url)).catch(() => null);
      const dispatcher = await agentPromise;
      signal?.throwIfAborted();
      if (dispatcher)
        transport = { dispatcher };
    }
    if (transport) {
      try {
        return await baseFetch(input, { ...init, ...transport });
      } catch (error) {
        signal?.throwIfAborted();
        if (proxyConnectionError(error) && allowDirectFallback()) {
          warn("代理 " + label + " 连接失败，按 MAGPIE_CAPY_PROXY_FALLBACK=direct 本次直连");
          return direct();
        }
        // 运行时错误可能包含完整的代理 URL 和认证信息。
        if (url.includes("@") && error?.name !== "AbortError" && error?.name !== "TimeoutError")
          throw new CapyError("upstream_unavailable", "代理 " + label + " 请求失败");
        throw error;
      }
    }
    warn(`检测到代理 ${label}，但当前 Node 运行时不支持 fetch 代理（未安装 undici）。` + "请改用 magpie 自带 Bun 运行时，或设置 NODE_OPTIONS=--use-env-proxy 后重启。");
    if (allowDirectFallback())
      return direct();
    throw new CapyError("upstream_unavailable", `当前运行时不支持 fetch 代理（${label}）：请安装 undici，或设置 MAGPIE_CAPY_PROXY_FALLBACK=direct 允许直连兜底`);
  };
}
