// Device-tunnel binary framing and HTTP-like response helpers.
// This module deliberately has no Capy business or tool-bridge dependencies.

export const TUNNEL_DATA_CHUNK_MAX = 65536;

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
  if (!bytes || bytes.byteLength < 4)
    return null;
  return {
    streamId: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0),
    body: bytes.subarray(4)
  };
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
  if (/account[ _-]?suspended/iu.test(text))
    return "suspended";
  if ([4001, 4401, 4403].includes(closeCode) || /auth|token|forbidden|access denied|credential/iu.test(text))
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

// The callbacks are supplied by the WebSocket transport. The helper owns framing,
// status headers, and close ordering, while remaining independent of business code.
export function writeTunnelResponse({ send, sendBinary, streamId, status, payload, ws }) {
  if (typeof send !== "function" || typeof sendBinary !== "function")
    return false;
  const body = Buffer.from(JSON.stringify(payload));
  if (send({
    type: "response",
    streamId,
    status,
    headers: buildTunnelResponseHeaders(body)
  }, ws) === false)
    return false;
  if (!writeTunnelBody(sendBinary, streamId, body, ws))
    return false;
  return send({ type: "close", streamId }, ws) !== false;
}
