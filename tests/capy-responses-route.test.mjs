import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CapyAuthPlugin } from "../index.mjs";
import { RealtimeClient } from "../src/capy/adapters/capy/realtime-client.mjs";
import { ConsoleLogger } from "../src/capy/adapters/platform/console-logger.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { DeviceUseCase } from "../src/capy/application/device.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { adsNotLoadedError } from "../src/capy/domain/errors.mjs";

process.env.MAGPIE_CAPY_THREAD_PERSIST = "0";
// 离线测试：模型目录只来自实时接口，用隔离的状态目录放一份实时快照夹具。
const STATE_DIR = mkdtempSync(path.join(os.tmpdir(), "capy-responses-state-"));
process.env.MAGPIE_CAPY_STATE_DIR = STATE_DIR;
mkdirSync(STATE_DIR, { recursive: true });
writeFileSync(path.join(STATE_DIR, "model-catalog.json"), JSON.stringify({
  version: 1,
  savedAt: "2026-12-26T00:00:00.000Z",
  models: [
    {
      id: "anthropic/claude-fable-5", name: "Claude Fable 5", vendor: "anthropic", free: false,
      contextLimit: 200000, outputLimit: 64000, reasoningModes: ["low", "medium", "high"],
      capabilities: { text: true, image: false, pdf: false, attachment: false, tools: true },
    },
  ],
}));

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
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
      v: 1,
      clientJwt: "client-jwt",
      sessionId: "sess_1",
      orgId: "org_1",
      userId: "user_1",
      clientId: "0123456789abcdef0123456789abcdef",
    }),
    accountId: "tester",
    uid: "user_1",
    metadata: {
      orgId: "org_1",
      userId: "user_1",
      clientId: "0123456789abcdef0123456789abcdef",
      source: "cookie",
    },
  };
}

function makeFetch({ assistantText = "你好", contextUsage, jamStatus = "running", echoJamId = false } = {}) {
  const calls = [];
  const sse = [
    "event: assistant",
    `data: ${JSON.stringify({ callId: "c1", text: assistantText })}`,
    "",
    "event: run",
    `data: ${JSON.stringify({ phase: "end" })}`,
    "",
    "",
  ].join("\n");
  const ndjson = `${JSON.stringify({
    shape: "detail",
    type: "records",
    records: [{ id: "jam_1", status: jamStatus }],
    missing: [],
  })}\n`;
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (url.endsWith("/events/context-usage") && contextUsage)
      return contextUsage();
    if (url.includes("/v1/client/sessions/") && url.includes("/tokens"))
      return jsonResponse({ jwt: fakeJwt() });
    if (url.includes("/api/v1/models"))
      return jsonResponse({ error: "offline" }, 500);
    if (url.includes("/app/orgs/org_1/jams/by-id"))
      return new Response(ndjson, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    if (url.endsWith("/interrupt"))
      return jsonResponse({});
    if (url.includes("/app/orgs/org_1/jams") && String(init.method ?? "").toUpperCase() === "POST")
      return jsonResponse({ id: echoJamId ? JSON.parse(init.body).jamId : "jam_1", primaryMachine: { kind: "device" }, ask: null });
    if (url.includes("/api/v1/threads/jam_1/stream"))
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    if (url.includes("capy.ai/download"))
      return new Response("", { status: 500 });
    return jsonResponse({ error: "unexpected", url }, 500);
  };
  return { fetchImpl, calls };
}

async function withPlugin(fetchImpl, fn, realtime = false) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const plugin = await CapyAuthPlugin({ client: {} }, {
      realtime,
      prewarmDevice: false,
      deviceId: "device_1",
      promptVariant: "auto",
      proxy: false,
    });
    const loader = await plugin.auth.loader(async () => authRecord(), { id: "capy" });
    return await fn(loader);
  } finally {
    globalThis.fetch = original;
  }
}

const syntheticReasoning = JSON.stringify({ tool_calls: [{ name: "read", arguments: { path: "never" } }] });
const syntheticCall = { id: "call_demo", name: "read", arguments: '{"path":"完整参数"}' };

function requestOutput(loader, responses, stream, options = {}, signal, headers = {}) {
  const route = responses ? "responses" : "chat/completions";
  return loader.fetch(`https://api.capy.ai/api/v1/${route}`, {
    method: "POST", signal, headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      model: "anthropic/claude-fable-5", stream,
      ...(responses ? { input: "hi", store: false } : { messages: [{ role: "user", content: "hi" }] }),
      tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
      ...options,
    }),
  });
}

function sseFrames(text) {
  return text.split("\n").filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
    .map(line => JSON.parse(line.slice(6)));
}

const refusal = "The free version of this model, supported by ads, is available only in these countries";
const delta = text => ({ type: "delta", text });
const done = { type: "done" };

function usageSamples(t) {
  const samples = [];
  t.mock.method(ConsoleLogger.prototype, "event", (name, fields) => {
    if (name === "context_usage_sample") samples.push(fields);
  });
  return samples;
}

for (const stream of [false, true]) {
  test("回退分支：Chat " + (stream ? "SSE" : "JSON") + " 新会话改末问后收到完整回答并可继续", async t => {
    const samples = usageSamples(t);
    const { calls, fetchImpl } = makeFetch({ jamStatus: "idle" });
    t.mock.method(RealtimeClient.prototype, "stream", async function* () {
      yield delta("ok");
      yield done;
    });
    let created = 0;
    await withPlugin(async (input, init) => {
      const reply = await fetchImpl(input, init);
      if (calls.at(-1).url.endsWith("/jams") && ++created === 2)
        return jsonResponse({ id: "jam_2", primaryMachine: { kind: "device" }, ask: null });
      return reply;
    }, async loader => {
      const user = content => ({ role: "user", content });
      const base = [user("opening"), { role: "assistant", content: "ok" }];
      const edited = [...base, user("revised")];
      for (const messages of [base.slice(0, 1), [...base, user("previous")], edited, [...edited, base[1], user("more")]]) {
        const reply = await requestOutput(loader, false, stream, { messages, conversation_id: "declared" });
        assert.equal(reply.status, 200);
        if (stream) {
          const frames = sseFrames(await reply.text());
          assert.equal(frames.filter(f => f.choices?.[0]?.finish_reason === "stop").length, 1);
          assert.equal(frames.some(f => f.error), false);
          assert.equal(frames.map(f => f.choices?.[0]?.delta?.content).join(""), "ok");
        } else assert.equal((await reply.json()).choices[0].message.content, "ok");
      }
    }, true);
    assert.equal(created, 2);
    assert.deepEqual(samples.map(s => s.historyKind), ["new", "matched", "rewind", "matched"]);
    assert.equal(calls.filter(c => c.url.includes("/jams/by-id")).length, 1);
    assert.equal(calls.filter(c => c.url.endsWith("/interrupt")).length, 0);
    assert.deepEqual(calls.filter(c => c.url.endsWith("/message")).map(c => JSON.parse(c.init.body).text), ["previous", "more"]);
  });
}

for (const [scenario, rewritten, after] of [
  ["前缀一致、占用不变", false, 930],
  ["历史缩短、占用不变", true, 930],
  ["前缀一致、占用上升", false, 960],
  ["前缀一致、占用下降", false, 380],
  ["前缀变化、占用上升", true, 960],
  ["前缀变化、占用下降", true, 380],
]) {
  test("用量对账：" + scenario + " 分别记录，保持发送和查询次数", async t => {
    const samples = usageSamples(t);
    const sequence = [730, 930, after];
    const { calls, fetchImpl } = makeFetch({ jamStatus: "idle", contextUsage: () =>
      jsonResponse({ usedTokens: sequence.shift(), windowTokens: 1000, compactAtTokens: 950 }) });
    t.mock.method(RealtimeClient.prototype, "stream", async function* () {
      yield delta("ok");
      yield done;
    });
    const previous = process.env.MAGPIE_CAPY_CONTEXT_WARN_RATIO;
    process.env.MAGPIE_CAPY_CONTEXT_WARN_RATIO = "0.8";
    t.after(() => {
      if (previous === undefined) delete process.env.MAGPIE_CAPY_CONTEXT_WARN_RATIO;
      else process.env.MAGPIE_CAPY_CONTEXT_WARN_RATIO = previous;
    });
    await withPlugin(fetchImpl, async loader => {
      const messages = [
        { role: "user", content: "hi" }, { role: "assistant", content: "earlier" }, { role: "user", content: "more" },
      ];
      for (const expected of [730, after]) {
        const reply = await requestOutput(loader, false, false, { messages, conversation_id: "sample" });
        assert.equal(reply.status, 200);
        assert.equal((await reply.json()).usage.prompt_tokens, expected);
        if (rewritten) messages.length = 0;
        messages.push({ role: "assistant", content: "ok" }, { role: "user", content: "next" });
      }
    }, true);
    assert.equal(calls.filter(c => c.url.endsWith("/jams")).length, 1);
    assert.equal(calls.filter(c => c.url.endsWith("/message")).length, 1);
    const sent = JSON.parse(calls.find(c => c.url.endsWith("/message")).init.body);
    assert.match(sent.text, /next/u);
    assert.doesNotMatch(sent.text, /earlier|more/u);
    assert.equal(calls.filter(c => c.url.endsWith("/interrupt")).length, 0);
    assert.equal(calls.filter(c => c.url.endsWith("/events/context-usage")).length, 3);
    assert.equal(calls.filter(c => c.url.includes("/jams/by-id")).length, Number(rewritten));
    assert.deepEqual(samples.map(s => s.historyKind), ["new", rewritten ? "reconciled" : "matched"]);
    assert.deepEqual([samples[1].beforeWindowTokens, samples[1].beforeCompactAtTokens], [1000, 950]);
    assert.deepEqual(samples.map(s => [s.preflight, s.reads, s.jamBefore, s.jamAfter, s.jamDelta]), [
      ["skipped", 1, null, 730, null], ["ok", 2, 930, after, after - 930],
    ]);
  });
}

