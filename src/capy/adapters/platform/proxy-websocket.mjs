// Bun 1.4 的全局 WebSocket / undici.WebSocket 会忽略 proxy/dispatcher 选项并直连，
// 但 Bun 内置的 `import("ws")` 构造器支持 `{ proxy: "http://..." }`（WSS 走 HTTP CONNECT）。
// 这里只在配置了 HTTP 代理时返回一个注入 proxy 的构造器；不传时保留宿主默认 WebSocket。

import { shouldBypassProxy } from "./proxy-fetch.mjs";

let wsModulePromise = null;

export async function createProxiedWebSocketClass(proxyUrl, options = {}) {
  const proxy = typeof proxyUrl === "string" ? proxyUrl.trim() : "";
  if (!proxy)
    return undefined;
  let mod;
  try {
    // 外部注入的构造器只属于本次适配，避免污染默认模块缓存。
    mod = options.loadWs ? await options.loadWs() : await (wsModulePromise ??= import("ws"));
  } catch {
    if (!options.loadWs)
      wsModulePromise = null;
    throw new Error("WebSocket implementation unavailable");
  }
  const WsImpl = mod?.default ?? mod?.WebSocket ?? mod;
  if (typeof WsImpl !== "function")
    throw new Error("WebSocket implementation unavailable");
  return class ProxiedCapyWebSocket {
    constructor(url, init = {}) {
      init.signal?.throwIfAborted();
      try {
        return new WsImpl(url, shouldBypassProxy(url) ? init : { ...init, proxy });
      } catch {
        init.signal?.throwIfAborted();
        throw new Error("WebSocket 初始化失败");
      }
    }
  };
}
