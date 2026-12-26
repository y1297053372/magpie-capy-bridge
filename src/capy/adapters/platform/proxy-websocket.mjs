// Bun 1.4 的全局 WebSocket / undici.WebSocket 会忽略 proxy/dispatcher 选项并直连，
// 但 Bun 内置的 `import("ws")` 构造器支持 `{ proxy: "http://..." }`（WSS 走 HTTP CONNECT）。
// 这里只在配置了 HTTP 代理时返回一个注入 proxy 的构造器；不传时保留宿主默认 WebSocket。

let wsModulePromise = null;

export async function createProxiedWebSocketClass(proxyUrl, options = {}) {
  const proxy = typeof proxyUrl === "string" ? proxyUrl.trim() : "";
  if (!proxy)
    return undefined;
  const load = options.loadWs ?? (() => import("ws"));
  wsModulePromise ??= Promise.resolve(load()).catch((error) => {
    wsModulePromise = null;
    throw error;
  });
  const mod = await wsModulePromise;
  const WsImpl = mod?.default ?? mod?.WebSocket ?? mod;
  if (typeof WsImpl !== "function")
    throw new Error("WebSocket implementation unavailable");
  return class ProxiedCapyWebSocket {
    constructor(url, init = {}) {
      return new WsImpl(url, { ...init, proxy: proxy });
    }
  };
}