test("续聊对账：只改写首问并保留答复时拒绝续发，不产生额外用量和探测请求", async t => {
  const samples = usageSamples(t);
  const { calls, fetchImpl } = makeFetch({ jamStatus: "idle", contextUsage: () => jsonResponse({ usedTokens: 730 }) });
  t.mock.method(RealtimeClient.prototype, "stream", async function* () {
    yield delta("ok");
    yield done;
  });
  await withPlugin(fetchImpl, async loader => {
    const messages = [{ role: "user", content: "hi" }];
    const send = () => requestOutput(loader, false, false, { messages, conversation_id: "sample" });
    assert.equal((await send()).status, 200);
    messages[0].content = "changed";
    messages.push({ role: "assistant", content: "ok" }, { role: "user", content: "next" });
    const result = await send();
    assert.equal(result.status, 409);
    assert.equal(result.headers.get("x-should-retry"), "false");
    assert.match((await result.json()).error.message, /改写/u);
  }, true);
  assert.equal(calls.filter(c => c.url.endsWith("/jams")).length, 1);
  assert.equal(calls.filter(c => c.url.endsWith("/events/context-usage")).length, 1);
  assert.equal(calls.filter(c => /\/(?:message|interrupt|jams\/by-id)$/u.test(c.url)).length, 0);
  assert.deepEqual(samples.map(s => s.historyKind), ["new"]);
});

for (const responses of [false, true]) {
  for (const stream of [false, true]) {
    test(`用量对账 ${responses ? "Responses" : "Chat"} ${stream ? "SSE" : "JSON"} 三种读数独立、只查一次`, async t => {
      const samples = usageSamples(t);
      const { fetchImpl, calls } = makeFetch({ contextUsage: () =>
        jsonResponse({ usedTokens: 850, windowTokens: 1000, compactAtTokens: 800, extra: "private-value" }) });
      t.mock.method(RealtimeClient.prototype, "stream", async function* () {
        yield { type: "usage", usage: { inputTokens: 900, outputTokens: 12, cacheReadTokens: 90, cacheWriteTokens: 4, reasoningTokens: 3 } };
        yield { type: "usage", usage: { inputTokens: 510, outputTokens: 6, cacheReadTokens: 40, cacheWriteTokens: 7, reasoningTokens: 2 } };
        yield delta("private-value");
        yield done;
      });
      await withPlugin(fetchImpl, async loader => {
        const reply = await requestOutput(loader, responses, stream);
        const result = stream ? sseFrames(await reply.text()).at(-1) : await reply.json();
        const usage = (stream && responses ? result.response : result).usage;
        assert.equal(usage[responses ? "input_tokens" : "prompt_tokens"], 850);
        assert.equal(usage[responses ? "output_tokens" : "completion_tokens"], 18);
        assert.equal(usage.total_tokens, 868);
        assert.equal(usage[responses ? "output_tokens_details" : "completion_tokens_details"].reasoning_tokens, 5);
        assert.deepEqual(usage[responses ? "input_tokens_details" : "prompt_tokens_details"], { cached_tokens: 40, cache_write_tokens: 11 });
      }, true);
      assert.equal(calls.filter(c => c.url.endsWith("/events/context-usage")).length, 1);
      assert.equal(samples.length, 1);
      const [s] = samples;
      assert.deepEqual([s.source, s.estimatedInput, s.realtimeInput, s.realtimeOutput, s.realtimeSamples], ["jam", 1, 510, 18, 2]);
      assert.deepEqual([s.preflight, s.terminal, s.reads, s.jamBefore, s.jamAfter, s.jamDelta], ["skipped", "ok", 1, null, 850, null]);
      assert.deepEqual([s.windowTokens, s.compactAtTokens], [1000, 800]);
      // 同一个合成阈值，不同来源会给出不同的越界结论。
      assert.deepEqual([s.estimatedInput, s.realtimeInput, s.jamAfter].map(n => n >= s.compactAtTokens), [false, false, true]);
      assert.doesNotMatch(JSON.stringify(samples), /private-value|jam_1|org_1|user_1|claude|https?:/u);
    });
  }
}

// 让插件经过真实的 RealtimeClient、ChatUseCase 和协议编码器，仅替换传输层。
function mockRealtimeSocket(t, events) {
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const subscriptions = [];
  globalThis.WebSocket = class extends EventTarget {
    readyState = 1;
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(data) {
      const frame = JSON.parse(data);
      if (frame.type !== "subscribe") return;
      const jamId = frame.scopes[0].slice(4);
      subscriptions.push(jamId);
      const emit = value => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
      queueMicrotask(() => {
        emit({ type: "subscribed" });
        for (const event of events) emit({ type: "delta", jamId, delta: { type: "llm-event", event } });
        emit({ type: "delta", jamId, delta: { type: "run-end", status: "done" } });
      });
    }
    close() { this.readyState = 3; }
  };
  return subscriptions;
}

for (const responses of [false, true]) {
  for (const stream of [false, true]) {
    test(`实时用量补缺：${responses ? "Responses" : "Chat"} ${stream ? "SSE" : "JSON"} 逐步回放后合计一次`, async t => {
      const samples = usageSamples(t);
      const subscriptions = mockRealtimeSocket(t, [
        { type: "step-finish", usage: { inputTokens: 270 } },
        { type: "finish", usage: { inputTokens: 270, outputTokens: 23, reasoningTokens: 7 } },
        { type: "start" },
        { type: "step-finish", usage: { inputTokens: 370, outputTokens: 5, cacheWriteTokens: 4 } },
        { type: "step-finish", usage: { inputTokens: 420, reasoningTokens: 2, cacheReadTokens: 12 } },
        { type: "finish", usage: { inputTokens: 790, outputTokens: 11, reasoningTokens: 3, cacheWriteTokens: 9, cacheReadTokens: 21 } },
        { type: "text-delta", text: "ok" },
      ]);
      const { fetchImpl, calls } = makeFetch({ contextUsage: () => jsonResponse({ usedTokens: null }) });
      await withPlugin(fetchImpl, async loader => {
        const reply = await requestOutput(loader, responses, stream, { tools: [] });
        assert.equal(reply.status, 200);
        const result = stream ? sseFrames(await reply.text()).at(-1) : await reply.json();
        const usage = (stream && responses ? result.response : result).usage;
        assert.equal(usage[responses ? "input_tokens" : "prompt_tokens"], 420);
        assert.equal(usage[responses ? "output_tokens" : "completion_tokens"], 34);
        assert.equal(usage.total_tokens, 454);
        assert.equal(usage[responses ? "output_tokens_details" : "completion_tokens_details"].reasoning_tokens, 10);
        assert.deepEqual(usage[responses ? "input_tokens_details" : "prompt_tokens_details"], { cached_tokens: 12, cache_write_tokens: 9 });
      }, true);
      assert.equal(subscriptions.length, 1);
      assert.equal(calls.filter(c => c.url.endsWith("/jams")).length, 1);
      assert.equal(calls.filter(c => c.url.endsWith("/events/context-usage")).length, 1);
      assert.equal(calls.filter(c => /\/(?:message|interrupt|jams\/by-id)$/u.test(c.url)).length, 0);
      assert.deepEqual(samples.map(s => [s.source, s.reads, s.realtimeInput, s.realtimeOutput, s.realtimeSamples]),
        [["realtime", 1, 420, 34, 5]]);
    });
  }
}

