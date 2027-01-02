import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CapyAuthPlugin } from "../index.mjs";
import { AttachmentUploads, collectAttachments, isToolImageEcho, toolImagesByCall } from "../src/capy/application/attachments.mjs";
import { buildTurnInput, isPassiveUser, isToolImageEcho as projectionImageEcho } from "../src/capy/application/turn-projection.mjs";
import { toolFollowUp } from "../src/capy/application/tool-session.mjs";
import { parseChatRequest } from "../src/capy/protocol/openai.mjs";
import { parseResponsesRequest } from "../src/capy/protocol/responses.mjs";
import { RealtimeClient } from "../src/capy/adapters/capy/realtime-client.mjs";
import { SystemClock } from "../src/capy/adapters/platform/system-clock.mjs";
import { isInlineToolImagePart, isToolImageEcho as compatImageEcho } from "../src/capy/adapters/compat/client-messages.mjs";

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

test("原始图片回声与工具结算只接受同一组可提取的内联图片", async () => {
  assert.equal(isToolImageEcho, compatImageEcho);
  assert.equal(projectionImageEcho, compatImageEcho);
  const tool = { role: "tool", toolCallId: "a", content: "done" };
  const marker = { type: "text", text: "Attached media from tool result:" };
  const inline = "data:image/png;base64,QQ==";
  for (const part of [
    { type: "image_url", image_url: { url: inline } },
    { type: "input_image", image_url: inline },
    { type: "image", url: inline },
  ]) {
    assert.ok(isInlineToolImagePart(part));
    for (const content of [[part], [marker, part]]) {
      const messages = [tool, { role: "user", content }];
      const fact = buildTurnInput(messages)[1];
      assert.equal(fact.kind, "tool_image_echo");
      assert.equal(fact.active, false);
      assert.equal(fact.passive, true);
      assert.equal(toolImagesByCall(messages).get("a").length, 1);
      assert.deepEqual((await collectAttachments(messages, { defer: true })).attachments, []);
    }
  }
  for (const part of [
    { type: "image", url: "data:image/png;base64," },
    { type: "input_image", url: "data:text/plain;base64,QQ==" },
    { type: "image_url", url: "https://example.org/pic.png" },
    { type: "file", url: inline },
  ]) {
    assert.equal(isInlineToolImagePart(part), false);
    const messages = [tool, { role: "user", content: [part] }];
    assert.equal(buildTurnInput(messages)[1].kind, "core");
    assert.equal(toolImagesByCall(messages).size, 0);
    assert.equal((await collectAttachments(messages, { defer: true })).attachments.length, 1);
  }
});

for (const responses of [false, true]) {
  test((responses ? "Responses" : "Chat") + " 工具后纯远程图片与带回声标记的真实追问按用户附件延迟投递", async () => {
    const url = "https://example.org/followup.png";
    const image = { type: "input_image", image_url: url };
    const text = text => ({ type: "text", text });
    const inline = { type: "input_image", image_url: "data:image/png;base64,QQ==" };
    const marker = text("Attached media from tool result:");
    for (const content of [[image], [marker, inline, text("请解释")], [inline, image]]) {
      const user = { role: "user", content };
      const request = responses
        ? parseResponsesRequest({ model: "m", input: [{ type: "function_call_output", call_id: "a", output: "done" }, user] })
        : parseChatRequest({ model: "m", messages: [{ role: "tool", tool_call_id: "a", content: "done" }, user] });
      const raw = buildTurnInput(request.messages)[1];
      assert.equal(raw.contextKind, null);
      assert.equal(raw.kind, "core");
      assert.equal(raw.active, true);
      assert.equal(raw.passive, false);
      const downloads = [];
      const prepared = await collectAttachments(request.messages, { defer: true, directFetch: async target => {
        downloads.push(target);
        return new Response("fixture", { headers: { "content-type": "image/png" } });
      } });
      const { messages, attachments } = prepared;
      assert.equal(isToolImageEcho(messages[1]), false);
      assert.equal(toolImagesByCall(messages).size, 0);
      assert.equal(buildTurnInput(messages)[1].contextKind, null);
      assert.equal(isPassiveUser(messages[1], 1, messages), false);
      assert.deepEqual([...toolFollowUp([messages[0]], messages).indexes], [1]);
      assert.deepEqual(attachments.map(a => a.messageIndex), content.filter(p => p.type === "input_image").map(() => 1));
      assert.deepEqual(downloads, []);
      const files = await prepared.materialize(attachments);
      assert.deepEqual(files.map(f => f.messageIndex), attachments.map(a => a.messageIndex));
      assert.deepEqual(downloads, content.includes(image) ? [url] : []);
    }
  });
}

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

