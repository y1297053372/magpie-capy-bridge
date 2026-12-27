import test from "node:test";
import assert from "node:assert/strict";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";

test("PromptToolBridge instruction discourages framework-file scanning and native execute", () => {
  const text = new PromptToolBridge().instruction([
    { type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } },
  ]);
  assert.match(text, /Do not proactively scan or read framework instruction files/);
  assert.match(text, /AGENTS\.md/);
  assert.match(text, /CLAUDE\.md/);
  assert.match(text, /unless the user explicitly asks for them/);
  assert.match(text, /Do not call Capy's native execute or any other built-in tool to inspect the environment/);
});
