import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CapyAuthPlugin } from "../index.mjs";

process.env.MAGPIE_CAPY_THREAD_PERSIST = "0";
const STATE_DIR = mkdtempSync(path.join(os.tmpdir(), "capy-attachment-state-"));
process.env.MAGPIE_CAPY_STATE_DIR = STATE_DIR;
mkdirSync(STATE_DIR, { recursive: true });
writeFileSync(path.join(STATE_DIR, "model-catalog.json"), JSON.stringify({
  version: 1,
  savedAt: "2026-12-26T00:00:00.000Z",
  models: [{
    id: "anthropic/claude-fable-5", name: "Claude Fable 5", vendor: "anthropic", free: false,
    contextLimit: 200000, outputLimit: 64000, reasoningModes: ["low", "medium", "high"],
    capabilities: { text: true, image: false, pdf: false, attachment: false, tools: true },
  }],
}));

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function fakeJwt() {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ azp: "capy://app", sub: "user_1" })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function authRecord() {
  return {
    type: "oauth",
    access: "capy_test_key",
    refresh: JSON.stringify({
      v: 1, clientJwt: "client-jwt", sessionId: "sess_1", orgId: "org_1", userId: "user_1",
      clientId: "0123456789abcdef0123456789abcdef",
    }),
    accountId: "tester", uid: "user_1",
    metadata: { orgId: "org_1", userId: "user_1", clientId: "0123456789abcdef0123456789abcdef", source: "cookie" },
  };
}

function makeFetch() {
  const calls = [];
  const sse = [
    "event: assistant",
    `data: ${JSON.stringify({ callId: "c1", text: "看到了" })}`,
    "",
    "event: run",
    `data: ${JSON.stringify({ phase: "end" })}`,
    "",
    "",
  ].join("\n");
  const ndjson = `${JSON.stringify({ shape: "detail", type: "records", records: [{ id: "jam_1", status: "running" }], missing: [] })}\n`;
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = String(init.method ?? "GET").toUpperCase();
    calls.push({ url, method, init });
    if (url.includes("/v1/client/sessions/") && url.includes("/tokens"))
      return jsonResponse({ jwt: fakeJwt() });
    if (url.includes("/api/v1/models"))
      return jsonResponse({ error: "offline" }, 500);
    if (url.includes("/app/models") || url.includes("/models/routing"))
      return jsonResponse({ error: "offline" }, 500);
    if (url === "https://api.capy.ai/api/v1/files" && method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}"));
      const files = Array.isArray(body.files) ? body.files : [];
      return jsonResponse({
        targets: files.map((_, i) => ({ fileId: `file_${i + 1}`, url: `https://upload.test/put/${i + 1}` })),
      });
    }
    if (url.startsWith("https://upload.test/put/"))
      return new Response("", { status: 200 });
    if (url.includes("/app/orgs/org_1/jams/by-id"))
      return new Response(ndjson, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    if (url.includes("/app/orgs/org_1/jams") && method === "POST")
      return jsonResponse({ id: "jam_1", primaryMachine: { kind: "device" }, ask: null });
    if (url.includes("/api/v1/threads/jam_1/stream"))
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    if (url.includes("capy.ai/download"))
      return new Response("", { status: 500 });
    return jsonResponse({ error: "unexpected", url }, 500);
  };
  return { fetchImpl, calls };
}

test("插件层：同一图片在两次请求中只上传一次，历史附件不重复 POST /files", async () => {
  const { fetchImpl, calls } = makeFetch();
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const plugin = await CapyAuthPlugin({ client: {} }, {
      realtime: false,
      prewarmDevice: false,
      deviceId: "device_1",
      promptVariant: "auto",
      proxy: false,
    });
    const loader = await plugin.auth.loader(async () => authRecord(), { id: "capy" });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const body = {
      model: "anthropic/claude-fable-5",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
        ],
      }],
    };
    const first = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(first.status, 200);
    const createsAfterFirst = calls.filter((c) => c.url.includes("/app/orgs/org_1/jams") && c.method === "POST");
    assert.equal(createsAfterFirst.length, 1);
    assert.equal(createsAfterFirst[0].init.body.includes("file_1"), true, "createJam 应带上传后的 fileId");

    const second = await loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(second.status, 200);
    const filePosts = calls.filter((c) => c.url === "https://api.capy.ai/api/v1/files" && c.method === "POST");
    assert.equal(filePosts.length, 1, "相同内容第二次应命中上传缓存，不再 POST /files");
    const creates = calls.filter((c) => c.url.includes("/app/orgs/org_1/jams") && c.method === "POST");
    assert.equal(creates.length, 2);
    assert.equal(creates[1].init.body.includes("file_1"), true, "第二次 createJam 仍复用同一 fileId");
  } finally {
    globalThis.fetch = original;
  }
});