function makeFetch(put, { probe, message } = {}) {
  const calls = [];
  let fileNumber = 0;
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
        targets: files.map(() => ({ fileId: `file_${++fileNumber}`, url: `https://upload.test/put/${fileNumber}` })),
      });
    }
    if (url.startsWith("https://upload.test/put/"))
      return put ? put(init) : new Response("", { status: 200 });
    if (url.endsWith("/message") && message) return message();
    if (url.endsWith("/jams/by-id") && probe) return probe();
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

const picture = (byte, name = "old.png") => ({ role: "user", content: [
  { type: "text", text: "看图" },
  { type: "image_url", image_url: `data:image/png;base64,${Buffer.from([byte]).toString("base64")}`, name },
] });
const reply = { role: "assistant", content: "ok" };
const nextQuestion = { role: "user", content: "继续" };

// 缓存过期、会话仍在有效期内。让插件真实执行会话匹配、签发上传目标、PUT 和线程投递。
async function attachmentTurns(t, { put, missing, message, probe, responses = false, stream = false } = {}) {
  let now = Date.now();
  t.mock.method(SystemClock.prototype, "now", () => now);
  t.mock.method(RealtimeClient.prototype, "stream", async function* () {
    yield { type: "delta", text: "ok" };
    yield { type: "done" };
  });
  const { fetchImpl, calls } = makeFetch(put, {
    probe: probe ?? (() => jsonResponse({ shape: "detail", type: "records",
      records: missing === "probe" ? [] : [{ id: "jam_1", status: "idle" }],
      missing: missing === "probe" ? ["jam_1"] : [] })),
    message: message ?? (() => missing === "send" ? jsonResponse({ _tag: "capy/JamNotFound" }, 404) : jsonResponse({ id: "msg" })),
  });
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => { globalThis.fetch = original; });
  const plugin = await CapyAuthPlugin({}, { realtime: true, prewarmDevice: false, deviceId: "device_1", proxy: false });
  t.after(() => plugin.dispose());
  const loader = await plugin.auth.loader(async () => authRecord(), { id: "capy" });
  const send = (messages, options = {}, signal) => loader.fetch(
    `https://api.capy.ai/api/v1/${responses ? "responses" : "chat/completions"}`, {
      method: "POST", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-fable-5", stream,
        ...responses ? { input: messages } : { messages, conversation_id: "pictures" }, ...options }),
    });
  const requests = suffix => calls.filter(c => c.url.endsWith(suffix));
  return {
    send, expire: () => { now += 30 * 60_000; },
    puts: () => calls.filter(c => c.method === "PUT").map(c => c.init.body[0]),
    payloads: suffix => requests(suffix).map(c => JSON.parse(c.init.body)),
    counts: () => ["/files", "/jams", "/message", "/jams/by-id", "/interrupt"].map(s => requests(s).length),
  };
}

for (const kind of ["text", "new", "shift", "reencoded"]) {
  test(`附件续聊：缓存过期后按原始下标跳过历史图片（${kind}）`, async t => {
    const f = await attachmentTurns(t);
    assert.equal((await f.send([picture(1)])).status, 200);
    f.expire();
    const history = [picture(kind === "reencoded" ? 3 : 1), reply];
    if (kind === "shift") history.unshift({ role: "system", content: "已更新" });
    const current = kind === "new" || kind === "shift";
    const response = await f.send([...history, current ? picture(2, "new.png") : nextQuestion]);
    assert.equal(response.status, 200);
    assert.deepEqual(f.puts(), current ? [1, 2] : [1]);
    assert.deepEqual(f.counts(), [current ? 2 : 1, 1, 1, 1, 0]);
    const payload = f.payloads("/message")[0];
    assert.equal(Object.hasOwn(payload, "files"), current);
    if (current) assert.deepEqual(payload.files.map(file => file.name), ["new.png"]);
  });
}

