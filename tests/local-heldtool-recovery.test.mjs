import test from "node:test";
import assert from "node:assert/strict";
import { guardRegionRefusalStream } from "../src/capy/application/response-guards.mjs";
import { sniffToolStream } from "../src/capy/application/tool-sniff.mjs";
import { recoverStaleHeldTool } from "../src/capy/application/chat.mjs";

test("guardRegionRefusalStream forwards return() to upstream so chat.stream finally releases lock", async () => {
  let closed = false;
  async function* src() {
    try {
      yield { type: "delta", text: "Hello world, normal answer" };
      yield { type: "done" };
      await new Promise(() => {});
    } finally { closed = true; }
  }
  const guarded = guardRegionRefusalStream(src());
  const first = await guarded.next();
  assert.equal(first.value.type, "delta");
  await guarded.return?.();
  assert.equal(closed, true, "upstream generator must be closed when consumer stops early");
});

test("sniffToolStream fallback branches do not drop the triggering delta", async () => {
  async function* plain() {
    yield { type: "delta", text: "plain text answer" };
    yield { type: "done" };
  }
  let out = "";
  for await (const e of sniffToolStream(plain(), ["read"])) if (e.type === "delta") out += e.text;
  assert.equal(out, "plain text answer");

  async function* overLimitEnvelope() {
    yield { type: "delta", text: '{"tool_calls":[{"name":"read"' }; // 未闭合且超过 limitBytes
    yield { type: "delta", text: ' continued as text' };
    yield { type: "done" };
  }
  out = "";
  for await (const e of sniffToolStream(overLimitEnvelope(), ["read"], 8)) if (e.type === "delta") out += e.text;
  assert.match(out, /tool_calls/);
  assert.match(out, /continued as text/);
});

test("recoverStaleHeldTool releases pending bridge, unblocks native tools and drops dead mapping", () => {
  const calls = [];
  let dropped = null;
  const options = {
    toolBridge: {
      failAll: (jamId, msg) => calls.push(["failAll", jamId, msg]),
      unregister: (jamId, msg) => calls.push(["unregister", jamId, msg]),
    },
    nativeToolGuard: { unblock: (jamId) => calls.push(["unblock", jamId]) },
    conversations: { dropIfCurrent: (key, entry) => { dropped = [key, entry]; return true; } },
  };
  const entry = { jamId: "jam_1", heldTool: true, needsProbe: true };
  assert.equal(recoverStaleHeldTool(options, "k1", entry), true);
  assert.equal(calls.length, 3);
  assert.equal(calls[0][0], "failAll");
  assert.equal(calls[2][1], "jam_1");
  assert.deepEqual(dropped, ["k1", entry]);

  calls.length = 0;
  dropped = null;
  assert.equal(recoverStaleHeldTool(options, "k1", { jamId: "jam_2", heldTool: false }), false);
  assert.equal(calls.length, 0);
  assert.equal(dropped, null);
});
