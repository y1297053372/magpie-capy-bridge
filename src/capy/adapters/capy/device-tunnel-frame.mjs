// Device-tunnel binary framing and HTTP-like response helpers.
// This module deliberately has no Capy business or tool-bridge dependencies.

export const TUNNEL_DATA_CHUNK_MAX = 65536;
export const TUNNEL_STREAM_WINDOW = 262144;
export const TUNNEL_CONNECTION_WINDOW = 2097152;

function validStreamId(id) {
  return Number.isInteger(id) && id > 0 && id <= 0xffffffff;
}

export function creditFrame(streamId, bytes) {
  const limit = streamId === 0 ? TUNNEL_CONNECTION_WINDOW : TUNNEL_STREAM_WINDOW;
  if ((streamId !== 0 && !validStreamId(streamId)) || !Number.isInteger(bytes) || bytes < 1 || bytes > limit)
    return null;
  return { type: "credit", streamId, bytes };
}

export function resetFrame(streamId, reason = "") {
  return validStreamId(streamId) && typeof reason === "string" ? { type: "reset", streamId, reason } : null;
}

export function decodeTunnelControl(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > TUNNEL_DATA_CHUNK_MAX) return null;
  let frame;
  try {
    frame = JSON.parse(text);
  } catch {
    return null;
  }
  if (!frame || typeof frame.type !== "string") return null;
  if (frame.type === "credit") return creditFrame(frame.streamId, frame.bytes);
  if (frame.type === "reset") return resetFrame(frame.streamId, frame.reason);
  if ((frame.type === "open" || frame.type === "close") && !validStreamId(frame.streamId)) return null;
  return frame;
}

function bytesOf(value) {
  if (value instanceof Uint8Array)
    return value;
  if (value instanceof ArrayBuffer)
    return new Uint8Array(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

export function encodeDataFrame(streamId, body) {
  const bytes = bytesOf(body);
  if (!bytes)
    throw new TypeError("device tunnel frame body must be binary");
  const frame = Buffer.allocUnsafe(4 + bytes.byteLength);
  frame.writeUInt32BE(Number(streamId) >>> 0, 0);
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).copy(frame, 4);
  return frame;
}

export function decodeDataFrame(value) {
  const bytes = bytesOf(value);
  if (!bytes || bytes.byteLength <= 4 || bytes.byteLength > TUNNEL_DATA_CHUNK_MAX + 4)
    return null;
  const streamId = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  return streamId === 0 ? null : { streamId, body: bytes.subarray(4) };
}

export function headerValue(headers, name) {
  if (!headers || typeof headers !== "object" || Array.isArray(headers))
    return "";
  const wanted = String(name ?? "").toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted)
      return String(value ?? "");
  }
  return "";
}

export function tunnelCloseReason(code, reason, wasReady) {
  const text = String(reason ?? "");
  const closeCode = Number(code) || 0;
  // 服务端的专用关闭码优先于自由文本，不能因提示语包含 token 而重新配对。
  if (closeCode === 4001) return "update-required";
  if (closeCode === 4000) return "refused";
  if (closeCode === 4002) return "displaced";
  if (/account[ _-]?suspended/iu.test(text))
    return "suspended";
  if ([4401, 4403].includes(closeCode) || /auth|token|forbidden|access denied|credential/iu.test(text))
    return "rejected";
  if (closeCode === 4003) {
    if (wasReady && /^Response on unknown stream:\s*\d+$/iu.test(text.trim()))
      return "unknown_stream";
    return "unclassified_4003";
  }
  return "disconnected";
}

export function buildTunnelResponseHeaders(bodyOrLength) {
  const length = typeof bodyOrLength === "number"
    ? Math.max(0, Math.floor(bodyOrLength))
    : bytesOf(bodyOrLength)?.byteLength ?? 0;
  return {
    "content-type": "application/json",
    "content-length": String(length)
  };
}

export function dataFrameChunks(body) {
  const bytes = bytesOf(body);
  if (!bytes)
    throw new TypeError("device tunnel response body must be binary");
  const chunks = [];
  for (let offset = 0; offset < bytes.byteLength; offset += TUNNEL_DATA_CHUNK_MAX)
    chunks.push(bytes.subarray(offset, Math.min(offset + TUNNEL_DATA_CHUNK_MAX, bytes.byteLength)));
  return chunks;
}

// Send only the binary body frames. A zero-byte body intentionally emits no data frame.
export function writeTunnelBody(sendBinary, streamId, body, ws) {
  if (typeof sendBinary !== "function")
    return false;
  for (const chunk of dataFrameChunks(body)) {
    if (sendBinary(encodeDataFrame(streamId, chunk), ws) === false)
      return false;
  }
  return true;
}

// flow 由单个响应持有，connection 由同一连接的所有响应共享。
// 返回 null 表示尚待补窗；续写只从 offset 开始，不重复序列化、发响应头。
export function writeTunnelResponse({ send, sendBinary, streamId, status, payload, ws, flow }) {
  if (typeof send !== "function" || typeof sendBinary !== "function")
    return false;
  const body = flow?.body ?? Buffer.from(JSON.stringify(payload));
  if (!flow?.body) {
    if (flow) flow.body = body;
    if (send({ type: "response", streamId, status, headers: buildTunnelResponseHeaders(body) }, ws) === false)
      return false;
  }
  if (flow) {
    while (flow.offset < body.length) {
      const size = Math.min(TUNNEL_DATA_CHUNK_MAX, body.length - flow.offset, flow.credit, flow.connection.credit);
      if (!Number.isInteger(size) || size < 0) return false;
      if (size === 0) return null;
      const chunk = body.subarray(flow.offset, flow.offset + size);
      flow.credit -= size;
      flow.connection.credit -= size;
      flow.offset += size;
      if (sendBinary(encodeDataFrame(streamId, chunk), ws) === false) {
        flow.offset -= size;
        flow.credit = Math.min(TUNNEL_STREAM_WINDOW, flow.credit + size);
        flow.connection.credit = Math.min(TUNNEL_CONNECTION_WINDOW, flow.connection.credit + size);
        return false;
      }
    }
  } else if (!writeTunnelBody(sendBinary, streamId, body, ws)) {
    return false;
  }
  return send({ type: "close", streamId }, ws) !== false;
}