for (const missing of ["probe", "send"]) {
  test(`附件续聊：${missing} 确认线程缺失后重建，保留原顺序和本轮已上传编号`, async t => {
    const f = await attachmentTurns(t, { missing });
    assert.equal((await f.send([picture(1)])).status, 200);
    f.expire();
    const result = await f.send([picture(1), reply, picture(2, "new.png"), picture(2, "copy.png")]);
    assert.equal(result.status, 200);
    const rebuilt = f.payloads("/jams")[1].files;
    assert.deepEqual(rebuilt.map(file => file.name), ["old.png", "new.png", "copy.png"]);
    assert.equal(rebuilt[1].fileId, rebuilt[2].fileId);
    assert.notEqual(rebuilt[0].fileId, rebuilt[1].fileId);
    if (missing === "send") {
      assert.deepEqual(f.payloads("/message")[0].files, rebuilt.slice(1));
      assert.deepEqual(f.puts(), [1, 2, 1]);
      assert.deepEqual(f.counts(), [3, 2, 1, 1, 0]);
    } else {
      assert.deepEqual(f.puts(), [1, 1, 2]);
      assert.deepEqual(f.counts(), [2, 2, 0, 1, 0]);
    }
  });
}

test("附件续聊：拒绝历史改写不上传，恢复前缀后仍可使用原线程", async t => {
  const f = await attachmentTurns(t);
  assert.equal((await f.send([picture(1)])).status, 200);
  f.expire();
  const conflict = await f.send([picture(3, "changed.png"), reply, picture(2, "new.png")]);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.headers.get("x-should-retry"), "false");
  assert.equal((await conflict.json()).error.retryable, false);
  assert.deepEqual(f.counts(), [1, 1, 0, 0, 0]);
  assert.equal((await f.send([picture(1), reply, nextQuestion])).status, 200);
  assert.deepEqual(f.puts(), [1]);
  assert.deepEqual(f.counts(), [1, 1, 1, 1, 0]);
});

test("附件续聊：Responses 无效引用不上传，完整前缀和纯增量保留本轮附件", async t => {
  const f = await attachmentTurns(t, { responses: true });
  const first = await f.send([picture(1)]);
  const previous_response_id = (await first.json()).id;
  assert.ok(previous_response_id);
  f.expire();
  assert.equal((await f.send([picture(4)], { previous_response_id: "resp_unknown" })).status, 400);
  const second = await f.send([picture(1), reply, picture(2, "new.png")], { previous_response_id });
  assert.equal(second.status, 200);
  assert.equal((await f.send([picture(3, "last.png")], { previous_response_id })).status, 400);
  assert.deepEqual(f.puts(), [1, 2]);
  assert.equal((await f.send([picture(3, "last.png")], { previous_response_id: (await second.json()).id })).status, 200);
  assert.deepEqual(f.puts(), [1, 2, 3]);
  assert.deepEqual(f.payloads("/message").map(p => p.files.map(file => file.name)), [["new.png"], ["last.png"]]);
  assert.deepEqual(f.counts(), [3, 1, 2, 1, 0]);
});

test("附件续聊：过期会话连续两次等待人工确认，均不上传、不投递", async t => {
  const f = await attachmentTurns(t, { probe: () => jsonResponse({
    shape: "detail", type: "records", records: [{ id: "jam_1", status: "waiting", ask: { kind: "desktop" } }],
  }) });
  assert.equal((await f.send([picture(1)])).status, 200);
  f.expire();
  for (let attempt = 0; attempt < 2; attempt++)
    assert.equal((await f.send([picture(1), reply, picture(2, "new.png")])).status, 503);
  assert.deepEqual(f.puts(), [1]);
  assert.deepEqual(f.counts(), [1, 1, 0, 2, 0]);
});

for (const [status, tag] of [[403, "capy/MissingPermission"], [502, "capy/MissingFile"], [404, "capy/ModelNotFound"]]) {
  test(`附件续聊：发送返回 ${tag} 不补传历史或重建线程`, async t => {
    const f = await attachmentTurns(t, { message: () => jsonResponse({ _tag: tag }, status) });
    assert.equal((await f.send([picture(1)])).status, 200);
    f.expire();
    const failed = await f.send([picture(1), reply, nextQuestion]);
    assert.equal(failed.ok, false);
    assert.deepEqual(f.puts(), [1]);
    assert.deepEqual(f.counts(), [1, 1, 1, 1, 0]);
  });
}

