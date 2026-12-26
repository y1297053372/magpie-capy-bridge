import test from "node:test";
import assert from "node:assert/strict";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { sniffToolStream, sanitizeMessageUserStream } from "../src/capy/application/tool-sniff.mjs";

const stateCase = (detail) => new ChatUseCase({ app: { getJam: async () => detail } });

test("1214 local fix: threadState treats terminal interrupted/aborted states as idle for reuse", async () => {
  assert.equal(await stateCase({ status: "aborted", runStatus: "aborted" }).threadState("jwt", "org", "j1"), "idle");
  assert.equal(await stateCase({ status: "idle", runStatus: "aborted" }).threadState("jwt", "org", "j1"), "idle");
  assert.equal(await stateCase({ status: "cancelled", runStatus: "cancelled" }).threadState("jwt", "org", "j1"), "idle");
  assert.equal(await stateCase({ status: "running", runStatus: "aborted" }).threadState("jwt", "org", "j1"), "busy");
  assert.equal(await stateCase({ status: "waiting", runStatus: "waiting" }).threadState("jwt", "org", "j1"), "waiting");
});

test("1214 local fix: sniffToolStream releases upstream before yielding tool event", async () => {
  let innerClosed = false;
  async function* inner() {
    try {
      yield { type: "delta", text: '{"tool_calls":[{"name":"get_magic_number","arguments":{"seed":1214}}]}' };
      await new Promise(() => {});
    } finally {
      innerClosed = true;
    }
  }
  const stream = sniffToolStream(sanitizeMessageUserStream(inner()), ["get_magic_number"]);
  const step = await stream.next();
  assert.equal(step.value.type, "tool");
  assert.equal(innerClosed, true, "upstream finally (ConversationRegistry release) must run before tool yield");
  assert.equal((await stream.next()).done, true);
});
