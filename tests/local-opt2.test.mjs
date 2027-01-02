import test from "node:test";
import assert from "node:assert/strict";
import { isZeroCostFirstParty, mergeFreeModelSources } from "../src/capy/application/app-free-models.mjs";
import { guardRegionRefusalStream, isRegionRefusalText } from "../src/capy/application/response-guards.mjs";
import { createProxiedWebSocketClass } from "../src/capy/adapters/platform/proxy-websocket.mjs";
import { fetchWith429Retry } from "../src/capy/adapters/platform/http.mjs";
import { ConversationRegistry } from "../src/capy/application/conversation.mjs";
import { sniffToolStream } from "../src/capy/application/tool-sniff.mjs";

test("free model filter: pricing null/paid/byok/locked/unavailable rejected; zero ads+particle accepted", () => {
  const okAds = { id: "deepseek/deepseek-v4.1-flash-1214-ads", auth: "capy", ads: true, pricing: { input: 0, output: 0, cacheRead: 0 } };
  const okParticle = { id: "particle/particle-1", auth: "capy", ads: null, pricing: { input: 0, output: 0, cacheRead: 0 } };
  assert.equal(isZeroCostFirstParty(okAds), true);
  assert.equal(isZeroCostFirstParty(okParticle), true);
  assert.equal(isZeroCostFirstParty({ ...okAds, pricing: null }), false);
  assert.equal(isZeroCostFirstParty({ ...okAds, pricing: { input: 0, output: 0.1, cacheRead: 0 } }), false);
  assert.equal(isZeroCostFirstParty({ ...okAds, byok: true }), false);
  assert.equal(isZeroCostFirstParty({ ...okAds, route: { locked: true } }), false);
  assert.equal(isZeroCostFirstParty({ ...okAds, unavailable: "region" }), false);
});

test("free model sources merge: dynamic future -ads from routing merged without hardcoding", () => {
  const routing = { credentials: [{ ticks: [{ models: [{ entryId: "acme/future-model-1215-ads" }, { entryId: "bad/disabled-ads", ticked: false }] }] }] };
  const merged = mergeFreeModelSources([], routing, []);
  assert.equal(merged.some((m) => m.id === "acme/future-model-1215-ads"), true);
  assert.equal(merged.some((m) => m.id === "bad/disabled-ads"), false);
});

test("region refusal fake 200 text is blocked and never yielded as assistant text", async () => {
  assert.equal(isRegionRefusalText("The free version of this model, supported by ads, is available only in these countries: US"), true);
  async function* src() {
    for (const ch of "The free version of this model, supported by ads, is available only in these countries: United States...") yield { type: "delta", text: ch };
    yield { type: "done" };
  }
  let err = null, out = "";
  try {
    for await (const e of guardRegionRefusalStream(src())) if (e.type === "delta") out += e.text;
  } catch (e) { err = e; }
  assert.equal(out, "");
  assert.equal(err?.kind, "region_unsupported");

  async function* normal() { yield { type: "delta", text: "正常回答：地区限制可以讨论" }; yield { type: "done" }; }
  let normalOut = "";
  for await (const e of guardRegionRefusalStream(normal())) if (e.type === "delta") normalOut += e.text;
  assert.equal(normalOut, "正常回答：地区限制可以讨论");
});

test("地区拒绝前缀跨心跳和推理保持暂存，final 确认拒绝时不泄露前缀", async () => {
  const heartbeat = { type: "keepalive" };
  const reasoning = { type: "reasoning", text: "thinking" };
  const prefix = "The free version";
  async function* source(last) {
    yield { type: "delta", text: prefix };
    yield heartbeat;
    yield reasoning;
    yield last;
    yield { type: "done" };
  }
  const guarded = guardRegionRefusalStream(source({
    type: "final", text: prefix + " of this model, supported by ads, is available only in these countries",
  }));
  assert.equal((await guarded.next()).value, heartbeat);
  assert.equal((await guarded.next()).value, reasoning);
  await assert.rejects(guarded.next(), { kind: "region_unsupported" });

  const normal = source({ type: "delta", text: " is ready" });
  assert.deepEqual(await Array.fromAsync(guardRegionRefusalStream(normal)), [
    heartbeat, reasoning, { type: "delta", text: prefix + " is ready" }, { type: "done" },
  ]);
});

test("四类控制帧穿插在地区拒绝前缀前后均原样透传，不提前放行正文", async () => {
  const controls = [{ type: "usage", usage: { inputTokens: 1 } }, { type: "compact", triggeredBy: "auto" },
    { type: "reasoning", text: "思考" }, { type: "keepalive" }];
  const prefix = "  The free version of this model";
  async function* source(suffix) {
    yield* controls;
    yield { type: "delta", text: prefix };
    yield* controls;
    yield { type: "delta", text: suffix };
    yield { type: "done" };
  }
  const stream = guardRegionRefusalStream(source(", supported by ads, is available only in these countries"));
  for (const event of [...controls, ...controls]) assert.equal((await stream.next()).value, event);
  await assert.rejects(stream.next(), { kind: "region_unsupported" });
  assert.deepEqual(await Array.fromAsync(guardRegionRefusalStream(source(" works"))),
    [...controls, ...controls, { type: "delta", text: prefix + " works" }, { type: "done" }]);
});

