import test from "node:test";
import assert from "node:assert/strict";
import { learnToolLimits, clampToolCalls, clampToolCallStream, parseArgLimit } from "../src/capy/application/tool-limits.mjs";

const messages = [
  { role: "user", content: "read a big file" },
  { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"file_path":"a.md","limit":50000}' } }] },
  { role: "tool", tool_call_id: "c1", content: "Error: invalid arguments: limit must be less than or equal to 20000" },
];

test("parseArgLimit handles common client arg-error phrasings", () => {
  assert.deepEqual(parseArgLimit("Error: invalid arguments: limit must be less than or equal to 20000"), { param: "limit", max: 20000 });
  assert.deepEqual(parseArgLimit("invalid arguments: timeout must be at most 120"), { param: "timeout", max: 120 });
  assert.deepEqual(parseArgLimit("Error: size exceeds the maximum of 4096"), { param: "size", max: 4096 });
  assert.equal(parseArgLimit("file not found"), null);
  assert.equal(parseArgLimit("src/a.ts:12: limit must be less than or equal to 50"), null, "成功工具输出里的普通文字不是客户端约束");
  assert.equal(parseArgLimit("read 200 lines; timeout must be at most 30"), null);
});

test("learnToolLimits maps tool_call_id back to tool name and keeps tightest max", () => {
  const limits = learnToolLimits(messages);
  assert.equal(limits.get("read.limit"), 20000);
  const tighter = learnToolLimits([
    ...messages,
    { role: "assistant", tool_calls: [{ id: "c2", type: "function", function: { name: "read", arguments: '{"limit":50000}' } }] },
    { role: "tool", tool_call_id: "c2", content: "Error: invalid arguments: limit must be less than or equal to 1000" },
  ]);
  assert.equal(tighter.get("read.limit"), 1000);
});

test("learnToolLimits also handles plugin-internal camelCase message shape", () => {
  const limits = learnToolLimits([
    { role: "user", content: "read" },
    { role: "assistant", toolCalls: [{ id: "c1", name: "read", arguments: '{"limit":50000}' }] },
    { role: "tool", toolCallId: "c1", content: "Error: invalid arguments: limit must be less than or equal to 20000" },
  ]);
  assert.equal(limits.get("read.limit"), 20000);
});

test("clampToolCalls clamps only repeated offending tool/param and preserves other tools", () => {
  const limits = learnToolLimits(messages);
  const calls = [
    { id: "a", name: "read", arguments: '{"file_path":"a.md","limit":50000}' },
    { id: "b", name: "grep", arguments: '{"limit":50000}' },
    { id: "c", name: "read", arguments: '{"file_path":"a.md","limit":120}' },
    { id: "d", name: "read", arguments: '{"file_path":"a.md","limit":"99999"}' },
  ];
  const out = clampToolCalls(calls, limits);
  assert.deepEqual(JSON.parse(out[0].arguments), { file_path: "a.md", limit: 20000 });
  assert.deepEqual(JSON.parse(out[1].arguments), { limit: 50000 }, "other tools untouched");
  assert.deepEqual(JSON.parse(out[2].arguments), { file_path: "a.md", limit: 120 }, "valid values untouched");
  assert.deepEqual(JSON.parse(out[3].arguments), { file_path: "a.md", limit: 20000 }, "numeric string clamped");
  assert.equal(calls[0].arguments, '{"file_path":"a.md","limit":50000}', "original call not mutated");
});

test("clampToolCallStream clamps tool events and forwards return() to upstream", async () => {
  const limits = learnToolLimits(messages);
  let closed = false;
  async function* src() {
    try {
      yield { type: "tool", calls: [{ id: "x", name: "read", arguments: '{"limit":50000}' }] };
      await new Promise(() => {});
    } finally { closed = true; }
  }
  const it = clampToolCallStream(src(), limits)[Symbol.asyncIterator]();
  const first = await it.next();
  assert.deepEqual(JSON.parse(first.value.calls[0].arguments), { limit: 20000 });
  await it.return?.();
  assert.equal(closed, true);
});