for (const [name, used, realtime, source, expected, terminal] of [
  ["缺字段", undefined, 22, "realtime", 22, "missing"],
  ["空值", null, 23, "realtime", 23, "missing"],
  ["空字符串", " ", 24, "realtime", 24, "missing"],
  ["布尔值", false, 25, "realtime", 25, "missing"],
  ["负数", -1, 0, "realtime", 0, "missing"],
  ["小数", 2.5, 14, "realtime", 14, "missing"],
  ["空数组", [], 15, "realtime", 15, "missing"],
  ["超出安全整数", Number.MAX_SAFE_INTEGER + 1, 16, "realtime", 16, "missing"],
  ["数字字符串", "15", 11, "jam", 15, "ok"],
  ["真实零值", 0, 11, "jam", 0, "ok"],
  ["无法读取", "error", undefined, "estimate", 1, "error"],
  ["无实时输入", undefined, undefined, "estimate", 1, "missing"],
]) {
  test(`用量对账：${name} 保持回退顺序和读取上限`, async t => {
    const samples = usageSamples(t);
    const { fetchImpl, calls } = makeFetch({ contextUsage: () => used === "error"
      ? jsonResponse({ error: "private-value" }, 500) : jsonResponse({ usedTokens: used }) });
    t.mock.method(RealtimeClient.prototype, "stream", async function* () {
      if (realtime !== undefined) yield { type: "usage", usage: { inputTokens: realtime } };
      yield delta("ok");
      yield done;
    });
    await withPlugin(fetchImpl, async loader => {
      const result = await (await requestOutput(loader, false, false)).json();
      assert.equal(result.usage.prompt_tokens, expected);
    }, true);
    assert.equal(calls.filter(c => c.url.endsWith("/events/context-usage")).length, 1);
    assert.equal(samples.length, 1);
    const [s] = samples;
    assert.deepEqual([s.source, s.terminal, s.reads, s.realtimeInput, s.jamAfter],
      [source, terminal, 1, realtime ?? null, source === "jam" ? expected : null]);
    assert.doesNotMatch(JSON.stringify(s), /private-value/u);
  });
}

test("用量对账：工具交付只结算一次，缺少线程时不查用量", async t => {
  const samples = usageSamples(t);
  const { fetchImpl, calls } = makeFetch();
  t.mock.method(ChatUseCase.prototype, "stream", async function* () {
    yield { type: "tool", calls: [syntheticCall] };
    yield done;
  });
  await withPlugin(fetchImpl, async loader => {
    const result = await (await requestOutput(loader, true, false)).json();
    assert.equal(result.usage.input_tokens, 1);
  }, true);
  assert.equal(calls.filter(c => c.url.endsWith("/events/context-usage")).length, 0);
  assert.deepEqual(samples.map(s => [s.boundary, s.terminal, s.reads]), [["tool", "skipped", 0]]);
});

test("用量对账：失败没有成功终态、没有额外查询", async t => {
  const samples = usageSamples(t);
  const { fetchImpl, calls } = makeFetch();
  t.mock.method(RealtimeClient.prototype, "stream", async function* () {
    yield { type: "reasoning", text: "private-value" };
    yield done;
  });
  await withPlugin(fetchImpl, async loader => {
    const result = await requestOutput(loader, false, false);
    assert.ok(result.status >= 400);
  }, true);
  assert.equal(calls.filter(c => c.url.endsWith("/events/context-usage")).length, 0);
  assert.equal(samples.length, 0);
});
const envelope = JSON.stringify({ tool_calls: [{ name: "message_user", arguments: { state: "final", text: "答案" } }] });
const cases = [
  { name: "纯推理", events: [done], error: "upstream_error", status: 502 },
  { name: "推理后断流", events: [], error: "upstream_error", status: 502 },
  { name: "正文中断", events: [delta("半句")], text: "半句", error: "upstream_unavailable", status: 503 },
  { name: "地区拒绝", events: [delta(refusal.slice(0, 9)), delta(refusal.slice(9)), done], error: "region_unsupported", status: 403 },
  { name: "广告限制", events: [{ type: "error", error: adsNotLoadedError() }], error: "ads_not_loaded", status: 403 },
  { name: "正文去重", events: [delta("答"), delta(envelope.slice(0, 5)), delta(envelope.slice(5)), done], text: "答案" },
  { name: "长度上限", events: [delta("答案很长"), done], text: "答案", length: true },
  { name: "正文和工具", events: [delta("读"), { type: "tool", calls: [syntheticCall] }], text: "读", tool: true },
  { name: "直接工具", events: [{ type: "tool", calls: [syntheticCall] }], tool: true },
];

for (const responses of [false, true]) {
  for (const stream of [false, true]) {
    if (!responses) {
      test(`Chat ${stream ? "SSE" : "JSON"} 跨片 stop 不截断推理、不交付迟到正文`, async t => {
        const { fetchImpl } = makeFetch();
        t.mock.method(RealtimeClient.prototype, "stream", async function* () {
          yield { type: "reasoning", text: "END" };
          yield delta("答案E");
          yield delta("ND不交付");
          yield done;
        });
        await withPlugin(fetchImpl, async loader => {
          const reply = await requestOutput(loader, false, stream, { stop: ["END"] });
          const raw = await reply.text();
          const choices = stream ? sseFrames(raw).flatMap(f => f.choices ?? []) : JSON.parse(raw).choices;
          const messages = choices.map(c => c.delta ?? c.message);
          assert.equal(messages.map(m => m.reasoning_content).join(""), "END");
          assert.equal(messages.map(m => m.content).join(""), "答案");
          assert.deepEqual(choices.map(c => c.finish_reason).filter(Boolean), ["stop"]);
        }, true);
      });
    }
    for (const sample of cases) {
      test(`协议回放 ${responses ? "Responses" : "Chat"} ${stream ? "SSE" : "JSON"} ${sample.name}`, async (t) => {
        const { fetchImpl, calls } = makeFetch();
        let closed = 0;
        // 工具用例从业务层交付点注入已分配 ID 的调用，其余从实时层进入完整会话流程。
        t.mock.method(sample.tool ? ChatUseCase.prototype : RealtimeClient.prototype, "stream", async function* () {
          try {
            yield { type: "reasoning", text: syntheticReasoning };
            yield* sample.events;
          } finally { closed++; }
        });
        await withPlugin(fetchImpl, async loader => {
          const options = sample.length || sample.tool ? { [responses ? "max_output_tokens" : "max_tokens"]: 2 } : {};
          const reply = await requestOutput(loader, responses, stream, options);
          assert.equal(reply.status, stream ? 200 : sample.status ?? 200);
          const raw = await reply.text();
          const frames = stream ? sseFrames(raw) : [];
          const body = stream ? frames.at(-1) : JSON.parse(raw);
          if (stream) {
            if (responses) {
              assert.equal(frames.filter(f => /^response\.(completed|incomplete|failed)$/u.test(f.type)).length, 1);
              assert.equal(body.type, sample.error ? "response.failed" : sample.length ? "response.incomplete" : "response.completed");
              assert.equal(frames.filter(f => f.type === "response.reasoning_summary_text.delta").map(f => f.delta).join(""), syntheticReasoning);
              assert.equal(frames.filter(f => f.type === "response.output_text.delta").map(f => f.delta).join(""), sample.text ?? "");
              assert.equal(frames.filter(f => f.type === "response.function_call_arguments.done").length, sample.tool ? 1 : 0);
            } else {
              assert.equal(raw.split("data: [DONE]").length, 2);
              const choices = frames.flatMap(f => f.choices ?? []);
              assert.equal(choices.map(c => c.delta.reasoning_content).join(""), syntheticReasoning);
              assert.equal(choices.map(c => c.delta.content).join(""), sample.text ?? "");
              assert.deepEqual(choices.map(c => c.finish_reason).filter(Boolean), sample.error ? [] : [sample.tool ? "tool_calls" : sample.length ? "length" : "stop"]);
            }
          }
          if (sample.error) {
            const error = stream && responses ? body.response.error : body.error;
            assert.equal(error.code, sample.error);
            assert.doesNotMatch(error.message, /never/);
            if (sample.status === 502) assert.match(error.message, /未收到最终答复/);
            if (!stream) assert.doesNotMatch(raw, /never|半句/);
            return;
          }
          if (responses) {
            const result = stream ? body.response : body;
            assert.equal(result.status, sample.length ? "incomplete" : "completed");
            if (sample.length) assert.equal(result.incomplete_details.reason, "max_output_tokens");
            assert.equal(result.output.find(item => item.type === "reasoning")?.summary[0].text, syntheticReasoning);
            assert.equal(result.output.find(item => item.type === "message")?.content[0].text ?? "", sample.text ?? "");
            const tools = result.output.filter(item => item.type === "function_call");
            assert.deepEqual(tools.map(item => [item.call_id, item.name, item.arguments]), sample.tool ? [[syntheticCall.id, syntheticCall.name, syntheticCall.arguments]] : []);
          } else {
            const message = stream ? frames.flatMap(f => f.choices ?? []).find(c => c.delta.tool_calls)?.delta : body.choices[0].message;
            if (!stream) {
              assert.equal(message.reasoning_content, syntheticReasoning);
              assert.equal(message.content ?? "", sample.text ?? "");
              assert.equal(body.choices[0].finish_reason, sample.tool ? "tool_calls" : sample.length ? "length" : "stop");
            }
            assert.deepEqual((message?.tool_calls ?? []).map(c => [c.id, c.function.name, c.function.arguments]), sample.tool ? [[syntheticCall.id, syntheticCall.name, syntheticCall.arguments]] : []);
          }
        }, true);
        // SSE 编码器关闭响应体后异步 return，等当前事件循环的清理链结束。
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(closed, 1);
        assert.equal(calls.filter(c => c.url.endsWith("/jams")).length, sample.tool ? 0 : 1);
        assert.equal(calls.some(c => c.url.includes("/stream") || c.url.endsWith("/message")), false);
      });
    }
  }
}

