import assert from "node:assert/strict";
import test from "node:test";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { FALLBACK_DESKTOP_VERSION, UA } from "../src/capy/adapters/capy/client-version.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  fn.calls = calls;
  return fn;
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("CapyAppClient.sendMessage：POST /jams/{id}/message，带 model / files / clientKey / delivery", async () => {
  const fetchImpl = fakeFetch(async () => jsonResponse({ id: "msg_1", deduped: false }));
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION });
  const clientId = "0123456789abcdef0123456789abcdef";
  const result = await app.sendMessage("jwt-token", "org_1", "jam_1", {
    text: "hello",
    modelId: "anthropic/claude-fable-5",
    reasoningMode: "high",
    files: [{ fileId: "file_1", name: "a.png", mediaType: "image/png", sizeBytes: 3 }],
    clientKey: "client-key-1",
  }, undefined, clientId);
  assert.deepEqual(result, { id: "msg_1", deduped: false });
  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.url, "https://api.capy.ai/app/orgs/org_1/jams/jam_1/message");
  assert.equal(call.init.method, "POST");
  const body = JSON.parse(call.init.body);
  assert.equal(body.text, "hello");
  assert.deepEqual(body.model, { modelId: "anthropic/claude-fable-5", reasoningMode: "high" });
  assert.deepEqual(body.files, [{ fileId: "file_1", name: "a.png", mediaType: "image/png", sizeBytes: 3 }]);
  assert.equal(body.clientKey, "client-key-1");
  assert.equal(body.delivery, "queue");
  assert.deepEqual(body.mentions, []);
  assert.equal(Object.hasOwn(body, "editOf"), false);
  assert.equal(Object.hasOwn(body, "switchTo"), false);
  assert.equal(Object.hasOwn(body, "retryOf"), false);
  assert.equal(call.init.headers["x-capy-client-id"], clientId);
  assert.equal(call.init.headers["user-agent"], UA);
});

test("普通续发保留 model 和 mentions，空附件、空编辑及重试字段不出现在 JSON 中", async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ id: "admitted" }));
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION });
  const mentions = [{ kind: "user", id: "user" }];
  for (const empty of [null, "", "  ", undefined]) {
    await app.sendMessage("stub", "org", "jam", {
      text: "continue", clientKey: "stable", mentions, modelId: "lab/model", reasoningMode: "low",
      files: empty === null ? null : [], editOf: empty, switchTo: empty, retryOf: empty, retry: false,
    });
    assert.deepEqual(JSON.parse(fetchImpl.calls.at(-1).init.body), {
      text: "continue", clientKey: "stable", delivery: "queue", mentions,
      model: { modelId: "lab/model", reasoningMode: "low" },
    });
  }
});

test("续发带附件和显式选项，保留两种 retryOf 形状及调用方 clientKey", async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ id: "admitted" }));
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION });
  const files = [{ fileId: "file_1", name: "b.txt", mediaType: "text/plain", sizeBytes: 10 }];
  for (const options of [
    { editOf: "event-1" }, { switchTo: "event-2" }, { retryOf: "event-3" },
    { retryOf: { eventId: "event-4", handoffId: "handoff" }, retry: true },
  ]) {
    const input = { text: "next", clientKey: "given", delivery: "steer", files, ...options };
    await app.sendMessage("stub", "org", "jam", { ...input, modelId: "lab/model", modes: { fast: true } },
      undefined, "", { retry: false });
    assert.deepEqual(JSON.parse(fetchImpl.calls.at(-1).init.body), {
      ...input, mentions: [], model: { modelId: "lab/model", modes: { fast: true } },
    });
  }
});

test("同一续发的传输重试复用自动生成的 clientKey 和完整载荷", async () => {
  const fetchImpl = fakeFetch(() => fetchImpl.calls.length === 1
    ? new Response("{}", { status: 429, headers: { "retry-after": "0" } })
    : jsonResponse({ id: "msg", deduped: true }));
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION });
  const receipt = await app.sendMessage("stub", "org", "jam", { text: "continue", modelId: "  " });
  assert.deepEqual(receipt, { id: "msg", deduped: true });
  assert.equal(fetchImpl.calls.length, 2);
  const [first, second] = fetchImpl.calls.map(call => call.init.body);
  assert.equal(first, second);
  const { clientKey, ...rest } = JSON.parse(first);
  assert.match(clientKey, /^[a-f0-9-]{36}$/);
  assert.deepEqual(rest, { text: "continue", mentions: [], delivery: "queue" });
});

test("CapyAppClient.sendMessage：最小载荷省略空字段并生成 clientKey，404 保留 NotFound 细节", async () => {
  const fetchImpl = fakeFetch(async () => jsonResponse({ id: "msg_2", deduped: true }));
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION });
  const result = await app.sendMessage("jwt-token", "org_1", "jam_1", { text: "hi" }, undefined, "0123456789abcdef0123456789abcdef");
  assert.deepEqual(result, { id: "msg_2", deduped: true });
  const body = JSON.parse(fetchImpl.calls[0].init.body);
  assert.equal(body.text, "hi");
  assert.equal(body.delivery, "queue");
  assert.equal(Object.hasOwn(body, "model"), false);
  assert.equal(Object.hasOwn(body, "files"), false);
  assert.deepEqual(body.mentions, []);
  assert.equal(Object.hasOwn(body, "editOf"), false);
  assert.equal(Object.hasOwn(body, "switchTo"), false);
  assert.equal(Object.hasOwn(body, "retryOf"), false);
  assert.equal(typeof body.clientKey, "string");
  assert.ok(body.clientKey.length > 0);

  const missingFetch = fakeFetch(async () => jsonResponse({}, 404));
  const missingApp = new CapyAppClient(missingFetch, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION });
  await assert.rejects(
    () => missingApp.sendMessage("jwt-token", "org_1", "jam_missing", { text: "hi" }),
    (error) => error instanceof CapyError && error.kind === "upstream_error" && error.detail === "NotFound",
  );
});
