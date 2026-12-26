import test from "node:test";
import assert from "node:assert/strict";
import { recoverStaleHeldTool } from "../src/capy/application/chat.mjs";
import { learnToolLimits, clampToolCalls, parseArgLimit } from "../src/capy/application/tool-limits.mjs";
import { guardRegionRefusalStream } from "../src/capy/application/response-guards.mjs";

test("recoverStaleHeldTool does NOT kill live pending tool calls; lock holder (entry.busy) may recover", () => {
  const calls = [];
  const options = {
    toolBridge: {
      hasPending: (jamId) => calls.push(["hasPending", jamId]) && false,
      failAll: () => calls.push(["failAll"]),
      closeSession: () => calls.push(["closeSession"]),
      unregister: () => calls.push(["unregister"]),
    },
    nativeToolGuard: { unblock: () => calls.push(["unblock"]) },
    conversations: { dropIfCurrent: () => { calls.push(["dropIfCurrent"]); return true; } },
  };
  options.toolBridge.hasPending = () => true;
  assert.equal(recoverStaleHeldTool(options, "k1", { jamId: "jam_1", heldTool: true }), false);
  assert.equal(calls.some((c) => c[0] === "failAll" || c[0] === "dropIfCurrent"), false);
  // 调用方已通过 acquire() 持有该 entry，busy=true 是当前请求自己设的，不应阻止自愈。
  options.toolBridge.hasPending = () => false;
  assert.equal(recoverStaleHeldTool(options, "k1", { jamId: "jam_1", heldTool: true, busy: true }), true);
});

test("recoverStaleHeldTool drops mapping before releasing bridge, and respects dropIfCurrent result", () => {
  const order = [];
  const options = {
    toolBridge: {
      hasPending: () => false,
      failAll: () => order.push("failAll"),
      closeSession: () => order.push("closeSession"),
      unregister: () => order.push("unregister"),
    },
    nativeToolGuard: { unblock: () => order.push("unblock") },
    conversations: { dropIfCurrent: () => { order.push("dropIfCurrent"); return true; } },
  };
  assert.equal(recoverStaleHeldTool(options, "k1", { jamId: "jam_1", heldTool: true }), true);
  assert.deepEqual(order, ["dropIfCurrent", "failAll", "closeSession", "unregister", "unblock"]);

  order.length = 0;
  options.conversations.dropIfCurrent = () => { order.push("dropIfCurrent"); return false; };
  assert.equal(recoverStaleHeldTool(options, "k1", { jamId: "jam_1", heldTool: true }), false);
  assert.deepEqual(order, ["dropIfCurrent"]);
});

test("learnToolLimits ignores Responses synthetic name 'tool' and prefers callTool mapping", () => {
  const limits = learnToolLimits([
    { role: "assistant", toolCalls: [{ id: "c1", name: "read", arguments: '{"limit":50000}' }] },
    { role: "tool", name: "tool", toolCallId: "c1", content: "Error: invalid arguments: limit must be less than or equal to 20000" },
  ]);
  assert.equal(limits.get("read.limit"), 20000);
  assert.equal(limits.has("tool.limit"), false);
  assert.deepEqual(JSON.parse(clampToolCalls([{ name: "read", arguments: '{"limit":50000}' }], limits)[0].arguments), { limit: 20000 });
});

test("parseArgLimit does not learn from normal tool output containing 'maximum ... is N'", () => {
  assert.equal(parseArgLimit("Docs: the maximum for limit is 100 in this API."), null);
  assert.equal(parseArgLimit("1: maximum line length is 20000"), null);
  assert.deepEqual(parseArgLimit("Error: invalid arguments: limit must be less than or equal to 20000"), { param: "limit", max: 20000 });
});

test("guardRegionRefusalStream catches final-only region refusal", async () => {
  async function* src() {
    yield { type: "final", text: "The free version of this model, supported by ads, is available only in these countries: US, CA" };
  }
  await assert.rejects(async () => {
    for await (const _ of guardRegionRefusalStream(src())) {}
  }, (e) => e?.kind === "region_unsupported");
});