for (const responses of [false, true]) {
  for (const mode of ["reader", "signal", "json"]) {
    test(`取消回放 ${responses ? "Responses" : "Chat"} ${mode} 唤醒等待、只中断一次`, { timeout: 3000 }, async t => {
      const { fetchImpl, calls } = makeFetch();
      const controller = new AbortController();
      const waiting = Promise.withResolvers();
      const resume = Promise.withResolvers();
      let closed = 0;
      t.mock.method(RealtimeClient.prototype, "stream", async function* ({ signal }) {
        try {
          yield { type: "reasoning", text: "片段" };
          signal.addEventListener("abort", resume.resolve, { once: true });
          waiting.resolve();
          await resume.promise;
          if (signal.aborted) throw new DOMException("Aborted", "AbortError");
          yield delta("迟到");
          yield done;
        } finally { closed++; }
      });
      await withPlugin(fetchImpl, async loader => {
        const reply = requestOutput(loader, responses, mode !== "json", { max_output_tokens: 12, max_tokens: 12 }, controller.signal);
        const reader = mode === "reader" ? (await reply).body.getReader() : null;
        const consumed = reader ? null : reply.then(async response => ({ status: response.status, text: await response.text() }));
        if (reader) await reader.read();
        await waiting.promise;
        const stopped = reader ? reader.cancel() : controller.abort();
        // 旧实现不会唤醒工具队列。放行模拟源保证失败时测试本身也能退出。
        await new Promise(resolve => setImmediate(resolve));
        const woke = closed;
        resume.resolve();
        await stopped;
        const result = await consumed;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(woke, 1);
        assert.equal(closed, 1);
        if (mode === "signal") {
          assert.doesNotMatch(result.text, /迟到|response\.completed|"finish_reason":"stop"/u);
          assert.match(result.text, responses ? /response\.failed/u : /"error"/u);
        }
        if (mode === "json") assert.equal(result.status, 499);
        assert.equal(calls.filter(c => c.url.endsWith("/interrupt")).length, 1);
        assert.equal(calls.filter(c => c.url.endsWith("/jams")).length, 1);
      }, true);
    });
  }
}

test("/responses：非流式返回 Responses 对象，走 createJam + 公共 SSE", async () => {
  const { fetchImpl, calls } = makeFetch({ assistantText: "你好" });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-fable-5", input: "hi" }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.object, "response");
    assert.equal(body.status, "completed");
    assert.equal(body.model, "anthropic/claude-fable-5");
    assert.equal(body.output.length, 1);
    assert.equal(body.output[0].type, "message");
    assert.equal(body.output[0].content[0].text, "你好");
    assert.ok(body.usage.total_tokens > 0);
  });
  assert.equal(calls.some((call) => call.url.endsWith("/app/orgs/org_1/jams")), true);
  assert.equal(calls.some((call) => call.url.includes("/message")), false);
});

test("/responses：stream=true 返回 Responses SSE 事件", async () => {
  const { fetchImpl } = makeFetch({ assistantText: "流式" });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-fable-5", input: "hi", stream: true }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/u);
    const text = await response.text();
    assert.match(text, /event: response\.created/u);
    assert.match(text, /event: response\.output_text\.delta/u);
    assert.match(text, /event: response\.completed/u);
    assert.match(text, /流式/u);
  });
});

test("/responses：工具调用返回 function_call 输出项", async () => {
  const toolText = JSON.stringify({ tool_calls: [{ name: "weather", arguments: { city: "x" } }] });
  const { fetchImpl } = makeFetch({ assistantText: toolText });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-fable-5",
        input: "weather?",
        tools: [{ type: "function", name: "weather", parameters: { type: "object" } }],
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.output.length, 2);
    assert.equal(body.output[0].type, "message");
    assert.equal(body.output[1].type, "function_call");
    assert.equal(body.output[1].name, "weather");
    assert.equal(body.output[1].arguments, "{\"city\":\"x\"}");
  });
});

test("/responses：stream=true 工具调用返回 function_call 事件", async () => {
  const toolText = JSON.stringify({ tool_calls: [{ name: "weather", arguments: { city: "x" } }] });
  const { fetchImpl } = makeFetch({ assistantText: toolText });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-fable-5",
        input: "weather?",
        stream: true,
        tools: [{ type: "function", name: "weather", parameters: { type: "object" } }],
      }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /event: response\.function_call_arguments\.delta/u);
    assert.match(text, /event: response\.completed/u);
    assert.match(text, /"type":"function_call"/u);
    assert.match(text, /"name":"weather"/u);
  });
});

test("/responses：正文后的 message_user 信封不会出现在输出里", async () => {
  const envelope = JSON.stringify({ tool_calls: [{ name: "message_user", arguments: { state: "final", text: "答案" } }] });
  const { fetchImpl } = makeFetch({ assistantText: `答案${envelope}` });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-fable-5", input: "hi", stream: true }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /答案/u);
    assert.doesNotMatch(text, /tool_calls/u);
    assert.doesNotMatch(text, /message_user/u);
  });
});

test("/responses：请求历史里的 message_user 信封在发给 Capy 前被清洗", async () => {
  const envelope = JSON.stringify({ tool_calls: [{ name: "message_user", arguments: { state: "final", text: "旧答案" } }] });
  const { fetchImpl, calls } = makeFetch({ assistantText: "新答案" });
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-fable-5",
        input: [
          { role: "assistant", content: `旧答案${envelope}` },
          { role: "user", content: "继续" },
        ],
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
  });
  const create = calls.find((call) => call.url.endsWith("/app/orgs/org_1/jams") && String(call.init.method ?? "").toUpperCase() === "POST");
  assert.ok(create);
  const payload = JSON.parse(create.init.body);
  assert.match(payload.message, /旧答案/u);
  assert.doesNotMatch(payload.message, /message_user/u);
  assert.doesNotMatch(payload.message, /tool_calls/u);
});

function mockHeldRead(t) {
  let chat;
  const register = ChatUseCase.prototype.registerBridgeContext;
  t.mock.method(ChatUseCase.prototype, "registerBridgeContext", function (...args) {
    chat = this;
    return register.apply(this, args);
  });
  const create = t.mock.method(CapyAppClient.prototype, "createJam", async (_session, _org, { jamId }) => {
    const hub = chat.options.toolBridge;
    t.after(() => hub.unregister(jamId));
    assert.ok(hub.hold(jamId, { invocationId: "inv_read", handler: "read", params: { path: "sample.txt" }, respond() {} }).held);
    return { id: jamId, primaryMachine: { kind: "device" }, ask: null };
  });
  const subscribe = t.mock.method(RealtimeClient.prototype, "stream", async function* ({ onSubscribed, signal }) {
    onSubscribed();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  });
  return { create, subscribe, get chat() { return chat; } };
}