for (const responses of [false, true]) {
  test(`附件续聊：${responses ? "Responses" : "Chat"} 流前上传失败返回 HTTP 错误，重试正常结束`, async t => {
    let reject = true;
    const f = await attachmentTurns(t, { responses, stream: true, put: () => {
      if (reject) { reject = false; return new Response("", { status: 500 }); }
      return new Response("");
    } });
    const bad = await f.send([picture(1)]);
    assert.equal(bad.status, 502);
    assert.match((await bad.json()).error.message, /附件上传失败/);
    assert.deepEqual(f.counts(), [1, 0, 0, 0, 0]);
    const good = await f.send([picture(1)]);
    assert.equal(good.status, 200);
    const text = await good.text();
    assert.match(text, responses ? /event: response\.completed/ : /data: \[DONE\]/);
    assert.doesNotMatch(text, /attachments-ready|response\.failed|"error":\{/);
    assert.deepEqual(f.counts(), [2, 1, 0, 0, 0]);
  });
}

for (const cancel of [false, true]) {
  test(`附件续聊：本轮上传${cancel ? "取消" : "失败"}不改写历史，重试不多探测或中断`, { timeout: 4000 }, async t => {
    const entered = Promise.withResolvers();
    const controller = new AbortController();
    let stop = true;
    const f = await attachmentTurns(t, { put: async ({ body, signal }) => {
      if (body[0] !== 2 || !stop) return new Response("");
      stop = false;
      entered.resolve();
      if (cancel) {
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        signal.throwIfAborted();
      }
      throw new Error("ECONNRESET");
    } });
    assert.equal((await f.send([picture(1)])).status, 200);
    const input = [picture(1), reply, picture(2, "new.png")];
    const pending = f.send(input, {}, controller.signal);
    await entered.promise;
    if (cancel) controller.abort();
    assert.equal((await pending).status, cancel ? 499 : 502);
    assert.deepEqual(f.counts(), [2, 1, 0, 0, 0]);
    assert.equal((await f.send(input)).status, 200);
    assert.deepEqual(f.puts(), [1, 2, 2]);
    assert.deepEqual(f.counts(), [3, 1, 1, 0, 0]);
    assert.deepEqual(f.payloads("/message")[0].files.map(file => file.name), ["new.png"]);
  });
}

test("附件续聊：发送时线程缺失，历史补传失败不能创建残缺线程，重试复用已确认编号", async t => {
  let oldPuts = 0;
  const f = await attachmentTurns(t, { missing: "send", put: ({ body }) => {
    if (body[0] === 1 && ++oldPuts === 2) return new Response("", { status: 500 });
    return new Response("");
  } });
  assert.equal((await f.send([picture(1)])).status, 200);
  f.expire();
  const input = [picture(1), reply, picture(2, "new.png")];
  assert.equal((await f.send(input)).status, 502);
  assert.deepEqual(f.counts(), [3, 1, 1, 1, 0]);
  assert.equal((await f.send(input)).status, 200);
  assert.deepEqual(f.puts(), [1, 2, 1, 1]);
  assert.deepEqual(f.counts(), [4, 2, 1, 1, 0]);
  assert.deepEqual(f.payloads("/jams")[1].files.map(file => file.fileId), ["file_4", "file_2"]);
});

test("附件续聊：文字续聊发送时发现线程缺失，补回全部历史文件及媒体类型", async t => {
  const f = await attachmentTurns(t, { missing: "send" });
  const first = picture(1);
  first.content.push({ type: "file", file: { filename: "doc.pdf", file_data: "data:application/pdf;base64,Ag==" } });
  assert.equal((await f.send([first])).status, 200);
  f.expire();
  assert.equal((await f.send([first, reply, nextQuestion])).status, 200);
  assert.equal(Object.hasOwn(f.payloads("/message")[0], "files"), false);
  assert.deepEqual(f.payloads("/jams")[1].files.map(({ name, mediaType }) => [name, mediaType]),
    [["old.png", "image/png"], ["doc.pdf", "application/pdf"]]);
  assert.deepEqual(f.counts(), [2, 2, 1, 1, 0]);
  assert.deepEqual(f.puts(), [1, 2, 1, 2]);
});

test("附件续聊：用户主动重发相同内容时保留本轮文件名，补传时复用相同编号", async t => {
  const f = await attachmentTurns(t, { missing: "send" });
  assert.equal((await f.send([picture(1)])).status, 200);
  f.expire();
  assert.equal((await f.send([picture(1), reply, picture(1, "again.png")])).status, 200);
  assert.deepEqual(f.payloads("/message")[0].files.map(file => file.name), ["again.png"]);
  assert.deepEqual(f.payloads("/jams")[1].files.map(file => [file.name, file.fileId]),
    [["old.png", "file_2"], ["again.png", "file_2"]]);
  assert.deepEqual(f.puts(), [1, 1]);
  assert.deepEqual(f.counts(), [2, 2, 1, 1, 0]);
});

test("附件续聊：流开始后补传失败只发错误，释放占位锁供完整重试", async t => {
  let oldPuts = 0;
  const f = await attachmentTurns(t, { missing: "send", stream: true, put: ({ body }) =>
    new Response("", { status: body[0] === 1 && ++oldPuts === 2 ? 500 : 200 }) });
  assert.match(await (await f.send([picture(1)])).text(), /data: \[DONE\]/);
  f.expire();
  const input = [picture(1), reply, picture(2, "new.png")];
  const failed = await f.send(input);
  assert.match(failed.headers.get("content-type"), /text\/event-stream/);
  const content = await failed.text();
  const frames = content.trim().split(/\r?\n\r?\n/u);
  assert.equal(frames.length, 2);
  assert.match(JSON.parse(frames[0].slice(6)).error.message, /附件上传失败/);
  assert.equal(frames[1], "data: [DONE]");
  assert.doesNotMatch(content, /"finish_reason"|"choices"/);
  assert.deepEqual(f.counts(), [3, 1, 1, 1, 0]);
  const retry = await f.send(input);
  assert.match(await retry.text(), /data: \[DONE\]/);
  assert.deepEqual(f.counts(), [4, 2, 1, 1, 0]);
});

async function replayUploads(put, run) {
  const { fetchImpl, calls } = makeFetch(put);
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const plugin = await CapyAuthPlugin({}, { realtime: false, prewarmDevice: false, deviceId: "device_1", proxy: false });
    const loader = await plugin.auth.loader(async () => authRecord(), { id: "capy" });
    const send = (values, signal) => loader.fetch("https://api.capy.ai/api/v1/chat/completions", {
      method: "POST", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-fable-5",
        messages: values.map(([byte, name]) => ({ role: "user", content: [{
          type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from([byte]).toString("base64")}` }, name,
        }] })),
      }),
    });
    await run(send, calls);
  } finally { globalThis.fetch = original; }
}

for (const failure of ["http", "reset", "late-success"]) {
  test(`附件分批确认：${failure} 后仅补传未确认文件`, async () => {
    const puts = [];
    const failing = Promise.withResolvers();
    await replayUploads(async ({ body }) => {
      puts.push(body[0]);
      if (body[0] === 1 && failure === "late-success") {
        await failing.promise;
        await new Promise(resolve => setImmediate(resolve));
      }
      if (body[0] === 2 && puts.filter(b => b === 2).length === 1) {
        failing.resolve();
        if (failure === "reset") throw new Error("ECONNRESET");
        return new Response("", { status: 500 });
      }
      return new Response("");
    }, async (send, calls) => {
      const files = [[1, "first.png"], [2, "second.png"]];
      const failed = await send(files);
      assert.equal(failed.status, 502);
      if (failure === "reset") assert.match((await failed.json()).error.message, /结果未知/);
      assert.equal(calls.filter(c => c.url.endsWith("/jams")).length, 0);
      assert.equal((await send(files)).status, 200);
      assert.deepEqual(puts, [1, 2, 2]);
      assert.deepEqual(calls.filter(c => c.url.endsWith("/files")).map(c => JSON.parse(c.init.body).files.length), [2, 1]);
    });
  });
}

test("上传去重：批内重复与缓存命中保留每条消息的文件名和顺序", async () => {
  const puts = [];
  await replayUploads(async ({ body }) => { puts.push(body[0]); return new Response(""); }, async (send, calls) => {
    assert.equal((await send([[1, "a.png"], [2, "b.png"], [1, "c.png"]])).status, 200);
    assert.equal((await send([[2, "d.png"]])).status, 200);
    assert.deepEqual(puts, [1, 2]);
    const batches = calls.filter(c => c.url.endsWith("/jams")).map(c => JSON.parse(c.init.body).files);
    assert.deepEqual(batches.flat().map(f => f.name), ["a.png", "b.png", "c.png", "d.png"]);
    assert.deepEqual(batches.flat().map(f => f.fileId), ["file_1", "file_2", "file_1", "file_2"]);
  });
});

for (const cancel of [false, true]) {
  test(`并发上传：相同内容只 PUT 一次，首位取消=${cancel} 不影响另一请求`, { timeout: 3000 }, async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const controller = new AbortController();
    let count = 0;
    await replayUploads(async ({ signal }) => {
      count++;
      entered.resolve();
      await release.promise;
      signal.throwIfAborted();
      return new Response("");
    }, async send => {
      const first = send([[1, "a.png"]], controller.signal);
      await entered.promise;
      const second = send([[1, "b.png"]]);
      await new Promise(resolve => setImmediate(resolve));
      if (cancel) controller.abort();
      release.resolve();
      assert.equal((await second).status, 200);
      assert.equal((await first).status, cancel ? 499 : 200);
      assert.equal(count, 1);
    });
  });
}

test("上传登记：等待同批成功文件的另一请求不继承其他文件的失败", async () => {
  const uploads = new AttachmentUploads(Date);
  const files = ["a", "b"].map(name => ({ name, sha256: name, bytes: Buffer.from([1]) }));
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let sends = 0;
  const send = async (_, signal, confirm) => {
    sends++;
    await ready.promise;
    confirm(1, { fileId: "file_b" });
    await finish.promise;
    throw new Error("first failed");
  };
  const both = uploads.upload("demo", files, undefined, send);
  const second = uploads.upload("demo", [files[1]], undefined, send);
  ready.resolve();
  try {
    assert.equal((await second)[0].file.fileId, "file_b");
    assert.equal(sends, 1);
  } finally { finish.resolve(); }
  await assert.rejects(both, /first failed/);
});

test("上传登记：同摘要按账号隔离，重用时取本条消息的名称、媒体类型、下标，过期后重传", async () => {
  let now = 0;
  const uploads = new AttachmentUploads({ now: () => now });
  const attachment = { name: "a.png", messageIndex: 2, mediaType: "image/png", bytes: Buffer.from([1]), sha256: "one" };
  let sent = 0;
  const send = async () => [{ fileId: `file_${++sent}` }];
  const [a, b] = await Promise.all(["a", "b"].map(account => uploads.upload(account, [attachment], undefined, send)));
  assert.notEqual(a[0].file.fileId, b[0].file.fileId);
  const other = { ...attachment, name: "b.bin", messageIndex: 8, mediaType: "application/octet-stream" };
  assert.deepEqual(await uploads.upload("a", [other], undefined, send), [
    { messageIndex: 8, file: { fileId: a[0].file.fileId, name: other.name, mediaType: other.mediaType, sizeBytes: 1 } },
  ]);
  now = 30 * 60_000;
  await uploads.upload("a", [attachment], undefined, send);
  assert.equal(sent, 3);
});

test("上传登记：最后一个等待者取消会结束网络请求，不缓存未确认结果", async () => {
  const uploads = new AttachmentUploads(Date);
  const attachment = { name: "demo", sha256: "two", bytes: Buffer.from([1]) };
  const controller = new AbortController();
  let aborted = 0;
  const result = uploads.upload("a", [attachment], controller.signal, async (_, signal) => {
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    aborted++;
    signal.throwIfAborted();
  });
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(aborted, 1);
  const retry = await uploads.upload("a", [attachment], undefined, async () => [{ fileId: "confirmed" }]);
  assert.equal(retry[0].file.fileId, "confirmed");
});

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
