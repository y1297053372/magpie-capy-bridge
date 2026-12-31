import assert from "node:assert/strict";
import test from "node:test";
import {
  TUNNEL_CONNECTION_WINDOW,
  TUNNEL_DATA_CHUNK_MAX,
  TUNNEL_STREAM_WINDOW,
  buildTunnelResponseHeaders,
  creditFrame,
  dataFrameChunks,
  decodeDataFrame,
  decodeTunnelControl,
  encodeDataFrame,
  headerValue,
  resetFrame,
  tunnelCloseReason,
  writeTunnelBody,
  writeTunnelResponse
} from "../src/capy/adapters/capy/device-tunnel-frame.mjs";

function rebuild(chunks) {
  return Buffer.concat(chunks.map((frame) => decodeDataFrame(frame).body));
}

test("device tunnel data frames preserve 0B through 200KB boundaries", () => {
  for (const size of [0, 1, 65535, 65536, 65537, 200000]) {
    const body = Buffer.alloc(size, 0x5a);
    const chunks = dataFrameChunks(body);
    assert.deepEqual(chunks.map((chunk) => chunk.length), size === 0
      ? []
      : Array.from({ length: Math.ceil(size / TUNNEL_DATA_CHUNK_MAX) }, (_, index) =>
        Math.min(TUNNEL_DATA_CHUNK_MAX, size - index * TUNNEL_DATA_CHUNK_MAX)));
    assert.ok(chunks.every((chunk) => chunk.length <= TUNNEL_DATA_CHUNK_MAX));
    assert.deepEqual(rebuild(chunks.map((chunk) => encodeDataFrame(17, chunk))), body);
  }
});

test("encode/decode handles views and rejects malformed frames without throwing", () => {
  const source = new Uint8Array([1, 2, 3, 4]);
  const frame = encodeDataFrame(0xffffffff, source.subarray(1, 3));
  assert.equal(decodeDataFrame(frame).streamId, 0xffffffff);
  assert.deepEqual([...decodeDataFrame(frame).body], [2, 3]);
  for (const value of [null, undefined, {}, new Uint8Array(), new Uint8Array([1, 2, 3])])
    assert.doesNotThrow(() => assert.equal(decodeDataFrame(value), null));
  assert.throws(() => encodeDataFrame(1, "text"), TypeError);
  for (const frame of [encodeDataFrame(0, source), encodeDataFrame(1, Buffer.alloc(0)), encodeDataFrame(1, Buffer.alloc(65537))])
    assert.equal(decodeDataFrame(frame), null);
});

test("credit 和 reset 控制帧按字节往返，流号 0 只表示连接补窗", () => {
  assert.equal(TUNNEL_STREAM_WINDOW, 262144);
  assert.equal(TUNNEL_CONNECTION_WINDOW, 2097152);
  for (const [id, bytes] of [[0, 2097152], [1, 262144], [0xffffffff, 1]]) {
    const frame = { type: "credit", streamId: id, bytes };
    assert.deepEqual(creditFrame(id, bytes), frame);
    assert.deepEqual(decodeTunnelControl(JSON.stringify(frame)), frame);
  }
  const reset = { type: "reset", streamId: 12, reason: "取消" };
  assert.deepEqual(resetFrame(12, "取消"), reset);
  assert.deepEqual(decodeTunnelControl(JSON.stringify(reset)), reset);
  assert.deepEqual(decodeTunnelControl('{"type":"reset","streamId":12}'), { ...reset, reason: "" });
});