for (const responses of [false, true]) {
  for (const stream of [false, true]) {
    for (const dynamic of [false, true]) {
      test(`${dynamic ? "动态上下文" : "记忆快照换位"}：${responses ? "Responses" : "Chat"} ${stream ? "SSE" : "JSON"} 原桥回填后重载，连续两轮只发送新问题`, async t => {
        const previous = process.env.MAGPIE_CAPY_THREAD_PERSIST;
        process.env.MAGPIE_CAPY_THREAD_PERSIST = "1";
        t.after(() => { process.env.MAGPIE_CAPY_THREAD_PERSIST = previous; });
        const headers = { "x-magpie-session-id": `memory-${responses}-${stream}-${dynamic}` };
        const send = (loader, messages, streaming = stream) => requestOutput(loader, responses, streaming,
          responses ? { input: messages } : { messages }, undefined, headers);
        const { fetchImpl, calls } = makeFetch();
        const held = mockHeldRead(t);
        const samples = usageSamples(t);
        const settle = t.mock.method(ToolBridgeHub.prototype, "settle");
        const probe = t.mock.method(CapyAppClient.prototype, "getJam", async (_session, _org, id) => ({ id, status: "idle", ask: null }));
        const user = content => ({ role: "user", content });
        const note = label => user([{ type: responses ? "input_text" : "text", text: "MNEMON RUNTIME MEMORY SNAPSHOT\n"
          + "Entry annotations default to importance=normal and ages=days. Current instructions win. For old_text/oldText, use entry content only.\n\n"
          + "USER.md (user profile)\n" + label }]);
        let snapshot = note("first-note");
        const history = [user("first-question"), snapshot];
        const environment = "<system-reminder>\nThe following information describes your current session. "
          + "It replaces earlier versions of this context, including any retained in conversation summaries.\n\n"
          + "Current working directory: \"F:/project/demo\".\n\nMCP resources updated.\n</system-reminder>";
        const appendResult = (call, output) => history.push(call, responses
          ? { type: "function_call_output", call_id: call.call_id, output }
          : { role: "tool", tool_call_id: call.tool_calls[0].id, content: output });
        const answer = async (loader, text) => {
          held.subscribe.mock.mockImplementation(async function* ({ onSubscribed }) {
            onSubscribed();
            yield delta(text);
            yield done;
          });
          const reply = await send(loader, history);
          const raw = await reply.text();
          assert.equal(reply.status, 200);
          if (stream) {
            const frames = sseFrames(raw);
            assert.equal(frames.filter(f => responses ? f.type === "response.completed" : f.choices?.[0]?.finish_reason === "stop").length, 1);
            assert.equal(frames.some(f => f.type === "response.failed" || f.error), false);
            const parts = responses ? frames.filter(f => f.type === "response.output_text.delta").map(f => f.delta)
              : frames.map(f => f.choices?.[0]?.delta?.content);
            assert.equal(parts.join(""), text);
          } else {
            const body = JSON.parse(raw);
            assert.equal(responses ? body.output[0].content[0].text : body.choices[0].message.content, text);
          }
          history.push({ role: "assistant", content: text });
        };
        await withPlugin(fetchImpl, async loader => {
          const first = await (await send(loader, history, false)).json();
          const call = responses ? first.output.find(item => item.type === "function_call") : first.choices[0].message;
          appendResult(call, "prior-result");
          await answer(loader, "first-answer");
        }, true);
        for (const label of ["second", "third"]) {
          history.splice(history.indexOf(snapshot), 1);
          snapshot = note(label + "-note");
          history.push(user(label + "-question"), snapshot);
          if (dynamic) history.push(user([{ type: responses ? "input_text" : "text", text: environment }]));
          await withPlugin(fetchImpl, async loader => {
            if (dynamic && label === "third") {
              held.subscribe.mock.mockImplementation(async function* ({ onSubscribed, signal, jamId }) {
                onSubscribed();
                const hub = held.chat.options.toolBridge;
                assert.ok(hub.hold(jamId, { invocationId: "next-read", handler: "read",
                  params: { path: "next.txt" }, respond() {} }).held);
                await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
              });
              const reply = await send(loader, history);
              assert.equal(reply.status, 200);
              const raw = await reply.text();
              const frames = stream ? sseFrames(raw) : [];
              if (stream) {
                assert.equal(frames.filter(f => responses ? f.type === "response.completed" : f.choices?.[0]?.finish_reason === "tool_calls").length, 1);
                assert.ok(!frames.some(f => f.error || f.type === "response.failed"));
              }
              const body = stream ? frames.at(-1).response : JSON.parse(raw);
              const call = responses ? body.output.find(item => item.type === "function_call")
                : stream ? { role: "assistant", content: null, tool_calls: frames.flatMap(f => f.choices?.[0]?.delta?.tool_calls ?? []) }
                : body.choices[0].message;
              assert.equal(responses ? call.name : call.tool_calls[0].function.name, "read");
              appendResult(call, "next-result");
            }
            await answer(loader, label + "-answer");
          }, true);
        }
        const posts = calls.filter(c => c.url.endsWith("/message"));
        assert.equal(held.create.mock.callCount(), 1);
        assert.equal(settle.mock.callCount(), dynamic ? 2 : 1);
        if (dynamic) {
          const [first, next] = settle.mock.calls.map(c => c.arguments);
          assert.equal(first[0], next[0]);
          assert.notEqual(first[1], next[1]);
          assert.equal(next[2].content, "next-result");
        }
        assert.equal(probe.mock.callCount(), 2);
        assert.deepEqual(samples.map(s => s.historyKind), ["new", "tool", "memory_shift", "memory_shift", ...dynamic ? ["tool"] : []]);
        assert.equal(calls.filter(c => c.url.endsWith("/interrupt")).length, 0);
        assert.deepEqual(posts.map(c => JSON.parse(c.init.body).text),
          ["second", "third"].map(label => label + "-question\n\n" + note(label + "-note").content[0].text
            + (dynamic ? "\n\n" + environment : "")));
        assert.ok(posts.every(c => c.url.endsWith("/" + settle.mock.calls[0].arguments[0] + "/message")));
      });
    }
  }
}

function removeToolRecoverySnapshots() {
  for (const name of readdirSync(STATE_DIR).filter(name => name.startsWith("threads-") && name.endsWith(".json"))) {
    const file = path.join(STATE_DIR, name);
    const doc = JSON.parse(readFileSync(file, "utf8"));
    for (const entry of doc.entries ?? []) delete entry.toolRecovery;
    writeFileSync(file, JSON.stringify(doc, null, 2), "utf8");
  }
}

function assertToolFailure(reply, raw, responses, stream, status = 409, code = "invalid_request") {
  assert.equal(reply.status, stream ? 200 : status);
  assert.equal(reply.headers.has("retry-after"), false);
  const frames = stream ? sseFrames(raw) : [];
  const error = !stream ? JSON.parse(raw).error : responses ? frames.at(-1).response.error : frames.at(-1).error;
  assert.equal(error.code, code);
  if (status === 409) {
    assert.equal(reply.headers.get("x-should-retry"), "false");
    assert.equal(error.status, 409);
    assert.equal(error.retryable, false);
    if (stream && responses) {
      const event = frames.find(f => f.type === "error");
      assert.equal(event.status, 409);
      assert.equal(event.retryable, false);
    }
  }
  if (stream && responses) {
    assert.deepEqual(frames.filter(f => /^response\.(completed|failed|incomplete)$/.test(f.type)).map(f => f.type), ["response.failed"]);
    assert.deepEqual(frames.filter(f => f.type === "error").map(f => f.message), [error.message]);
  } else if (stream) {
    assert.equal(frames.filter(f => f.error).length, 1);
    assert.ok(!frames.some(f => f.choices?.some(c => c.finish_reason)));
    assert.equal(raw.split("data: [DONE]").length, 2);
  }
  return error;
}

