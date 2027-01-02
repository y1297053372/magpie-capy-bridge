import fs from "node:fs";
import path from "node:path";
import { accountKey } from "../../domain/account.mjs";
import { CapyError, accountSuspendedError, isAccountSuspended } from "../../domain/errors.mjs";
import { normalizeWorkspace } from "../../domain/workspace.mjs";
import { activeDesktopVersion, UA } from "./client-version.mjs";
import { CONTRACT_VERSION, DEVICE_TUNNEL } from "./endpoints.mjs";
import { machineCapabilityOf, shouldWarnFull } from "./machine-capability.mjs";
import { JamRootRegistry } from "./machine-path.mjs";
import { defaultDeviceName, deviceArch, deviceOs, linkedWorkspaces, newInstallId, probeHardware, resolveWorktreeBase } from "./device-host-info.mjs";
import { fail } from "./device-machine-tools.mjs";
import { InvocationRegistry, invocationScopeOf } from "../../application/invocations.mjs";
import { dispatchInvocation as routeDispatchInvocation, routeInvocation } from "./invocation-router.mjs";
import {
  TUNNEL_CONNECTION_WINDOW,
  TUNNEL_STREAM_WINDOW,
  creditFrame,
  decodeDataFrame,
  decodeTunnelControl,
  headerValue,
  resetFrame,
  tunnelCloseReason,
  writeTunnelResponse
} from "./device-tunnel-frame.mjs";

export { defaultDeviceName, newInstallId, probeHardware, resolveWorktreeBase };
export { FileSecretStore, hardwareInfo, stateDir } from "./device-host-info.mjs";
export { machineResult, writeFileSafely } from "./device-machine-tools.mjs";

const READY_TIMEOUT_MS = 15000;
const CONNECT_POLL_MS = 400;
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_CONCURRENT_STREAMS = 16;
const RESET_HISTORY_LIMIT = 1024;
const STREAM_IDLE_TIMEOUT_MS = 60000;
const CREDIT_TIMEOUT_MS = 30000;
const TUNNEL_BACKOFF_MS = 60000;
const PING_INTERVAL_MS = 10000;
// 官方客户端发 ping 后 10s 内没收到任何帧就判定链路失效；这里留两拍余量，
// 防止代理静默断开时 TCP 半开、ready 一直是 true 却再也收不到云端调用。
const PING_TIMEOUT_MS = 25000;
const SUSPENDED_BACKOFF_MS = 60000;
const UNKNOWN_STREAM_RETRY_LIMIT = 3;
const STABLE_CONNECTION_MS = 60000;
let nextConnectionId = 0;

function checkTunnelBackoff(backoff) {
  if (!backoff) return;
  const retryAfterMs = backoff.until - Date.now();
  if (retryAfterMs > 0) throw tunnelBackoffError(backoff.reason, retryAfterMs);
}

function tunnelBackoffError(reason, retryAfterMs) {
  const upgrade = reason === "update-required";
  const error = new CapyError("upstream_unavailable", upgrade
    ? "Capy 设备隧道要求升级客户端，请检查桌面版本后重试"
    : "Capy 设备隧道拒绝连接，请稍后重试", { retryAfterMs });
  error.code = upgrade ? "device_update_required" : "device_refused";
  error.stopReconnect = true;
  return error;
}

export { TUNNEL_DATA_CHUNK_MAX, decodeDataFrame, headerValue, tunnelCloseReason } from "./device-tunnel-frame.mjs";

