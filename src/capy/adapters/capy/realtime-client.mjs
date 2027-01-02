import { CapyError } from "../../domain/errors.mjs";
import { CAPY_APP_ORIGIN, CAPY_REALTIME } from "./endpoints.mjs";
import { UA } from "./client-version.mjs";
import {
  finalMessageText,
  generationUsage,
  jwtExpMs,
  mapProviderError,
  messageCallId,
  messageUserInput,
  messageUserResult,
  parseRealtimeFrame,
  realtimeCompaction,
  usageFromRecord,
} from "./realtime-events.mjs";

const JAM_ONLY_TABLES = ["ledger", "machine", "machine_backing", "mobile_session"];
const CONNECT_TIMEOUT_MS = 12000;
const PING_INTERVAL_MS = 15000;
const PONG_TIMEOUT_MS = 10000;
const SETTLE_MS = 1500;
const AUTH_RENEW_FALLBACK_MS = 45000;
const UNAVAILABLE_BACKOFF_MS = 8000;
const MAX_UNAVAILABLE_BACKOFF_MS = 5 * 60_000;

// 每条订阅单独持有参数和候选。只有交给 emit 的文字才参与空答复、压缩与回合快照。
function messageDelivery(emit, logger) {
  const inputs = new Map();
  const pending = new Map();
  const resolved = new Set();
  let emittedText = "";
  let segmentStart = 0;
  let finalMessageSeen = false;

  function observe(action, reason, candidate, resultType) {
    try {
      logger?.event?.("message_user_delivery", {
        action, reason, fileCount: candidate.fileCount, textLength: candidate.text.length,
        ...resultType ? { resultType } : {},
      });
    } catch {} // 观测失败不影响交付。
  }
  function discard(reason) {
    for (const [id, candidate] of pending) {
      if (id) resolved.add(id);
      observe("discard", reason, candidate);
    }
    pending.clear();
    inputs.clear();
  }
  function emitDelta(text) {
    if (!text || finalMessageSeen) return;
    emittedText += text;
    emit(text);
  }
  function commit(candidate, reason, resultType) {
    // 同一段普通正文已流出时只补后缀。工具之前的进度不属于新答复的前缀。
    let segment = candidate.text.startsWith(emittedText) ? emittedText : emittedText.slice(segmentStart);
    // 确认成功后，调用前独立的进度不应挡住正文。调用后流出的答复仍只补后缀。
    if (reason === "confirmed" && !candidate.text.startsWith(segment))
      segment = emittedText.slice(Math.max(segmentStart, candidate.start));
    if (finalMessageSeen || (segment.trim() && !candidate.text.startsWith(segment))) {
      observe("discard", "alternative_text", candidate, resultType);
      return;
    }
    emitDelta(candidate.text.startsWith(segment) ? candidate.text.slice(segment.length) : candidate.text);
    finalMessageSeen = true;
    observe(reason === "unconfirmed_text" ? "fallback" : "commit", reason, candidate, resultType);
    discard("superseded");
  }
  function accept(id, input) {
    if (finalMessageSeen) return;
    const text = finalMessageText(input);
    const prior = pending.get(id);
    if (!text.trim() || (input.files !== undefined && !Array.isArray(input.files))) {
      // 完整调用撤销了流式候选，例如最终状态变为 working。
      if (input && prior) {
        pending.delete(id);
        observe("discard", "invalidated", prior);
      }
      return;
    }
    const candidate = { text, fileCount: input.files?.length ?? 0, start: prior?.start ?? emittedText.length };
    if (candidate.fileCount) {
      if (resolved.has(id)) return;
      if (!prior) observe("pending", "files", candidate);
      pending.set(id, candidate);
    } else if (!prior) {
      // 已见 files 的调用不能被省略 files 的回声降级为快速路径。
      commit(candidate, "text_only");
    }
  }
  return {
    get hasText() { return Boolean(emittedText.trim()); },
    get final() { return finalMessageSeen; },
    get awaiting() { return pending.size > 0; },
    emitDelta,
    discard,
    boundary(reason) {
      discard(reason);
      segmentStart = emittedText.length;
      finalMessageSeen = false;
    },
    input(event) {
      const id = messageCallId(event);
      if (event.name !== "message_user" && !(event.name === undefined && inputs.has(id))) return false;
      if (event.type === "tool-input-start") {
        inputs.set(id, "");
      } else if (event.type === "tool-input-delta") {
        if (typeof event.text !== "string" || finalMessageSeen) return true;
        const raw = (inputs.get(id) ?? "") + event.text;
        inputs.set(id, raw);
        // text 后仍可追加 files，必须等整个 JSON 对象闭合。
        if (event.text.trimEnd().endsWith("}")) accept(id, messageUserInput(raw));
      } else {
        inputs.delete(id);
        accept(id, messageUserInput(event.input));
      }
      return true;
    },
    result(event) {
      const result = messageUserResult(event);
      if (!result || resolved.has(result.id)) return;
      const { id, success } = result;
      const candidate = pending.get(id);
      if (!candidate && !inputs.has(id)) return;
      if (success === undefined || (!candidate && success)) return;
      resolved.add(id);
      pending.delete(id);
      inputs.delete(id);
      if (success) commit(candidate, "confirmed", event.type);
      else if (candidate) {
        // 失败调用前的进度不遮挡改答，调用后已流出的文字仍参与后缀核对。
        segmentStart = Math.max(segmentStart, candidate.start);
        observe("discard", "failed", candidate, event.type);
      }
    },
    finish(hasTool) {
      // 仅保留孤立候选的文字，不能据此确认附件送达。
      if (pending.size === 1 && !this.hasText && !hasTool) {
        const [candidate] = pending.values();
        pending.clear();
        commit(candidate, "unconfirmed_text");
      } else {
        discard(hasTool ? "alternative_tool" : this.hasText ? "alternative_text" : "ambiguous");
      }
    },
  };
}