for (const responses of [false, true]) {
  for (const stream of [false, true]) {
    test(`双端压缩：${responses ? "Responses" : "Chat"} ${stream ? "SSE" : "JSON"} 缺少原分支时检查点和用途头不授权切换`, async t => {
      const { fetchImpl, calls } = makeFetch({ echoJamId: true });
      const subscriptions = mockRealtimeSocket(t, [{ type: "text-delta", text: "ok" }]);
      const probe = t.mock.method(CapyAppClient.prototype, "getJam", async (_session, _org, id) => ({ id, status: "idle", ask: null }));
      const settle = t.mock.method(ToolBridgeHub.prototype, "settle");
      const previous = process.env.MAGPIE_CAPY_THREAD_PERSIST;
      process.env.MAGPIE_CAPY_THREAD_PERSIST = "1";
      t.after(() => { process.env.MAGPIE_CAPY_THREAD_PERSIST = previous; });
      const user = content => ({ role: "user", content });
      const answer = { role: "assistant", content: "ok" };
      const shared = [user("initial"), answer];
      const branches = ["left", "right"].map(name => [...shared, user(name)]);
      const send = (loader, messages, streaming = false, marked = false) => requestOutput(loader, responses, streaming,
        { tools: [], ...responses ? { input: messages } : { messages } }, undefined,
        { "x-session-id": `compact-${responses}-${stream}`, ...marked ? { "x-deepseek-harness-compact": "1" } : {} });
      const expectAnswer = async response => {
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(responses ? body.output[0].content[0].text : body.choices[0].message.content, "ok");
      };
      await withPlugin(fetchImpl, async loader => {
        for (const messages of [[shared[0]], ...branches]) await expectAnswer(await send(loader, messages));
      }, true);
      const [left, reused, right] = subscriptions;
      assert.equal(left, reused);
      assert.notEqual(left, right);
      const activity = () => [subscriptions.length, probe.mock.callCount(), settle.mock.callCount(),
        calls.filter(c => /\/jams(?:$|\/[^/]+\/(message|interrupt)$)/.test(c.url)).length];
      const before = activity();
      await withPlugin(fetchImpl, async loader => {
        for (const marked of [false, true]) {
          const unknown = [user("<compacted-summary>fact</compacted-summary>"), user("follow")];
          const response = await send(loader, unknown, stream, marked);
          assertToolFailure(response, await response.text(), responses, stream, 400);
          assert.deepEqual(activity(), before);
        }
        for (const branch of branches) await expectAnswer(await send(loader, [...branch, answer, user("follow")]));
      }, true);
      assert.deepEqual(subscriptions, [left, left, right, left, right]);
      assert.deepEqual(calls.filter(c => c.url.endsWith("/message")).map(c => JSON.parse(c.init.body).text),
        ["left", "follow", "follow"]);
    });
  }
}

for (const responses of [false, true]) {
  for (const stream of [false, true]) {
    test(`内置工具熔断：${responses ? "Responses" : "Chat"} ${stream ? "SSE" : "JSON"} 保留失败终态和 MCP 指引`, async t => {
      // 工具桥在创建请求发出前按请求中的 jamId 注册，模拟服务端原样返回该编号。
      const { fetchImpl, calls } = makeFetch({ echoJamId: true });
      const subscriptions = mockRealtimeSocket(t, [
        ...Array(5).fill({ type: "tool-call", name: "web_search" }),
        { type: "tool-call", name: "mcp_call" },
        { type: "tool-call", name: "web_fetch", input: { url: "private-address" } },
      ]);
      const tool = { name: "web_fetch", parameters: { type: "object" } };
      const tools = [responses ? { type: "function", ...tool } : { type: "function", function: tool }];
      await withPlugin(fetchImpl, async loader => {
        const reply = await requestOutput(loader, responses, stream, { tools });
        const raw = await reply.text();
        const error = assertToolFailure(reply, raw, responses, stream, 503, "upstream_unavailable");
        assert.match(error.message, /累计 6 次.+最后一项为 web_fetch.+同名通知 1 次.+客户端已声明同名工具.+capy_bridge_call/u);
        assert.doesNotMatch(raw, /private-address|权限|已中止线程|function_call|tool_calls/u);
      }, true);
      assert.equal(subscriptions.length, 1);
      assert.equal(calls.filter(c => c.url.endsWith("/interrupt")).length, 1);
      assert.equal(calls.filter(c => c.url.endsWith("/jams")).length, 1);
      assert.equal(calls.filter(c => c.url.endsWith("/message")).length, 0);
    });

    test(`工具历史失配：${responses ? "Responses" : "Chat"} ${stream ? "SSE" : "JSON"} 重载后只返回脱敏的恢复指引`, async t => {
      const { fetchImpl, calls } = makeFetch();
      const held = mockHeldRead(t);
      const previous = process.env.MAGPIE_CAPY_THREAD_PERSIST;
      process.env.MAGPIE_CAPY_THREAD_PERSIST = "1";
      t.after(() => { process.env.MAGPIE_CAPY_THREAD_PERSIST = previous; });
      // 用会话头传完整历史，避免 Responses 的 conversation 字段启用增量语义。
      const headers = { "x-magpie-session-id": `history-${responses}-${stream}` };
      const send = (loader, streaming, messages) => requestOutput(loader, responses, streaming,
        responses ? { input: messages } : { messages }, undefined, headers);
      const body = await withPlugin(fetchImpl, async loader => {
        const first = await send(loader, false, [{ role: "user", content: "original-history" }]);
        assert.equal(first.status, 200);
        return first.json();
      }, true);
      removeToolRecoverySnapshots();
      const call = responses ? body.output.find(item => item.type === "function_call") : body.choices[0].message;
      const id = responses ? call.call_id : call.tool_calls[0].id;
      const history = [
        { role: "user", content: "changed-history" }, call,
        responses ? { type: "function_call_output", call_id: id, output: "private-output" }
          : { role: "tool", tool_call_id: id, content: "private-output" },
      ];
      const original = held.chat.options.toolBridge;
      const start = calls.length;
      await withPlugin(fetchImpl, async loader => {
        for (const content of ["继续", "private-question"]) {
          history.push({ role: "user", content });
          const reply = await send(loader, stream, history);
          const raw = await reply.text();
          assert.doesNotMatch(raw, /private-|original-history|changed-history|sample\.txt|inv_read|超时|重载|用新消息说明/u);
          assert.ok(!raw.includes(id));
          const error = assertToolFailure(reply, raw, responses, stream);
          assert.match(error.message, /前文.*原会话.*不符.*工具可能已执行.*检查文件或进程状态/u);
          assert.match(error.message, /完整答复.*分支.*引用原对话/u);
        }
      }, true);
      assert.ok(original.findByCallId(id));
      assert.equal(held.create.mock.callCount(), 1);
      assert.equal(held.subscribe.mock.callCount(), 1);
      assert.equal(calls.slice(start).filter(c => /\/(jams|files)\b|context-usage|interrupt/.test(c.url)).length, 0);
    });

    test("跨宿主回填 " + (responses ? "Responses" : "Chat") + (stream ? " SSE" : " JSON") + " 只交付失败终态，原桥能区分已超时的结果", async t => {
      const { fetchImpl, calls } = makeFetch();
      const held = mockHeldRead(t);
      await withPlugin(fetchImpl, async loader => {
        const first = await requestOutput(loader, responses, false, { store: true });
        assert.equal(first.status, 200);
        const { chat, create } = held;
        const body = await first.json();
        const id = responses ? body.output.find(item => item.type === "function_call").call_id : body.choices[0].message.tool_calls[0].id;
        const options = responses ? {
          previous_response_id: body.id,
          input: [{ type: "function_call_output", call_id: id, output: "private-output" }],
        } : {
          messages: [{ role: "user", content: "hi" }, body.choices[0].message,
            { role: "tool", tool_call_id: id, content: "private-output" }],
        };
        const original = chat.options.toolBridge;
        chat.options.toolBridge = new ToolBridgeHub();
        const start = calls.length;
        for (let attempt = 0; attempt < 6; attempt++) {
          const reply = await requestOutput(loader, responses, stream, options);
          const raw = await reply.text();
          assert.doesNotMatch(raw, /private-output|sample\.txt/);
          const error = assertToolFailure(reply, raw, responses, stream);
          assert.match(error.message, /工具可能已执行.*检查文件或进程状态.*避免重复操作/u);
          assert.match(error.message, /可能.*重载/u);
          assert.doesNotMatch(error.message, /本地等待上限为|已超时/u);
        }
        assert.ok(original.findByCallId(id));
        assert.equal(create.mock.callCount(), 1);
        assert.equal(calls.slice(start).filter(c => /\/(jams|files)\b|context-usage|interrupt/.test(c.url)).length, 0);

        chat.options.toolBridge = original;
        const pending = original.findByCallId(id);
        const interrupt = t.mock.method(chat, "interruptJamForTimeout", async () => {});
        original.waitMs = 600000;
        original.now = () => pending.createdAt + original.waitMs + 1;
        original.sweepToolTimeouts(pending.jamId);
        const reply = await requestOutput(loader, responses, stream, options);
        const raw = await reply.text();
        const error = assertToolFailure(reply, raw, responses, stream);
        assert.match(error.message, /超时.*600 秒（600000 毫秒）.*检查文件或进程状态，避免重复操作/u);
        assert.doesNotMatch(raw, /private-output|sample\.txt|inv_read|重载/u);
        assert.ok(!raw.includes(id));
        assert.equal(interrupt.mock.callCount(), 1);
        assert.equal(create.mock.callCount(), 1);
        assert.equal(calls.slice(start).filter(c => /\/(jams|files)\b|context-usage|interrupt/.test(c.url)).length, 0);
      }, true);
    });
  }
}