test("proxied WebSocket wrapper forwards proxy option to builtin ws impl", async () => {
  const calls = [];
  class FakeWs { constructor(url, opts) { calls.push({ url, opts }); return { url }; } }
  const Cls = await createProxiedWebSocketClass("http://127.0.0.1:7897", { loadWs: async () => ({ default: FakeWs }) });
  const inst = new Cls("wss://example.com/ws", { headers: { origin: "capy://app" } });
  assert.equal(inst.url, "wss://example.com/ws");
  assert.equal(calls[0].opts.proxy, "http://127.0.0.1:7897");
  assert.equal(calls[0].opts.headers.origin, "capy://app");
  assert.equal(await createProxiedWebSocketClass(""), undefined);
});

test("empty-body HTTP 400 rate limit retried with bounded attempts; JSON 400 not retried", async () => {
  let calls = 0;
  const f1 = async () => (++calls === 1 ? new Response("", { status: 400 }) : new Response("{\"ok\":1}", { status: 200 }));
  const r1 = await fetchWith429Retry(f1, "http://x", {}, { maxRetries: 3, retryEmpty400: true, sleep: async () => {} });
  assert.equal(r1.status, 200);
  assert.equal(calls, 2);

  calls = 0;
  const f2 = async () => { calls++; return new Response("{\"message\":\"bad param\"}", { status: 400 }); };
  const r2 = await fetchWith429Retry(f2, "http://x", {}, { maxRetries: 3, retryEmpty400: true, sleep: async () => {} });
  assert.equal(r2.status, 400);
  assert.equal(calls, 1);
});

test("ConversationRegistry onEvict fires on drop and hasJam respects shared references", () => {
  const evicted = [];
  const reg = new ConversationRegistry({ ttlMs: 60_000, max: 10, onEvict: (e) => evicted.push(e.jamId) });
  reg.bind("k1", { jamId: "j1", accountKey: "a" });
  reg.bind("k2", { jamId: "j1", accountKey: "a" });
  reg.drop("k1");
  assert.equal(reg.hasJam("j1"), true);
  reg.drop("k2");
  assert.equal(reg.hasJam("j1"), false);
  assert.deepEqual(evicted.sort(), ["j1", "j1"]);
});

test("sniffToolStream native tool branch preserves ids and closes upstream before yield", async () => {
  let closed = false, onToolCalled = 0;
  async function* src() {
    try {
      yield { type: "tool", calls: [{ id: "call_internal123", name: "bash", arguments: "{\"command\":\"ls\"}" }] };
      await new Promise(() => {});
    } finally { closed = true; }
  }
  const s = sniffToolStream(src(), ["bash"], undefined, () => { onToolCalled++; });
  const first = await s.next();
  assert.equal(first.value.type, "tool");
  assert.equal(first.value.calls[0].id, "call_internal123");
  assert.equal(closed, true);
  assert.equal(onToolCalled, 1);
  assert.equal((await s.next()).done, true);
});

test("免费判定：app 明确报非零价/byok 的 -ads 模型，routing 与静态兜底不得再标成免费", () => {
  const paid = { id: "deepseek/deepseek-v4.1-flash-1214-ads", name: "1214 paid", auth: "capy", ads: true, pricing: { input: 0.1, output: 0.2, cacheRead: 0 } };
  const byok = { id: "zai/glm-5.3-flash-ads", name: "glm byok", auth: "capy", byok: true, pricing: { input: 0, output: 0 } };
  const routing = { credentials: [{ ticks: [{ models: [{ entryId: paid.id, ticked: true, ads: true }, { entryId: byok.id, ticked: true, ads: true }] }] }] };
  const merged = mergeFreeModelSources([paid, byok], routing, [{ id: paid.id, name: "static", free: true }, { id: "other/model-ads", name: "other", free: true }]);
  assert.equal(merged.some((m) => m.id === paid.id), false, "app 明确收费的模型不能被 routing/静态兜底洗白");
  assert.equal(merged.some((m) => m.id === byok.id), false, "byok 模型不能标免费");
  assert.equal(merged.some((m) => m.id === "other/model-ads"), true, "app 未提及的模型仍允许 routing 发现");
});

test("限流：Retry-After 超过等待上限时原样返回 429，不截断后提前重试", async () => {
  const { parseRetryAfterMs } = await import("../src/capy/adapters/platform/http.mjs");
  assert.equal(parseRetryAfterMs("120"), 120000, "不再截断到 30 秒");
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return new Response("slow down", { status: 429, headers: { "retry-after": "120" } }); };
  const res = await fetchWith429Retry(fetchImpl, "https://api.capy.ai/app/x", {}, { sleep: async () => { throw new Error("不应等待重试"); } });
  assert.equal(res.status, 429);
  assert.equal(calls, 1, "超过等待上限的 Retry-After 不应触发客户端提前重发");
});
