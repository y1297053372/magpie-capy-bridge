import assert from "node:assert/strict";
import test from "node:test";
import {
  TUNNEL_DATA_CHUNK_MAX,
  buildTunnelResponseHeaders,
  dataFrameChunks,
  decodeDataFrame,
  encodeDataFrame,
  headerValue,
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
  assert.equal(tunnelCloseReason(4001, "", true), "rejected");
  assert.equal(tunnelCloseReason(1006, "", true), "disconnected");
  assert.equal(tunnelCloseReason(1000, "account suspended", true), "suspended");
});