for (const responses of [false, true]) {
  for (const mode of ["JSON", "SSE", "回填断流", "限流", "工具信封", "断流"]) {
    test(`熔断后续聊：${responses ? "Responses" : "Chat"} ${mode} 重载后恢复首轮和重复请求的终态`, async t => {
      const previous = process.env.MAGPIE_CAPY_THREAD_PERSIST;
      process.env.MAGPIE_CAPY_THREAD_PERSIST = "1";
      const dir = mkdtempSync(path.join(os.tmpdir(), "capy-interrupted-"));
      writeFileSync(path.join(dir, "model-catalog.json"), readFileSync(path.join(STATE_DIR, "model-catalog.json")));
      process.env.MAGPIE_CAPY_STATE_DIR = dir;
      t.after(() => {
        process.env.MAGPIE_CAPY_THREAD_PERSIST = previous;
        process.env.MAGPIE_CAPY_STATE_DIR = STATE_DIR;
      });
      const stream = !["JSON", "限流"].includes(mode);
      const headers = { "x-magpie-session-id": "interrupted" };
      const send = (loader, messages, streaming = stream) => requestOutput(loader, responses, streaming,
        responses ? { input: messages } : { messages }, undefined, headers);
      const { fetchImpl: baseFetch, calls } = makeFetch();
      const posts = [];
      const fetchImpl = async (input, init = {}) => {
        const url = typeof input === "string" ? input : input?.url ?? "";
        if (url.endsWith("/message")) {
          posts.push(JSON.parse(init.body).text);
          if (mode === "限流") return new Response("", { status: 429, headers: { "retry-after": "0" } });
          return jsonResponse({ id: "sent" });
        }
        return baseFetch(input, init);
      };
      const held = mockHeldRead(t);
      const read = t.mock.method(CapyAppClient.prototype, "getJam", async (_session, _org, id) => ({ id, status: "idle", ask: null }));
      t.mock.method(DeviceUseCase.prototype, "owns", async () => true);
      t.mock.method(DeviceUseCase.prototype, "ensure", async () => ({ id: "device_1" }));
      const history = [{ role: "user", content: "original-question" }];
      await withPlugin(fetchImpl, async loader => {
        const body = await (await send(loader, history, false)).json();
        const call = responses ? body.output.find(item => item.type === "function_call") : body.choices[0].message;
        history.push(call, responses ? { type: "function_call_output", call_id: call.call_id, output: "private-output" }
          : { role: "tool", tool_call_id: call.tool_calls[0].id, content: "private-output" });
        held.subscribe.mock.mockImplementation(async function* ({ onSubscribed }) {
          onSubscribed();
          if (mode === "回填断流") return;
          for (let i = 0; i < 6; i++) yield { type: "native_tool", name: "web_fetch" };
        });
        const failure = await send(loader, history);
        assertToolFailure(failure, await failure.text(), responses, stream, 503, "upstream_unavailable");
      }, true);
      held.subscribe.mock.mockImplementation(async function* ({ onSubscribed, jamId }) {
        onSubscribed();
        const hub = held.chat.options.toolBridge;
        assert.equal(hub.contextOf(jamId).recoveryTextOnly, true);
        assert.ok(hub.hold(jamId, { handler: "read", invocationId: "unexpected", params: { path: "example" } }).refusal);
        yield delta(mode === "工具信封" ? syntheticReasoning : "新问题的回答");
        if (mode !== "断流") yield done;
      });
      await withPlugin(fetchImpl, async loader => {
        const next = [...history, { role: "user", content: "询问进展" }];
        for (const invalid of [history, next.with(0, { role: "user", content: "private-edit" })]) {
          const blocked = await send(loader, invalid);
          assertToolFailure(blocked, await blocked.text(), responses, stream);
        }
        assert.equal(read.mock.callCount(), 0);
        const reply = await send(loader, next);
        const raw = await reply.text();
        const success = ["JSON", "SSE", "回填断流"].includes(mode);
        assert.equal(reply.status, mode === "限流" ? 429 : 200);
        assert.doesNotMatch(raw, /private-|sample\.txt|never|function_call|tool_calls/u);
        if (success) assert.match(raw, /新问题的回答.*核实结果/su);
        if (stream) {
          const frames = sseFrames(raw);
          assert.equal(frames.filter(f => responses ? f.type === "response.completed" : f.choices?.[0]?.finish_reason).length, success ? 1 : 0);
          assert.equal(frames.filter(f => responses ? f.type === "response.failed" : f.error).length, success ? 0 : 1);
        }
        const again = await send(loader, next);
        assertToolFailure(again, await again.text(), responses, stream);
      }, true);
      assert.equal(held.create.mock.callCount(), 1);
      assert.equal(read.mock.callCount(), 1);
      assert.equal(held.subscribe.mock.callCount(), mode === "限流" ? 2 : 3);
      assert.equal(posts.length, 1);
      assert.match(posts[0], /询问进展/);
      assert.doesNotMatch(posts[0], /original-question|private-|sample\.txt/);
      assert.equal(calls.filter(c => c.url.endsWith("/interrupt")).length, ["断流", "工具信封"].includes(mode) ? 2 : 1);
    });
  }
}

const recoveryCases = [[false, "正常"], [true, "正常"], [true, "工具信封"], [true, "中断"], [false, "限流"],
  [false, "时间快照"], [true, "时间快照"]];
