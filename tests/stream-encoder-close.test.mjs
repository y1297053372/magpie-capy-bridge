import test from "node:test";
import assert from "node:assert/strict";
import { encodeChatStream } from "../src/capy/protocol/openai.mjs";
import { encodeResponsesStream } from "../src/capy/protocol/responses.mjs";

const meta = { id: "chatcmpl-test", model: "m", created: 1 };

test("encodeChatStream closes upstream iterator on done so ConversationRegistry.release runs", async () => {
  let closed = false;
  async function* events() {
    try {
      yield { type: "delta", text: "hello" };
      yield { type: "done" };
      await new Promise(() => {}); // 若未被 return，永不结束
    } finally {
      closed = true;
    }
  }
  const response = encodeChatStream(events(), meta, { estimateCompletionTokens: () => 1 });
  const text = await response.text();
  assert.match(text, /hello/);
  assert.match(text, /\[DONE\]/);
  assert.equal(closed, true, "upstream generator must be closed so finally releases lock");
});

test("encodeChatStream closes upstream iterator on tool event", async () => {
  let closed = false;
  async function* events() {
    try {
      yield { type: "tool", calls: [{ id: "c1", name: "read", arguments: "{\"limit\":50000}" }] };
      await new Promise(() => {});
    } finally {
      closed = true;
    }
  }
  const response = encodeChatStream(events(), meta, { estimateCompletionTokens: () => 1 });
  const text = await response.text();
  assert.match(text, /"name":"read"/);
  assert.equal(closed, true, "upstream generator must be closed on tool event");
});

test("encodeResponsesStream closes upstream iterator on done", async () => {
  let closed = false;
  async function* events() {
    try {
      yield { type: "delta", text: "hi" };
      yield { type: "done" };
      await new Promise(() => {});
    } finally {
      closed = true;
    }
  }
  const response = encodeResponsesStream(events(), meta, { estimateCompletionTokens: () => 1 });
  const text = await response.text();
  assert.match(text, /response\.completed/);
  assert.equal(closed, true, "upstream generator must be closed on done");
});