export class RealtimeUnavailableError extends Error {
  constructor(message, options = {}) {
    super(message, { cause: options.cause });
    this.name = "RealtimeUnavailableError";
    this.code = options.code ?? "realtime_unavailable";
  }
}

export class RealtimeClient {
  WebSocketImpl;
  url;
  connectTimeoutMs;
  pingIntervalMs;
  pongTimeoutMs;
  settleMs;
  nativeToolSettleMs;
  unavailableUntil = 0;
  consecutiveFailures = 0;
  constructor(options = {}) {
    this.logger = options.logger;
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.url = options.url ?? CAPY_REALTIME;
    this.connectTimeoutMs = Math.max(100, options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    this.pingIntervalMs = Math.max(100, options.pingIntervalMs ?? PING_INTERVAL_MS);
    this.pongTimeoutMs = Math.max(100, options.pongTimeoutMs ?? PONG_TIMEOUT_MS);
    this.settleMs = Math.max(1, options.settleMs ?? SETTLE_MS);
    this.nativeToolSettleMs = Math.max(1, options.nativeToolSettleMs ?? 30000);
  }

  isAvailable() {
    return Date.now() >= this.unavailableUntil;
  }

  async* stream(options) {
    const { token, refreshToken, jamId, signal, onSubscribed } = options;
    const scopes = Array.isArray(options.scopes)
      ? [...new Set(options.scopes.filter((scope) => typeof scope === "string" && scope.trim()).map((scope) => scope.trim()))]
      : [];
    if (scopes.length === 0)
      scopes.push(`jam:${jamId}`);
    if (!this.isAvailable())
      throw new RealtimeUnavailableError("Capy 实时连接暂时不可用");
    const Impl = this.WebSocketImpl;
    if (typeof Impl !== "function") {
      this.noteUnavailable();
      throw new RealtimeUnavailableError("当前运行时没有 WebSocket");
    }
    let ws;
    try {
      ws = new Impl(this.url, {
        headers: {
          origin: CAPY_APP_ORIGIN,
          "user-agent": UA
        }
      });
    } catch (error) {
      this.noteUnavailable();
      throw new RealtimeUnavailableError("连接 Capy 实时通道失败", { cause: error });
    }
    ws.binaryType = "arraybuffer";
    const queue = [];
    let pendingResolve = null;
    let pendingReject = null;
    let closed = false;
    let opened = false;
    let subscribed = false;
    let nativeToolPending = false;
    let emptyRunPending = false;
    let settled = false;
    let generation = generationUsage();
    let lastToken = token;
    let connectTimer = null;
    let pingTimer = null;
    let pongTimer = null;
    let authTimer = null;
    let settleTimer = null;
    let abortListener = null;
    const listeners = new Map();
    const listen = (type, listener) => {
      listeners.set(type, listener);
      ws.addEventListener(type, listener);
    };

    const cleanup = () => {
      delivery.discard("closed");
      for (const [type, listener] of listeners)
        ws.removeEventListener?.(type, listener);
      listeners.clear();
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (pongTimer !== null) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
      if (authTimer !== null) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (abortListener && signal) {
        signal.removeEventListener("abort", abortListener);
        abortListener = null;
      }
    };
    const closeSocket = () => {
      try {
        ws.close(1000, "realtime done");
      } catch {}
    };
    const push = (value) => {
      if (closed)
        return;
      if (pendingResolve) {
        const resolve = pendingResolve;
        pendingResolve = null;
        pendingReject = null;
        resolve({ value, done: false });
        return;
      }
      queue.push({ value });
    };
    const fail = (error) => {
      if (closed)
        return;
      closed = true;
      cleanup();
      if (pendingReject) {
        const reject = pendingReject;
        pendingResolve = null;
        pendingReject = null;
        reject(error);
        return;
      }
      queue.push({ error });
    };
    const finish = (value) => {
      if (closed)
        return;
      if (value)
        push(value);
      // 空边界交付后，正常关停也要唤醒已挂起的 next，供原回合及时续订。
      if (pendingResolve) {
        pendingResolve({ done: true, value: undefined });
        pendingResolve = null;
        pendingReject = null;
      }
      closed = true;
      cleanup();
      closeSocket();
    };
    const next = () => {
      if (queue.length > 0) {
        const item = queue.shift();
        if (item.error)
          return Promise.reject(item.error);
        return Promise.resolve({ value: item.value, done: false });
      }
      if (closed)
        return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => {
        pendingResolve = resolve;
        pendingReject = reject;
      });
    };
    const send = (frame) => {
      if (ws.readyState !== 1)
        return false;
      try {
        ws.send(JSON.stringify(frame));
        return true;
      } catch {
        return false;
      }
    };
    const clearSettle = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };
    const finishRun = () => {
      if (delivery.awaiting) delivery.finish(nativeToolPending || options.hasPendingTool?.());
      // 查事件期间继续收帧。settle 计时器和 run-end 可能先后报告同一次空结束。
      if (options.holdEmptyRunEnd && !delivery.hasText) {
        settled = false;
        nativeToolPending = false;
        delivery.boundary("empty_run");
        if (emptyRunPending) return;
        emptyRunPending = true;
        push({ type: "empty_run_end" });
        return;
      }
      finish({ type: "done" });
    };
    const scheduleSettle = (delay = this.settleMs) => {
      if (settleTimer !== null || closed)
        return;
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (closed)
          return;
        finishRun();
      }, delay);
      settleTimer.unref?.();
    };
    const scheduleAuth = (currentToken) => {
      if (authTimer !== null) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (closed)
        return;
      const exp = jwtExpMs(currentToken);
      const delay = exp > 0
        ? Math.max(10000, exp - Date.now() - 5000)
        : AUTH_RENEW_FALLBACK_MS;
      authTimer = setTimeout(async () => {
        authTimer = null;
        if (closed)
          return;
        try {
          const nextToken = await refreshToken?.();
          if (closed)
            return;
          if (nextToken && nextToken !== lastToken) {
            lastToken = nextToken;
            send({ type: "auth", token: nextToken });
          }
          scheduleAuth(lastToken);
        } catch {
          scheduleAuth(lastToken);
        }
      }, delay);
      authTimer.unref?.();
    };
    const startHeartbeat = () => {
      if (closed || pingTimer !== null)
        return;
      pingTimer = setInterval(() => {
        if (closed || pongTimer !== null)
          return;
        send({ type: "ping", sentAt: Date.now() });
        pongTimer = setTimeout(() => {
          pongTimer = null;
          if (closed)
            return;
          this.noteUnavailable();
          fail(new RealtimeUnavailableError("Capy 实时连接心跳超时"));
          closeSocket();
        }, this.pongTimeoutMs);
        pongTimer.unref?.();
      }, this.pingIntervalMs);
      pingTimer.unref?.();
    };
    const markHealthy = () => {
      this.unavailableUntil = 0;
      this.consecutiveFailures = 0;
    };
    const delivery = messageDelivery(text => {
      markHealthy();
      push({ type: "delta", text });
    }, options.logger ?? this.logger);
    const emitReasoning = (text) => {
      if (!text || delivery.final)
        return;
      markHealthy();
      push({ type: "reasoning", text });
    };
    const handleDelta = (delta) => {
      if (!delta || typeof delta !== "object" || Array.isArray(delta))
        return;
      const type = typeof delta.type === "string" ? delta.type : "";
      if (type === "llm-event" || type === "tool-result" || type === "tool-error") {
        const event = type === "llm-event" ? delta.event : delta;
        if (!event || typeof event !== "object" || Array.isArray(event))
          return;
        // 迟到、重复或无关的结果不能取消已排定的结算。
        if (event.type === "tool-result" || event.type === "tool-error") {
          const awaiting = delivery.awaiting;
          delivery.result(event);
          if (awaiting && settleTimer !== null && delivery.final && !nativeToolPending) {
            clearSettle();
            settled = true;
            scheduleSettle();
          }
          return;
        }
        settled = false;
        clearSettle();
        if (event.type === "start") {
          delivery.discard("generation");
          generation = generationUsage();
          return;
        }
        if (event.type === "step-finish" || event.type === "finish") {
          const counts = usageFromRecord(event.usage);
          const step = event.type === "step-finish";
          const usage = step ? generation.step(counts) : generation.supplement(counts);
          if (!step) generation = generationUsage();
          if (usage) push({ type: "usage", usage });
          return;
        }
        if (event.type === "text-delta" && typeof event.text === "string" && event.text) {
          delivery.emitDelta(event.text);
          return;
        }
        if (event.type === "reasoning-delta" && typeof event.text === "string" && event.text) {
          emitReasoning(event.text);
          return;
        }
        if (event.type === "tool-input-start" || event.type === "tool-input-delta" || event.type === "tool-call") {
          if (delivery.input(event) || event.type === "tool-input-delta") return;
          const name = typeof event.name === "string" ? event.name : "";
          if (name) {
            nativeToolPending = true;
            if (event.type === "tool-call") {
              delivery.boundary("alternative_tool");
              push({ type: "native_tool", name, input: event.input });
            }
          }
          return;
        }
        if (event.type === "provider-error") {
          push({ type: "error", error: mapProviderError(event) });
          finish();
          return;
        }
        return;
      }
      if (type === "run-end") {
        // status 可省略，只有明确终态才能取消 turn-end 已排定的结算。
        const status = delta.status;
        if (["failed", "error", "aborted", "cancelled", "canceled"].includes(status)) {
          clearSettle();
          push({ type: "failed" });
          finish();
        } else if (status === "done" || status === "idle" || status === "completed") {
          clearSettle();
          finishRun();
        }
        return;
      }
      if (type === "turn-end") {
        clearSettle();
        if (["aborted", "cancelled", "canceled", "failed", "error"].includes(delta.outcome)) {
          push({ type: "error", error: new CapyError("upstream_unavailable", "Capy 线程被中止") });
          finish();
          return;
        }
        if (delta.outcome === "settled") {
          if (nativeToolPending || delivery.awaiting) {
            scheduleSettle(this.nativeToolSettleMs);
          } else {
            settled = true;
            scheduleSettle();
          }
        }
        return;
      }
      if (type === "turn-start" || type === "run-start") {
        delivery.boundary(type);
        generation = generationUsage();
        settled = false;
        nativeToolPending = false;
        clearSettle();
      }
    };
    const handleMessage = (data) => {
      const frame = parseRealtimeFrame(data);
      if (!frame)
        return;
      const type = typeof frame.type === "string" ? frame.type : "";
      if (type === "pong") {
        if (pongTimer !== null) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
        markHealthy();
        return;
      }
      if (type === "subscribed") {
        if (subscribed) {
          delivery.boundary("resubscribed");
          nativeToolPending = false;
          settled = false;
          clearSettle();
          generation = generationUsage();
        }
        subscribed = true;
        markHealthy();
        try {
          onSubscribed?.();
        } catch {}
        return;
      }
      if (type === "error") {
        push({ type: "error", error: mapProviderError(frame) });
        finish();
        return;
      }
      if (frame.jamId != null && frame.jamId !== jamId) return;
      if (type === "delta" && frame.jamId !== jamId) return;
      const compact = realtimeCompaction(frame, jamId);
      if (compact !== undefined) {
        if (compact) push(compact);
        return;
      }
      if (type === "delta") handleDelta(frame.delta);
    };

    listen("open", () => {
      if (closed)
        return;
      opened = true;
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      send({ type: "auth", token });
      send({
        type: "subscribe",
        scopes,
        jamOnlyTables: JAM_ONLY_TABLES
      });
      options.onOpen?.();
      startHeartbeat();
      scheduleAuth(token);
    });
    listen("message", (event) => {
      if (closed)
        return;
      handleMessage(event.data);
    });
    listen("close", (event) => {
      if (closed)
        return;
      cleanup();
      const code = Number(event?.code ?? 0);
      const reason = String(event?.reason ?? "");
      if (emptyRunPending && !delivery.hasText && code === 1000) {
        // 服务端正常关停单次订阅，交由回合决定是否需要续订，不计入连接失败退避。
        finish();
        return;
      }
      if (settled) {
        finish({ type: "done" });
        return;
      }
      const authFailure = [4001, 4003, 4401, 4403].includes(code) || /auth|token|unauthor|forbidden/iu.test(reason);
      this.noteUnavailable();
      fail(new RealtimeUnavailableError(
        authFailure ? "Capy 实时连接认证失败" : `Capy 实时连接已关闭（${code}${reason ? `：${reason}` : ""}）`,
        { code: authFailure ? "realtime_auth_failed" : "realtime_closed" }
      ));
    });
    listen("error", () => {
      if (closed)
        return;
      this.noteUnavailable();
      fail(new RealtimeUnavailableError("Capy 实时连接失败"));
      closeSocket();
    });
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (closed || opened)
        return;
      this.noteUnavailable();
      fail(new RealtimeUnavailableError("连接 Capy 实时通道超时", { code: "realtime_connect_timeout" }));
      closeSocket();
    }, this.connectTimeoutMs);
    connectTimer.unref?.();
    if (signal) {
      abortListener = () => {
        if (closed)
          return;
        fail(new DOMException("Aborted", "AbortError"));
        closeSocket();
      };
      if (signal.aborted)
        abortListener();
      else
        signal.addEventListener("abort", abortListener, { once: true });
    }
    try {
      for (;; ) {
        const step = await next();
        if (step.done)
          return;
        yield step.value;
        if (step.value.type === "done" || step.value.type === "error" || step.value.type === "failed")
          return;
      }
    } finally {
      if (!closed) {
        closed = true;
        cleanup();
        closeSocket();
      }
    }
  }

  noteUnavailable() {
    // 连续失败时指数退避（8s → 16s → 32s … 封顶 5 分钟），成功收到 pong/subscribed/数据即清零。
    this.consecutiveFailures = Math.min(this.consecutiveFailures + 1, 16);
    const delay = Math.min(UNAVAILABLE_BACKOFF_MS * 2 ** (this.consecutiveFailures - 1), MAX_UNAVAILABLE_BACKOFF_MS);
    this.unavailableUntil = Date.now() + delay;
  }
}
