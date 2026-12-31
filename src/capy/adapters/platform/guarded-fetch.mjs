import { lookup as dnsLookup } from "node:dns/promises";
import { CapyError } from "../../domain/errors.mjs";
import { isBlockedHostname, isBlockedIp, isIpLiteral } from "../../domain/net.mjs";
import { onBodyFinished, withSignal } from "./http.mjs";
import { CHECK_DIRECT } from "./proxy-fetch.mjs";
import { isSecretKey } from "../../observability/redact.mjs";
const DEFAULT_PORTS = [80, 443];
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_REDIRECTS = 3;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
function defaultLookup(hostname) {
  return dnsLookup(hostname, { all: true, verbatim: true });
}
function toUrl(input) {
  if (input instanceof URL)
    return new URL(input.toString());
  if (typeof input === "string")
    return new URL(input);
  return new URL(input.url);
}
function combineSignals(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    cleanup();
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, timeoutMs);
  timer.unref?.();
  const onAbort = () => {
    cleanup();
    controller.abort(signal.reason);
  };
  function cleanup() {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted)
    onAbort();
  else
    signal?.addEventListener("abort", onAbort, { once: true });
  return { controller, cleanup };
}
async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {}
}
function dropCredentials(init) {
  if (!init.headers)
    return init;
  const headers = new Headers(init.headers);
  for (const key of [...headers.keys()]) {
    if (isSecretKey(key) || key === "referer")
      headers.delete(key);
  }
  return { ...init, headers };
}
export function createGuardedFetch(baseFetch, options = {}) {
  const allowPorts = options.allowPorts ?? DEFAULT_PORTS;
  const requireHttps = options.requireHttps === true;
  const redirects = Math.trunc(options.maxRedirects ?? DEFAULT_MAX_REDIRECTS);
  const maxRedirects = Number.isFinite(redirects) ? Math.max(0, redirects) : DEFAULT_MAX_REDIRECTS;
  const timeoutMs = Math.min(2147483647, Math.max(1, Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS) || 1));
  const lookup = options.lookup ?? defaultLookup;
  const blocked = (reason) => {
    options.onBlock?.(reason);
    return new CapyError("invalid_request", `目标地址被拒绝：${reason}`, { detail: reason });
  };
  const checkDns = async (host, signal) => {
    let addrs;
    try {
      addrs = await withSignal(signal, () => lookup(host));
    } catch {
      signal.throwIfAborted();
    }
    if (!Array.isArray(addrs) || !addrs.length)
      throw blocked("DNS 无结果：" + host);
    if (addrs.some((addr) => isBlockedIp(addr?.address)))
      throw blocked("DNS 解析到非公网地址");
  };
  const assertAllowed = (url) => {
    if (url.username || url.password)
      throw blocked("URL 不允许携带 userinfo");
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw blocked(`不支持的协议 ${url.protocol}`);
    if (requireHttps && url.protocol !== "https:")
      throw blocked("只允许 https");
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (!allowPorts.includes(port))
      throw blocked(`端口 ${port} 不在白名单`);
    const host = url.hostname.replace(/^\[/u, "").replace(/\]$/u, "");
    if (!host)
      throw blocked("URL 缺少主机名");
    if (isBlockedHostname(host))
      throw blocked(`主机 ${host} 指向本机/内网`);
    return host;
  };
  async function follow(input, init, request, signal) {
    signal.throwIfAborted();
    let current;
    try {
      current = toUrl(input);
    } catch {
      throw blocked("URL 无效");
    }
    let currentInit = request ? {
      method: request.method, headers: request.headers, body: request.body, duplex: request.duplex, ...init
    } : init;
    for (let remaining = maxRedirects; ; remaining--) {
      const host = assertAllowed(current);
      const nextInit = { ...currentInit, redirect: "manual", signal };
      if (!isIpLiteral(host)) {
        if (options.skipDnsCheck)
          nextInit[CHECK_DIRECT] = () => checkDns(host, signal);
        else
          await checkDns(host, signal);
      }
      const method = (currentInit.method ?? "GET").toUpperCase();
      const response = await withSignal(signal, () => baseFetch(current.toString(), nextInit), cancelBody,
        method === "PUT" && currentInit.body != null && maxRedirects === 0);
      if (!REDIRECT_STATUS.has(response.status) || remaining <= 0)
        return response;
      const location = response.headers.get("location");
      if (!location)
        return response;
      void cancelBody(response);
      let next;
      try {
        next = new URL(location, current);
      } catch {
        throw blocked("重定向地址无效");
      }
      if ((response.status === 303 && method !== "HEAD" && method !== "GET") ||
          ((response.status === 301 || response.status === 302) && method === "POST")) {
        const headers = new Headers(currentInit.headers);
        for (const key of ["content-type", "content-encoding", "content-language", "content-location", "content-length"])
          headers.delete(key);
        currentInit = { ...currentInit, method: "GET", headers, body: undefined };
      }
      if (next.origin !== current.origin) {
        if (currentInit.body != null)
          throw blocked("跨源重定向不允许转发请求体");
        currentInit = dropCredentials(currentInit);
      }
      current = next;
    }
  }
  return async function guarded(input, init = {}) {
    const request = input instanceof Request ? input : undefined;
    const { controller, cleanup } = combineSignals(init.signal ?? request?.signal, timeoutMs);
    try {
      const response = await follow(input, init, request, controller.signal);
      onBodyFinished(response.body, cleanup);
      return response;
    } catch (error) {
      cleanup();
      // 拒绝重定向后也终止已启动的传输，释放其取消监听器。
      controller.abort();
      throw error;
    }
  };
}