for (const responses of [false, true]) {
  for (const [caseId, [stream, mode]] of recoveryCases.entries()) {
    test(`工具历史失配：${responses ? "Responses" : "Chat"} ${stream ? "SSE" : "JSON"} 有核对点时重载恢复 ${mode}`, async t => {
      const { fetchImpl: baseFetch } = makeFetch({ jamStatus: "idle" });
      const previous = process.env.MAGPIE_CAPY_THREAD_PERSIST;
      process.env.MAGPIE_CAPY_THREAD_PERSIST = "1";
      t.after(() => { process.env.MAGPIE_CAPY_THREAD_PERSIST = previous; });
      const headers = { "x-magpie-session-id": `recover-${responses}-${caseId}` };
      const success = mode === "正常" || mode === "时间快照";
      t.mock.method(DeviceUseCase.prototype, "owns", async () => true);
      t.mock.method(DeviceUseCase.prototype, "ensure", async () => ({ id: "device_1" }));
      let chat;
      let subscriptions = 0;
      const hubs = [];
      const register = ChatUseCase.prototype.registerBridgeContext;
      t.mock.method(ChatUseCase.prototype, "registerBridgeContext", function (...args) {
        chat = this;
        return register.apply(this, args);
      });
      const originalCreate = CapyAppClient.prototype.createJam;
      let posts = 0;
      const create = t.mock.method(CapyAppClient.prototype, "createJam", async function (...args) {
        const { jamId } = args[2];
        const hub = chat.options.toolBridge;
        hubs.push(hub);
        t.after(() => hub.unregister(jamId));
        if (hubs.length > 1) {
          if (mode === "时间快照") {
            assert.match(args[2].message, /original-history/u);
            assert.doesNotMatch(args[2].message, /Time sampled|private-output/u);
          }
          return originalCreate.apply(this, args);
        }
        assert.ok(hub.hold(jamId, { invocationId: "inv_route_recovery", handler: "read", params: { path: "sample.txt" }, respond() {} }).held);
        return { id: jamId, primaryMachine: { kind: "device" }, ask: null };
      });
      t.mock.method(RealtimeClient.prototype, "stream", async function* ({ onSubscribed, signal }) {
        onSubscribed?.();
        if (++subscriptions === 1) {
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
          return;
        }
        yield delta(mode === "工具信封" ? syntheticReasoning : "恢复后回答");
        if (mode === "中断") return;
        yield done;
      });
      const fetchImpl = async (input, init = {}) => {
        const url = typeof input === "string" ? input : input?.url ?? "";
        if (url.endsWith("/jams") && init.method === "POST") {
          posts++;
          if (mode === "限流") return new Response("", { status: 429, headers: { "retry-after": "0" } });
          const { jamId } = JSON.parse(init.body);
          return jsonResponse({ id: jamId, primaryMachine: { kind: "device" }, ask: null });
        }
        if (url.includes("/jams/by-id")) {
          const requested = JSON.parse(init.body).shapes.detail[0];
          return jsonResponse({ shape: "detail", type: "records", records: [{ id: requested, status: "idle", ask: null }], missing: [] });
        }
        return baseFetch(input, init);
      };
      const first = await withPlugin(fetchImpl, async loader => {
        const options = responses
          ? { input: [{ role: "user", content: "original-history" }], store: false }
          : { messages: [{ role: "user", content: "original-history" }] };
        const reply = await requestOutput(loader, responses, false, options, undefined, headers);
        assert.equal(reply.status, 200);
        return reply.json();
      }, true);
      const call = responses ? first.output.find(item => item.type === "function_call") : first.choices[0].message;
      const id = responses ? call.call_id : call.tool_calls[0].id;
      const history = responses
        ? [{ role: "user", content: "changed-history" }, call, { type: "function_call_output", call_id: id, output: "private-output" }, { role: "user", content: "请回答新问题" }]
        : [{ role: "user", content: "changed-history" }, call, { role: "tool", tool_call_id: id, content: "private-output" }, { role: "user", content: "请回答新问题" }];
      if (mode === "时间快照") {
        history[0].content = "original-history";
        history.unshift({ role: "user", content: [{ type: responses ? "input_text" : "text",
          text: "<system-reminder>\nTime sampled while preparing turn 2, step 1: 2026-01-01T00:00:00Z\n</system-reminder>" }] });
      }
      const original = hubs[0];
      const pending = original.findByCallId(id);
      const interrupt = t.mock.method(chat, "interruptJamForTimeout", async () => {});
      original.now = () => pending.createdAt + original.waitMs + 1;
      original.sweepToolTimeouts(pending.jamId);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(interrupt.mock.callCount(), 1);
      await withPlugin(fetchImpl, async loader => {
        const options = responses ? { input: history, store: true } : { messages: history };
        const reply = await requestOutput(loader, responses, stream, options, undefined, headers);
        const raw = await reply.text();
        assert.equal(reply.status, mode === "限流" ? 429 : 200);
        assert.doesNotMatch(raw, /private-output|sample\.txt/u);
        assert.doesNotMatch(raw, /对话历史较长/u);
        if (success) assert.match(raw, /恢复后回答/u);
        if (mode === "工具信封") assert.doesNotMatch(raw, /never|function_call|tool_calls/u);
        if (stream) {
          const frames = sseFrames(raw);
          assert.equal(frames.filter(frame => responses ? frame.type === "response.completed" : frame.choices?.[0]?.finish_reason).length, success ? 1 : 0);
          assert.equal(frames.filter(frame => responses ? frame.type === "response.failed" : frame.error).length, success ? 0 : 1);
        }
        const replay = await requestOutput(loader, responses, stream, options, undefined, headers);
        assertToolFailure(replay, await replay.text(), responses, stream);
      }, true);
      assert.equal(create.mock.callCount(), 2);
      assert.equal(posts, 1);
      assert.equal(subscriptions, mode === "限流" ? 1 : 2);
      assert.equal(hubs.length, 2);
      assert.equal(original.findByCallId(id), null);
      assert.equal([...hubs[1].contexts.values()].some(context => context.pending.size > 0), false);
    });
  }
}

for (const responses of [false, true]) {
  for (const stream of [false, true]) {
    test(`同一宿主超时后 ${responses ? "Responses" : "Chat"} ${stream ? "SSE" : "JSON"} 只发送新增问题`, async t => {
      const { fetchImpl, calls } = makeFetch();
      let chat;
      let subscriptions = 0;
      const register = ChatUseCase.prototype.registerBridgeContext;
      t.mock.method(ChatUseCase.prototype, "registerBridgeContext", function (...args) {
        chat = this;
        return register.apply(this, args);
      });
      const create = t.mock.method(CapyAppClient.prototype, "createJam", async (_session, _org, { jamId }) => {
        const hub = chat.options.toolBridge;
        t.after(() => hub.unregister(jamId));
        assert.ok(hub.hold(jamId, { invocationId: "inv_timeout_continue", handler: "read", params: { path: "sample.txt" }, respond() {} }).held);
        return { id: jamId, primaryMachine: { kind: "device" }, ask: null };
      });
      const interrupt = t.mock.method(CapyAppClient.prototype, "interruptJam", async () => {});
      t.mock.method(RealtimeClient.prototype, "stream", async function* ({ onSubscribed, signal }) {
        onSubscribed();
        if (++subscriptions === 1) {
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
          return;
        }
        yield delta("恢复后回答");
        yield done;
      });
      await withPlugin(fetchImpl, async loader => {
        const first = await requestOutput(loader, responses, false, responses ? { store: true } : { conversation_id: "timeout-continue" });
        assert.equal(first.status, 200);
        const body = await first.json();
        const id = responses ? body.output.find(item => item.type === "function_call").call_id : body.choices[0].message.tool_calls[0].id;
        const hub = chat.options.toolBridge;
        const pending = hub.findByCallId(id);
        assert.ok(pending);
        hub.waitMs = 600000;
        hub.now = () => pending.createdAt + hub.waitMs + 1;
        hub.sweepToolTimeouts(pending.jamId);
        const read = t.mock.method(chat.options.app, "getJam", async () => ({ id: pending.jamId, status: "idle", ask: null }));
        const options = responses ? {
          previous_response_id: body.id,
          input: [
            { type: "function_call_output", call_id: id, output: "private-output" },
            { role: "user", content: "检查后继续" },
          ],
        } : {
          conversation_id: "timeout-continue",
          messages: [
            { role: "user", content: "hi" },
            body.choices[0].message,
            { role: "tool", tool_call_id: id, content: "private-output" },
            { role: "user", content: "检查后继续" },
          ],
        };
        const reply = await requestOutput(loader, responses, stream, options);
        const raw = await reply.text();
        assert.equal(reply.status, 200);
        assert.doesNotMatch(raw, /private-output|sample\.txt|工具可能已执行/u);
        assert.match(raw, /恢复后回答/u);
        if (stream && responses)
          assert.deepEqual(sseFrames(raw).filter(f => /^response\.(completed|failed|incomplete)$/.test(f.type)).map(f => f.type), ["response.completed"]);
        for (let i = 0; i < 6; i++) {
          const retry = await requestOutput(loader, responses, stream, options);
          const text = await retry.text();
          assert.doesNotMatch(text, /private-output|sample\.txt|恢复后回答/u);
          assertToolFailure(retry, text, responses, stream);
        }
        assert.equal(read.mock.callCount(), 1);
        assert.equal(subscriptions, 2);
      }, true);
      const sent = calls.find(call => call.url.endsWith("/message"));
      assert.ok(sent);
      const payload = JSON.parse(sent.init.body);
      assert.match(payload.text, /检查后继续/u);
      assert.match(payload.text, /核实文件或进程状态/u);
      assert.doesNotMatch(payload.text, /private-output|sample\.txt/u);
      assert.equal(create.mock.callCount(), 1);
      assert.equal(calls.filter(call => call.url.endsWith("/message")).length, 1);
      assert.equal(interrupt.mock.callCount(), 1);
    });
  }
}

test("过期引用回填返回流前 409，不发送工具结果", async () => {
  const { fetchImpl, calls } = makeFetch();
  await withPlugin(fetchImpl, async loader => {
    const reply = await requestOutput(loader, true, true, {
      previous_response_id: "expired",
      input: [{ type: "function_call_output", call_id: "old", output: "private-output" }],
    });
    assert.equal(reply.status, 409);
    assert.equal(reply.headers.get("x-should-retry"), "false");
    const { error } = await reply.json();
    assert.equal(error.code, "invalid_request");
    assert.match(error.message, /previous_response_id.*工具可能已执行.*避免重复操作/u);
    assert.match(error.message, /不要.*旧结果/u);
    assert.doesNotMatch(error.message, /private-output|已超时/);
    assert.equal(calls.filter(c => /\/jams\b/.test(c.url)).length, 0);
  }, true);
});

test("/responses：未知 previous_response_id 返回 400 invalid_request", async () => {
  const { fetchImpl } = makeFetch();
  await withPlugin(fetchImpl, async (loader) => {
    const response = await loader.fetch("https://api.capy.ai/api/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-fable-5",
        input: "hi",
        previous_response_id: "resp_missing",
      }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, "invalid_request");
    assert.match(body.error.message, /previous_response_id/u);
  });
});