test("非法控制帧不能补窗、截断流号或错误清理响应目标", () => {
  const decode = frame => decodeTunnelControl(JSON.stringify(frame));
  for (const text of ["{", "null", "[]", "42", '{"type":5}', undefined])
    assert.equal(decodeTunnelControl(text), null);
  for (const streamId of [null, -1, 1.1, 2 ** 32, "2", true, undefined]) {
    assert.equal(creditFrame(streamId, 1), null);
    assert.equal(resetFrame(streamId, "cancel"), null);
    assert.equal(decode({ type: "credit", streamId, bytes: 1 }), null);
    assert.equal(decode({ type: "reset", streamId, reason: "cancel" }), null);
  }
  for (const type of ["open", "close", "reset"])
    assert.equal(decode({ type, streamId: 0, reason: "" }), null);
  for (const bytes of [0, -1, 0.5, NaN, Infinity, "1", null, true, undefined, 262145]) {
    assert.equal(creditFrame(1, bytes), null);
    assert.equal(decode({ type: "credit", streamId: 1, bytes }), null);
  }
  assert.equal(decode({ type: "credit", streamId: 0, bytes: 2097153 }), null);
  for (const reason of [null, 12, {}, "汉".repeat(22000)])
    assert.equal(decode({ type: "reset", streamId: 1, reason }), null);
});

test("负窗口不会反向移动偏移量，发送失败只退还未写出的分片", () => {
  const flow = { connection: { credit: 8 }, credit: 7, offset: 0 };
  let attempts = 0;
  const write = () => writeTunnelResponse({
    streamId: 2, status: 200, payload: "abcdefghij", flow,
    send: () => true, sendBinary: () => { attempts++; return false; }
  });
  assert.equal(write(), false);
  assert.deepEqual([flow.connection.credit, flow.credit, flow.offset], [8, 7, 0]);
  flow.connection.credit = -1;
  assert.equal(write(), false);
  assert.deepEqual([flow.connection.credit, flow.credit, flow.offset], [-1, 7, 0]);
  assert.equal(attempts, 1);
});

test("response writer sends headers, bounded binary frames, and close in order", () => {
  const sent = [];
  const body = Buffer.alloc(200000, 0x61);
  assert.equal(writeTunnelBody((bytes, ws) => {
    sent.push({ bytes, ws });
    return true;
  }, 9, body, "socket"), true);
  assert.deepEqual(sent.map(({ bytes }) => decodeDataFrame(bytes).body.length), [65536, 65536, 65536, 3392]);
  assert.equal(buildTunnelResponseHeaders(body)["content-length"], "200000");

  const events = [];
  assert.equal(writeTunnelResponse({
    send: (frame, ws) => { events.push({ frame, ws }); return true; },
    sendBinary: (bytes, ws) => { events.push({ bytes, ws }); return true; },
    streamId: 3,
    status: 200,
    payload: { ok: true },
    ws: "socket"
  }), true);
  assert.equal(events[0].frame.type, "response");
  assert.equal(events[0].frame.headers["content-type"], "application/json");
  assert.equal(events.at(-1).frame.type, "close");
});

test("header lookup and close reason classification are defensive", () => {
  assert.equal(headerValue({ "Content-Length": 7 }, "content-length"), "7");
  assert.equal(headerValue(null, "content-length"), "");
  assert.equal(headerValue({ value: null }, "value"), "");
  assert.equal(tunnelCloseReason(4003, "Response on unknown stream: 12", true), "unknown_stream");
  assert.equal(tunnelCloseReason(4003, "Response on unknown stream: 12", false), "unclassified_4003");
  assert.equal(tunnelCloseReason(4003, "org mismatch", true), "unclassified_4003");
  assert.equal(tunnelCloseReason(4001, "", true), "update-required");
  assert.equal(tunnelCloseReason(1006, "", true), "disconnected");
  assert.equal(tunnelCloseReason(1000, "account suspended", true), "suspended");
});

test("设备专用关闭码在握手前后都能独立于 reason 识别", () => {
  for (const ready of [false, true]) {
    for (const [code, expected] of [
      [4000, "refused"], [4001, "update-required"], [4002, "displaced"],
      [4003, "unclassified_4003"], [4401, "rejected"], [4403, "rejected"]
    ]) {
      for (const text of ["", undefined, null])
        assert.equal(tunnelCloseReason(code, text, ready), expected);
    }
    assert.equal(tunnelCloseReason(4001, "forbidden token, update required", ready), "update-required");
    assert.equal(tunnelCloseReason(4000, "authentication refused", ready), "refused");
    assert.equal(tunnelCloseReason(4003, "credential rejected", ready), "rejected");
    assert.equal(tunnelCloseReason(4403, "account suspended", ready), "suspended");
  }
});