export class HeadlessDevice {
  credential;
  WebSocketImpl;
  worktreeBase;
  workspace;
  defaultRoot;
  workspaces;
  linkedRoots;
  capability;
  audit;
  hardware;
  nativeToolGuard;
  toolBridge;
  invocations;
  invocationScope;
  logger = null;
  lastSeenAt = 0;
  ws = null;
  connectionId = 0;
  ready = false;
  connectPromise = null;
  readyResolve = null;
  readyReject = null;
  streams = new Map;
  responses = new Map;
  resetStreams = new Set;
  roots = new JamRootRegistry;
  pingTimer = null;
  connectTimer = null;
  reconnectTimer = null;
  reconnectAttempt = 0;
  unknownStreamAttempts = 0;
  readyAt = 0;
  reconnectBaseMs = 2000;
  backoff = null;
  onBackoff;
  versionProbe;
  window = { credit: TUNNEL_CONNECTION_WINDOW, received: 0 };
  closed = false;
  constructor(options) {
    this.credential = options.credential;
    this.invocations = options.toolBridge?.invocations ?? options.invocations ?? new InvocationRegistry();
    const owner = [options.accountKey, this.credential?.orgId, this.credential?.deviceId];
    this.invocationScope = invocationScopeOf(...owner);
    this.outputOwnerKnown = owner.every(value => typeof value === "string" && value.trim());
    this.logger = options.logger ?? null;
    this.onBackoff = options.onBackoff;
    this.versionProbe = options.versionProbe;
    const Impl = options.WebSocketImpl ?? globalThis.WebSocket;
    if (typeof Impl !== "function") {
      throw new CapyError("upstream_unavailable", "当前运行时没有 WebSocket（需要 Bun / Node 22+）");
    }
    this.WebSocketImpl = Impl;
    this.worktreeBase = resolveWorktreeBase(options.worktreeBase);
    this.workspace = normalizeWorkspace(options.workspace);
    this.workspaces = Array.isArray(options.workspaces) ? options.workspaces : linkedWorkspaces(this.workspace);
    this.linkedRoots = this.workspaces
      .filter((entry) => entry && typeof entry.root === "string" && entry.root.trim())
      .map((entry) => path.resolve(entry.root));
    this.defaultRoot = this.workspace?.kind === "linked" ? path.resolve(this.workspace.root) : this.worktreeBase;
    this.capability = options.capability ?? "files";
    this.audit = options.audit;
    this.hardware = options.hardware && typeof options.hardware === "object" && !Array.isArray(options.hardware) ? options.hardware : null;
    this.nativeToolGuard = options.nativeToolGuard;
    this.toolBridge = options.toolBridge;
    if (Number(options.reconnectBaseMs) > 0)
      this.reconnectBaseMs = Number(options.reconnectBaseMs);
  }
  get info() {
    return {
      id: this.credential.deviceId,
      name: this.credential.name,
      connected: this.ready
    };
  }
  bindWorkspace(jamId, root) {
    if (!jamId || typeof root !== "string" || !root.trim())
      return;
    this.roots.set(jamId, path.resolve(root));
  }
  scheduleReconnect(unknownStream = false) {
    if (this.closed || this.ready || this.reconnectTimer || this.connectPromise)
      return false;
    // 反复握手成功后立刻因未知流掉线，不能靠每次 ready 重置退避和次数。
    if (unknownStream && this.unknownStreamAttempts >= UNKNOWN_STREAM_RETRY_LIMIT)
      return false;
    const attempt = unknownStream ? this.unknownStreamAttempts++ : this.reconnectAttempt;
    const delay = Math.min(30000, this.reconnectBaseMs * 2 ** Math.min(attempt, 4)) + Math.floor(Math.random() * Math.min(400, this.reconnectBaseMs));
    const attempts = ++this.reconnectAttempt;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed)
        return;
      void this.ensure(READY_TIMEOUT_MS).then(() => {
        this.logger?.event?.("device_tunnel_reconnected", { connectionId: this.connectionId, attempts });
      }).catch((error) => {
        if (!tokenRejected(error) && !isAccountSuspended(error) && error?.kind !== "device_pair_failed" && !error?.stopReconnect)
          this.scheduleReconnect(unknownStream);
      });
    }, delay);
    this.reconnectTimer.unref?.();
    return true;
  }
  clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
  async ensure(timeoutMs = READY_TIMEOUT_MS, signal) {
    if (this.closed || signal?.aborted)
      throw abortError();
    checkTunnelBackoff(this.backoff);
    this.backoff = null;
    if (this.ready && this.ws?.readyState === 1)
      return;
    if (this.connectPromise)
      return await this.connectPromise;
    this.clearReconnect();
    this.connectPromise = this.connect(timeoutMs, signal);
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }
  close() {
    this.closed = true;
    this.clearReconnect();
    const ws = this.ws;
    this.retireConnection(ws);
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    try {
      ws?.close(1000, "headless closed");
    } catch {}
    if (reject)
      reject(abortError());
  }
  retireConnection(ws) {
    if (ws !== this.ws)
      return;
    this.ready = false;
    this.ws = null;
    this.clearPing();
    for (const stream of this.streams.values())
      this.releaseStream(stream);
    for (const target of this.responses.values())
      this.dropResponse(target, "retire");
    this.resetStreams.clear();
    this.window = { credit: TUNNEL_CONNECTION_WINDOW, received: 0 };
  }
  clearPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
  // 心跳自检：超过 PING_TIMEOUT_MS 没收到云端的任何控制帧（ping/pong/session-config…），
  // 认为这条 WebSocket 已经僵死，主动关闭让 close 处理器走自动重连。
  checkLiveness() {
    if (this.closed || !this.ws)
      return true;
    const silentMs = Date.now() - this.lastSeenAt;
    if (silentMs <= PING_TIMEOUT_MS)
      return true;
    this.logger?.warn?.("capy device tunnel heartbeat timeout", { deviceId: this.credential.deviceId, silentMs });
    try {
      this.ws.close(4002, "heartbeat timeout");
    } catch {}
    return false;
  }
  startPing() {
    this.clearPing();
    this.lastSeenAt = Date.now();
    this.pingTimer = setInterval(() => {
      if (!this.checkLiveness())
        return;
      this.send({ type: "ping" });
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }
  backoffForClose(code, reason) {
    this.backoff = { reason, until: Date.now() + TUNNEL_BACKOFF_MS };
    this.onBackoff?.(this.backoff);
    this.logger?.warn?.("capy device tunnel closed", {
      connectionId: this.connectionId, code, reason, willReconnect: false, retryAfterMs: TUNNEL_BACKOFF_MS
    });
    if (reason === "update-required") {
      // 复用 App 的版本探测器及其在途请求，不阻塞关闭处理。
      void Promise.resolve().then(() => this.versionProbe?.currentVersion({ force: true })).catch(() => {});
    }
    return tunnelBackoffError(reason, TUNNEL_BACKOFF_MS);
  }
  async connect(timeoutMs, signal) {
    if (signal?.aborted)
      throw abortError();
    this.ready = false;
    const old = this.ws;
    if (old) {
      this.retireConnection(old);
      try {
        old.close(1000, "headless reconnect");
      } catch {}
    }
    const hardware = this.hardware ?? await probeHardware();
    if (this.closed || signal?.aborted)
      throw abortError();
    // 同一条隧道连接里，握手 UA 与 hello.clientVersion 必须来自同一版本快照。
    const ver = activeDesktopVersion();
    let ws;
    try {
      ws = new this.WebSocketImpl(DEVICE_TUNNEL, {
        headers: {
          authorization: `Bearer ${this.credential.token}`,
          "user-agent": UA,
          "x-capy-device-sso-refusal": "1"
        }
      });
    } catch (error) {
      const code = Number(error?.code);
      if (code === 4000 || code === 4001)
        throw this.backoffForClose(code, tunnelCloseReason(code));
      throw tunnelError(error, "连接 Capy 设备隧道失败");
    }
    this.ws = ws;
    this.connectionId = ++nextConnectionId;
    ws.binaryType = "arraybuffer";
    let handshakeClose = null;
    const ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    const timer = setTimeout(() => {
      if (this.ws !== ws)
        return;
      const failure = new Error(`连接 Capy 设备隧道超时（${Math.round(timeoutMs / 1000)}s）`);
      failure.code = "device_connect_timeout";
      this.readyReject?.(failure);
      // 本地握手超时发出的关闭码不能被当成服务端拒绝。
      this.retireConnection(ws);
      try {
        ws.close(4000, "ready timeout");
      } catch {}
    }, Math.max(3000, timeoutMs));
    timer.unref?.();
    this.connectTimer = timer;
    const onAbort = () => {
      if (this.ws !== ws)
        return;
      const failure = abortError();
      this.readyReject?.(failure);
      try {
        ws.close(1000, "aborted");
      } catch {}
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener("open", () => {
      if (this.ws !== ws)
        return;
      this.send({
        type: "hello",
        contractVersion: CONTRACT_VERSION,
        deviceId: this.credential.deviceId,
        hostname: this.credential.name || defaultDeviceName(),
        os: deviceOs(),
        workspaces: this.workspaces,
        worktreeBase: this.worktreeBase,
        clientVersion: `desktop ${ver}`,
        ...Object.keys(hardware).length > 0 ? { hardware } : {},
        desktop: true,
        ...this.credential.installId ? { installId: this.credential.installId } : {}
      });
    });
    ws.addEventListener("message", (event) => {
      if (this.ws !== ws)
        return;
      this.onMessage(event);
    });
    ws.addEventListener("close", (event) => {
      if (this.ws !== ws)
        return;
      const wasReady = this.ready;
      this.retireConnection(ws);
      clearTimeout(timer);
      const code = Number(event.code) || 0;
      const reason = tunnelCloseReason(code, String(event.reason || ""), wasReady);
      const retryable = reason === "disconnected" || reason === "displaced" || reason === "unknown_stream";
      if (reason === "update-required" || reason === "refused") {
        handshakeClose = this.backoffForClose(code, reason);
        this.readyReject?.(handshakeClose);
        return;
      }
      // 握手阶段断开：把错误交给 connect() 的等待方，由上层按原契约重试/重新配对。
      if (this.readyResolve) {
        const failure = new Error(`Capy 设备隧道已关闭（${code}：${reason}）`);
        failure.code = reason === "rejected" ? "device_token_rejected" : "device_connect_failed";
        failure.stopReconnect = !retryable;
        // session-config 已 resolve 但 await 尚未恢复时，reject 不能覆盖已完成的 Promise。
        handshakeClose = failure;
        this.readyReject?.(failure);
        return;
      }
      if (wasReady && !this.closed) {
        if (Date.now() - this.readyAt >= STABLE_CONNECTION_MS)
          this.unknownStreamAttempts = 0;
        const willReconnect = retryable && this.scheduleReconnect(reason === "unknown_stream");
        this.logger?.warn?.("capy device tunnel closed", {
          connectionId: this.connectionId,
          code,
          reason,
          willReconnect
        });
      }
    });
    ws.addEventListener("error", () => {
      if (this.ws !== ws)
        return;
      this.clearPing();
      const failure = new Error("Capy 设备隧道连接失败");
      failure.code = "device_connect_failed";
      this.readyReject?.(failure);
    });
    try {
      await ready;
    } catch (error) {
      // 同一拍先 error 再 close 时，以服务端明确的关闭码为准。
      if (this.backoff && handshakeClose) throw handshakeClose;
      throw error;
    } finally {
      clearTimeout(timer);
      if (this.connectTimer === timer)
        this.connectTimer = null;
      signal?.removeEventListener("abort", onAbort);
      this.readyResolve = null;
      this.readyReject = null;
    }
    if (this.ws !== ws || this.closed || ws.readyState !== 1)
      throw handshakeClose ?? abortError();
    this.reconnectAttempt = 0;
    this.readyAt = Date.now();
    this.ready = true;
  }
  send(frame, ws = this.ws) {
    return this.writeFrame(ws, JSON.stringify(frame));
  }
  sendBinary(bytes, ws = this.ws) {
    return this.writeFrame(ws, bytes);
  }
  writeFrame(ws, data) {
    if (!ws || ws !== this.ws || ws.readyState !== 1)
      return false;
    try {
      ws.send(data);
      return true;
    } catch {
      return false;
    }
  }
  onMessage(event) {
    this.lastSeenAt = Date.now();
    if (typeof event.data === "string") {
      this.onControl(event.data);
      return;
    }
    const raw = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : ArrayBuffer.isView(event.data) ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength) : null;
    if (!raw)
      return;
    const frame = decodeDataFrame(raw);
    if (!frame)
      return;
    const stream = this.streams.get(frame.streamId);
    if (!stream && !this.resetStreams.has(frame.streamId))
      return;
    this.window.received += frame.body.length;
    const batch = this.window.received >= TUNNEL_CONNECTION_WINDOW / 2;
    if (!stream) {
      // reset 后在途分片仍占用连接窗口，只累计连接额度，不再给已关闭的流补窗。
      if (batch) this.returnConnectionCredit(null);
      return;
    }
    stream.chunks.push(frame.body);
    stream.bytes += frame.body.length;
    stream.received += frame.body.length;
    stream.connectionBytes += frame.body.length;
    // 两级窗口独立记账。连接批量补窗后，其他流仍保留自己的补窗进度。
    const refill = stream.received >= TUNNEL_STREAM_WINDOW / 2 ? stream.received : 0;
    stream.received -= refill;
    if ((batch || refill) && !this.returnConnectionCredit(batch ? null : stream)) return;
    if (this.streams.get(frame.streamId) !== stream) return;
    if (refill && !this.sendCredit(frame.streamId, refill)) return;
    if (this.streams.get(frame.streamId) !== stream) return;
    if (stream.bytes > MAX_STREAM_BYTES) {
      this.dropStream(stream, "MachineServer.Refused", `请求体超过 ${Math.round(MAX_STREAM_BYTES / (1024 * 1024))} MB 上限`);
      return;
    }
    const length = Number(headerValue(stream.headers, "content-length") || 0);
    if (length > 0 && stream.bytes >= length)
      this.runStream(stream);
  }
  sendCredit(streamId, bytes) {
    const ws = this.ws;
    const frame = creditFrame(streamId, bytes);
    if (frame && this.send(frame, ws)) return true;
    // 本地已扣除待归还字节，发不出补窗帧时两端账本不再同步。
    try {
      ws?.close(4002, "credit write failed");
    } catch {}
    return false;
  }
  returnConnectionCredit(stream) {
    const bytes = stream ? stream.connectionBytes : this.window.received;
    if (!bytes) return true;
    this.window.received -= bytes;
    if (stream) stream.connectionBytes = 0;
    else for (const active of this.streams.values()) active.connectionBytes = 0;
    return this.sendCredit(0, bytes);
  }
  rememberReset(streamId) {
    this.resetStreams.add(streamId);
    if (this.resetStreams.size > RESET_HISTORY_LIMIT)
      this.resetStreams.delete(this.resetStreams.values().next().value);
  }
  resetStream(streamId, localReason) {
    const target = this.responses.get(streamId);
    if (!target) return;
    this.rememberReset(streamId);
    const stream = this.streams.get(streamId);
    if (stream) this.releaseStream(stream);
    this.dropResponse(target, localReason === "incomplete request" ? "incomplete" : "reset");
    if (localReason) this.send(resetFrame(streamId, localReason), target.ws);
    // 仅归还半包尚未确认的接收字节。已写出的响应仍须等对端发连接 credit。
    if (stream && target.ws === this.ws) this.returnConnectionCredit(stream);
  }
  onControl(text) {
    const frame = decodeTunnelControl(text);
    if (!frame) return;
    this.lastSeenAt = Date.now();
    const { type, streamId } = frame;
    if (type === "credit") {
      this.addCredit(streamId, frame.bytes);
      return;
    }
    if (type === "reset") {
      this.resetStream(streamId);
      return;
    }
    if (type === "ping") {
      this.send({ type: "pong" });
      return;
    }
    if (type === "session-config") {
      const frameOrgId = typeof frame.orgId === "string" ? frame.orgId.trim() : "";
      if (frameOrgId && frameOrgId !== this.credential.orgId) {
        const failure = new CapyError("device_pair_failed", `Capy 隧道下发的组织（${frameOrgId}）与配对组织（${this.credential.orgId}）不一致`);
        this.readyReject?.(failure);
        try {
          this.ws?.close(4003, "org mismatch");
        } catch {}
        return;
      }
      this.send({ type: "workspaces-changed", workspaces: this.workspaces });
      this.send({ type: "ready" });
      this.startPing();
      this.readyResolve?.();
      return;
    }
    if (type === "open") {
      if (this.responses.has(streamId) || this.resetStreams.has(streamId))
        return;
      const target = this.openResponse(streamId);
      if (this.streams.size >= MAX_CONCURRENT_STREAMS) {
        this.finishResponse(target, 200, fail("MachineServer.Refused", `并发流超过 ${MAX_CONCURRENT_STREAMS} 上限`));
        return;
      }
      const stream = {
        streamId,
        target,
        kind: String(frame.kind ?? "invoke"),
        method: String(frame.method ?? "POST"),
        path: String(frame.path ?? ""),
        headers: frame.headers && typeof frame.headers === "object" ? frame.headers : {},
        chunks: [],
        bytes: 0,
        received: 0,
        connectionBytes: 0,
        timer: null
      };
      stream.timer = setTimeout(() => {
        const current = this.streams.get(streamId);
        if (current === stream) {
          this.dropStream(stream, "MachineServer.Timeout", "60s 内没有收到完整请求体");
        }
      }, STREAM_IDLE_TIMEOUT_MS);
      stream.timer.unref?.();
      this.streams.set(streamId, stream);
      return;
    }
    if (type === "close") {
      const stream = this.streams.get(streamId);
      if (!stream) return;
      // 无效分片被丢弃后，不能把剩余的合法 JSON 前缀当作完整调用执行。
      if (Number(headerValue(stream.headers, "content-length")) > stream.bytes)
        this.resetStream(streamId, "incomplete request");
      else this.runStream(stream);
    }
  }
  // streams 只保存正在收包的流。响应目标在收包结束后仍有效，直到回包或连接退役。
  openResponse(streamId) {
    const target = { streamId, ws: this.ws, connectionId: this.connectionId, detach: null, state: "attached" };
    this.responses.set(streamId, target);
    return target;
  }
  traceResponse(target, phase) {
    if (target.deliveryId)
      this.toolBridge?.delivery?.(phase, { call: target.deliveryId, connection: target.connectionId });
  }
  dropResponse(target, reason = "reset") {
    target.detach?.();
    this.endResponse(target, "dropped");
    this.logger?.event?.("device_response_dropped", { connectionId: target.connectionId, streamId: target.streamId, reason });
  }
  endResponse(target, phase) {
    if (!this.responseIsOpen(target)) return;
    target.state = phase === "written" ? "written" : "detached";
    this.responses.delete(target.streamId);
    const flow = target.flow;
    if (flow) {
      clearTimeout(flow.timer);
      flow.body = null;
      flow.resolve?.(phase === "written");
    }
    this.traceResponse(target, phase);
    if (phase === "write_failed")
      this.logger?.warn?.("device_response_send_failed", { connectionId: target.connectionId, streamId: target.streamId });
  }
  addCredit(streamId, bytes) {
    if (!Number.isInteger(bytes) || bytes <= 0) return;
    if (streamId === 0) {
      if (this.window.credit + bytes > TUNNEL_CONNECTION_WINDOW) return;
      this.window.credit += bytes;
      for (const target of this.responses.values()) {
        if (!this.window.credit) break;
        if (target.flow?.credit) this.flushResponse(target);
      }
      return;
    }
    const target = this.responses.get(streamId);
    const flow = target?.flow;
    if (!flow || flow.credit + bytes > TUNNEL_STREAM_WINDOW) return;
    flow.credit += bytes;
    if (this.window.credit) this.flushResponse(target);
  }
  finishResponse(target, status, payload) {
    if (!this.responseIsOpen(target) || target.flow) return false;
    target.flow = { connection: this.window, credit: TUNNEL_STREAM_WINDOW, offset: 0 };
    return this.flushResponse(target, status, payload);
  }
  flushResponse(target, status, payload) {
    const { flow, streamId, ws } = target;
    if (flow.writing || !this.responseIsOpen(target)) return false;
    flow.writing = true;
    let written;
    try {
      written = writeTunnelResponse({
        send: frame => this.responseIsOpen(target) && this.send(frame, ws),
        sendBinary: bytes => this.responseIsOpen(target) && this.sendBinary(bytes, ws),
        streamId, status, payload, flow
      });
    } catch {
      written = false;
    } finally {
      flow.writing = false;
    }
    if (!this.responseIsOpen(target)) return false;
    if (written !== null) {
      this.endResponse(target, written ? "written" : "write_failed");
      return written;
    }
    // 只有实际阻塞才分配等待对象。每个目标只保留一次结算和一个无进展计时器。
    flow.pending ??= new Promise(resolve => { flow.resolve = resolve; });
    clearTimeout(flow.timer);
    flow.timer = setTimeout(() => {
      if (!this.responseIsOpen(target)) return;
      this.rememberReset(streamId);
      this.endResponse(target, "write_failed");
      this.send(resetFrame(streamId, "credit timeout"), ws);
    }, CREDIT_TIMEOUT_MS);
    flow.timer.unref?.();
    return flow.pending;
  }
  releaseStream(stream) {
    if (stream.timer) {
      clearTimeout(stream.timer);
      stream.timer = null;
    }
    if (this.streams.get(stream.streamId) === stream)
      this.streams.delete(stream.streamId);
  }
  dropStream(stream, code, message) {
    this.releaseStream(stream);
    this.finishResponse(stream.target, 200, { status: "failed", error: { code, message } });
  }
  runStream(stream) {
    this.releaseStream(stream);
    this.handleStream(stream).catch((error) => {
      this.finishResponse(stream.target, 200, {
        status: "failed",
        error: { code: "MachineServer.Internal", message: errorText(error) }
      });
    });
  }
  responseIsOpen(target) {
    return !!target && this.responses.get(target.streamId) === target;
  }
  async handleStream(stream) {
    const target = stream.target ?? this.openResponse(stream.streamId);
    const body = stream.chunks.length > 0 ? Buffer.concat(stream.chunks, stream.bytes) : Buffer.alloc(0);
    let payload = null;
    try {
      payload = body.length > 0 ? JSON.parse(body.toString("utf8")) : null;
    } catch {}
    const record = payload && typeof payload === "object" ? payload : {};
    await routeInvocation(this, {
      path: stream.path,
      method: stream.method,
      headers: stream.headers,
      record,
      streamId: stream.streamId,
      target,
      respond: (status, envelope) => this.finishResponse(target, status, envelope)
    });
  }
  async dispatchInvocation(jamId, invocation, claim, target) {
    return await routeDispatchInvocation(this, { ...invocation, jamId }, claim, target);
  }
  respond(streamId, status, payload, ws = this.ws) {
    if (!ws || ws !== this.ws || this.resetStreams.has(streamId)) return false;
    return this.finishResponse(this.responses.get(streamId) ?? this.openResponse(streamId), status, payload);
  }
}
function tunnelError(error, prefix) {
  const message = `${prefix}：${error instanceof Error ? error.message : String(error)}`;
  const failure = new Error(message, { cause: error });
  failure.code = /40[13]|unauthor|forbidden/iu.test(message) ? "device_token_rejected" : "device_connect_failed";
  return failure;
}
function tokenRejected(error) {
  return error?.code === "device_token_rejected";
}
function probeSignal(signal) {
  if (typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function")
    return signal;
  const timeout = AbortSignal.timeout(5000);
  return signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout;
}

// Runtime 自身是设备连接的最终所有者，直接消费者也必须共享同一条连接尝试。
export class HeadlessDeviceRuntime {
  tunnelBackoffs = new Map;
app;   store;   clock;   logger;   deviceName;   workspace;   capability;   WebSocketImpl;   hardware;   nativeToolGuard;   toolBridge;   invocations = new InvocationRegistry();   devices = new Map;   pendingDevices = new Set;   inflight = new Map;   suspendedUntil = new Map;   suspendedLogged = new Set;   closed = false;
constructor(options) {     this.app = options.app;     this.store = options.store;     this.clock = options.clock;     this.logger = options.logger;     this.WebSocketImpl = options.WebSocketImpl;     this.hardware = options.hardware && typeof options.hardware === "object" && !Array.isArray(options.hardware) ? options.hardware : null;     this.nativeToolGuard = options.nativeToolGuard;     this.toolBridge = options.toolBridge;     this.workspace = normalizeWorkspace(options.workspace);     this.deviceName = options.deviceName?.trim() || defaultDeviceName();     this.capability = machineCapabilityOf(options.env ?? process.env, (message) => {       this.logger?.warn(message);     });     if (shouldWarnFull(this.capability)) {       this.logger?.warn("MAGPIE_CAPY_MACHINE_TOOLS=full：设备会执行远端下发的任意 shell 命令");     }   }
now() {     return this.clock?.now?.() ?? Date.now();   }
isSuspended(key) {     const until = this.suspendedUntil.get(key);     if (!until)       return false;     if (this.now() < until)       return true;     this.suspendedUntil.delete(key);     return false;   }
noteSuspended(session) {     const key = accountKey(session);     this.suspendedUntil.set(key, this.now() + SUSPENDED_BACKOFF_MS);     const existing = this.devices.get(key);     if (existing) {       existing.close();       this.devices.delete(key);     }     if (!this.suspendedLogged.has(key)) {       this.suspendedLogged.add(key);       this.logger?.warn("capy account suspended; backing off", { retryAfterMs: SUSPENDED_BACKOFF_MS });     }   }
async probeAccount(session, jwt, signal) {     if (typeof this.app.accountStatus !== "function" || signal?.aborted)       return null;     try {       return await this.app.accountStatus(jwt, probeSignal(signal), session.clientId);     } catch (error) {       this.logger?.warn("capy account status probe failed", { message: errorText(error) });       return null;     }   }
async ensure(session, signal) {     const key = accountKey(session);     const hit = this.inflight.get(key);     if (hit)       return await hit;     const task = this.ensureOne(session, signal);     this.inflight.set(key, task);     try {       return await task;     } finally {       this.inflight.delete(key);     }   }
peek(session) {     const hit = this.devices.get(accountKey(session));     if (hit)       return hit.info;     return { id: "", name: this.deviceName, connected: false };   }
async storedId(session) {     const existing = this.devices.get(accountKey(session));     if (existing?.info.id)       return existing.info.id;     try {       const credential = await this.store.load(accountKey(session));       return credential?.deviceId ?? "";     } catch {       return "";     }   }
async owns(session, deviceId) {     if (!deviceId)       return false;     const existing = this.devices.get(accountKey(session));     if (existing?.info.id === deviceId)       return true;     return (await this.storedId(session)) === deviceId;   }
bindWorkspace(session, jamId, root) {     const device = this.devices.get(accountKey(session));     device?.bindWorkspace(jamId, root);   }
async linkedWorkspacesFor(session, jwt, signal) {     const entries = new Map();     const add = (rawRoot, repos) => {       if (typeof rawRoot !== "string" || !rawRoot.trim())         return;       const root = path.resolve(rawRoot);       const key = process.platform === "win32" ? root.toLowerCase() : root;       let entry = entries.get(key);       if (!entry) {         entry = { root, repos: [] };         entries.set(key, entry);       }       for (const repo of repos ?? []) {         if (typeof repo === "string" && repo && !entry.repos.includes(repo))           entry.repos.push(repo);       }     };     for (const entry of linkedWorkspaces(this.workspace))       add(entry.root, entry.repos);     if (typeof this.app.listDeviceWorkspaces === "function") {       try {         const devices = await this.app.listDeviceWorkspaces(jwt, session.orgId, signal, session.clientId);         for (const device of devices) {           for (const workspace of device.workspaces ?? []) {             if (fs.existsSync(workspace.root))               add(workspace.root, workspace.repos);           }         }       } catch (error) {         this.logger?.warn("capy device workspaces probe failed", { message: errorText(error) });       }     }     return [...entries.values()].map(({ root, repos }) => ({       root,       repos,       dirty: false,       insertions: 0,       deletions: 0,       missing: !fs.existsSync(root)     }));   }
  close() {
    this.closed = true;
    for (const device of this.pendingDevices)
      device.close();
    this.pendingDevices.clear();
    for (const device of this.devices.values())
      device.close();
    this.devices.clear();
    this.tunnelBackoffs.clear();
    this.suspendedUntil.clear();
    this.suspendedLogged.clear();
  }
  async ensureOne(session, signal) {
    const key = accountKey(session);
    if (this.closed)
      throw new CapyError("upstream_unavailable", "无头设备运行时已关闭");
    if (this.isSuspended(key))
      throw accountSuspendedError();
    checkTunnelBackoff(this.tunnelBackoffs.get(key));
    this.tunnelBackoffs.delete(key);
    const existing = this.devices.get(key);
    if (existing) {
      try {
        await existing.ensure();
        checkTunnelBackoff(existing.backoff);
        return this.infoOf(existing);
      } catch (error) {
        existing.close();
        this.devices.delete(key);
        checkTunnelBackoff(this.tunnelBackoffs.get(key));
        if (isAccountSuspended(error)) {
          this.noteSuspended(session);
          throw error;
        }
      }
    }
    const jwt = await this.app.sessionJwt(session.clerk, signal);
    let credential = await this.store.load(key);
    if (!credential || credential.orgId !== session.orgId) {
      const oldDeviceId = credential?.deviceId;
      try {
        credential = await this.pair(session, jwt, signal, credential?.installId);
      } catch (error) {
        if (isAccountSuspended(error))
          this.noteSuspended(session);
        throw error;
      }
      this.noteReplacedDevice(oldDeviceId, credential.deviceId);
    } else {
      let changed = false;
      if (!credential.installId) {
        credential = { ...credential, installId: newInstallId() };
        changed = true;
      }
      if (credential.name !== this.deviceName) {
        try {
          await this.app.renameDevice(jwt, session.orgId, credential.deviceId, this.deviceName, signal, session.clientId);
          credential = { ...credential, name: this.deviceName };
          changed = true;
        } catch (error) {
          this.logger?.warn("capy device rename failed", {
            deviceId: credential.deviceId,
            message: errorText(error)
          });
        }
      }
      if (changed)
        await this.store.save(key, credential);
    }
    const probeSuspended = async () => {
      const status = await this.probeAccount(session, jwt, signal);
      if (status?.suspended) {
        this.noteSuspended(session);
        throw accountSuspendedError();
      }
    };
    let device;
    try {
      const workspaces = await this.linkedWorkspacesFor(session, jwt, signal);
      device = await this.connect(credential, signal, probeSuspended, workspaces, key);
    } catch (error) {
      if (isAccountSuspended(error)) {
        this.noteSuspended(session);
        throw error;
      }
      if (!tokenRejected(error))
        throw error;
      const oldDeviceId = credential.deviceId;
      try {
        credential = await this.pair(session, jwt, signal, credential.installId);
      } catch (pairError) {
        if (isAccountSuspended(pairError))
          this.noteSuspended(session);
        throw pairError;
      }
      this.noteReplacedDevice(oldDeviceId, credential.deviceId);
      device = await this.connect(credential, signal, probeSuspended, undefined, key);
    }
    try {
      const connected = await this.waitConnected(jwt, session.orgId, credential.deviceId, signal, session.clientId, device);
      checkTunnelBackoff(device.backoff);
      if (!connected)
        throw new CapyError("upstream_unavailable", "无头设备已连上隧道，但服务端没有标记 connected");
      if (this.closed)
        throw new CapyError("upstream_unavailable", "无头设备运行时已关闭");
    } catch (error) {
      device.close();
      throw error;
    } finally {
      this.pendingDevices.delete(device);
    }
    this.suspendedUntil.delete(key);
    this.suspendedLogged.delete(key);
    this.devices.set(key, device);
    return { id: credential.deviceId, name: credential.name, connected: true };
  }
noteReplacedDevice(oldDeviceId, newDeviceId) {     if (!oldDeviceId || oldDeviceId === newDeviceId)       return;     this.logger?.warn("capy device replaced; delete the old device manually", { oldDeviceId, deviceId: newDeviceId });   }
infoOf(device) {     return device.info;   }
  async connect(credential, signal, probeSuspended, workspaces, accountKey) {
    let lastError = null;
    let probed = false;
    for (let attempt = 1;attempt <= 3; attempt += 1) {
      const device = new HeadlessDevice({
        credential, accountKey,
        versionProbe: this.app?.versionProbe,
        onBackoff: backoff => this.tunnelBackoffs.set(accountKey, backoff),
        invocations: this.invocations,
        capability: this.capability,
        ...this.workspace ? { workspace: this.workspace } : {},
        ...Array.isArray(workspaces) ? { workspaces } : {},
        ...this.WebSocketImpl ? { WebSocketImpl: this.WebSocketImpl } : {},
        ...this.hardware ? { hardware: this.hardware } : {},
        ...this.nativeToolGuard ? { nativeToolGuard: this.nativeToolGuard } : {},
        ...this.toolBridge ? { toolBridge: this.toolBridge } : {},
        ...this.logger ? { logger: this.logger } : {},
        ...this.logger ? { audit: (entry) => this.logger?.event("machine_audit", { ...entry }) } : {}
      });
      this.pendingDevices.add(device);
      try {
        await device.ensure(undefined, signal);
        return device;
      } catch (error) {
        this.pendingDevices.delete(device);
        lastError = error;
        this.logger?.warn("capy device connect failed", {
          attempt,
          code: String(error?.code ?? ""),
          message: errorText(error)
        });
        device.close();
        if (this.closed || device.backoff || isAccountSuspended(error) || signal?.aborted)
          break;
        if (!probed && typeof probeSuspended === "function") {
          probed = true;
          await probeSuspended();
        }
        if (error?.stopReconnect || tokenRejected(error) || attempt === 3)
          break;
        await this.clock.sleep(800 * attempt, signal);
      }
    }
    throw lastError instanceof Error ? lastError : new CapyError("upstream_unavailable", `无头设备连接失败：${String(lastError)}`);
  }
async pair(session, jwt, signal, existingInstallId = "") {     const start = await this.app.startDeviceCode(jwt, {       hostname: this.deviceName,       os: deviceOs(),       arch: deviceArch()     }, signal, session.clientId);     try {       await this.app.approveDeviceCode(jwt, session.orgId, start.userCode, this.deviceName, signal, session.clientId);     } catch (error) {       if (isAccountSuspended(error))         throw error;       const hint = start.verificationUrl ? `；可在浏览器打开 ${start.verificationUrl} 手动批准` : "";       throw new CapyError("device_pair_failed", `Capy 设备码自动批准失败：${errorText(error)}${hint}`);     }     for (let i = 0;i < 10; i += 1) {       let poll;       try {         poll = await this.app.pollDeviceCode(jwt, start.deviceCode, signal, session.clientId);       } catch (error) {         if (error?.status === 401 || isAccountSuspended(error))           throw error;         await this.clock.sleep(start.pollIntervalSeconds * 1000, signal);         continue;       }       if (poll.status === "approved") {         if (poll.enrolled.orgId && poll.enrolled.orgId !== session.orgId) {           throw new CapyError("device_pair_failed", `Capy 设备码配对到了另一个组织（${poll.enrolled.orgId}），与当前登录组织（${session.orgId}）不一致`);         }         const credential = {           orgId: poll.enrolled.orgId || session.orgId,           deviceId: poll.enrolled.deviceId,           name: this.deviceName,           token: poll.enrolled.token,           installId: existingInstallId || newInstallId()         };         await this.store.save(accountKey(session), credential);         return credential;       }       if (poll.status === "denied" || poll.status === "expired") {         throw new CapyError("device_pair_failed", `Capy 设备码配对${poll.status === "denied" ? "被拒绝" : "已过期"}`);       }       await this.clock.sleep(start.pollIntervalSeconds * 1000, signal);     }     throw new CapyError("upstream_timeout", "等待 Capy 设备码批准超时");   }
  async waitConnected(jwt, orgId, deviceId, signal, clientId = "", device) {
    const deadline = Date.now() + 20000;
    while (!device?.backoff && Date.now() < deadline) {
      const devices = await this.app.listDevices(jwt, orgId, signal, clientId).catch((error) => {
        if (error instanceof CapyError && (error.status === 429 || error.status === 401 || error.status === 403 || error.code === "rate_limited"))
          throw error;
        return [];
      });
      if (device?.backoff) return false;
      const hit = devices.find((item) => item.id === deviceId);
      if (hit?.connected)
        return true;
      await this.clock.sleep(CONNECT_POLL_MS, signal);
    }
    return false;
  }
}
function abortError() {
  const failure = new Error("连接 Capy 设备隧道已取消");
  failure.code = "device_connect_aborted";
  return failure;
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
