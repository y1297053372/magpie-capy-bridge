// tests/ads-gate.test.mjs —— Capy 广告未加载 502 的识别、中文提示、非重试映射，以及复用线程前的 GET /ad 预检
import test from "node:test";
import assert from "node:assert/strict";
import { CapyError, adsNotLoadedError, isAdsNotLoadedError, isAdsNotLoadedMessage, mapUpstream, toOpenAiError } from "../src/capy/domain/errors.mjs";
import { RealtimeClient } from "../src/capy/adapters/capy/realtime-client.mjs";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry } from "../src/capy/application/conversation.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";

const ADS_TEXT = "Ads pay for this free model, and your app has not loaded them for your recent messages. Open this thread in the Capy web or desktop app, then try again, or pick another model";

test("errors：识别 Capy 广告未加载原文，映射为 403 非重试的 ads_not_loaded", () => {
  assert.equal(isAdsNotLoadedMessage(ADS_TEXT), true);
  assert.equal(isAdsNotLoadedMessage("rate limited"), false);
  assert.equal(isAdsNotLoadedMessage(null), false);

  const mapped = mapUpstream(502, { type: "upstream_error", code: "upstream_error", status: 502, message: ADS_TEXT }, ADS_TEXT);
  assert.equal(mapped.kind, "ads_not_loaded");
  assert.equal(mapped.status, 403);
  assert.equal(mapped.retryable, false);
  assert.equal(isAdsNotLoadedError(mapped), true);
  assert.match(mapped.message, /广告未加载/);
  assert.match(mapped.message, /官方 Capy 网页或桌面端/);
  assert.match(mapped.message, /非广告模型/);
  assert.doesNotMatch(mapped.message, /^Ads pay/);

  const pub = toOpenAiError(mapped);
  assert.equal(pub.error.status, 403);
  assert.equal(pub.error.code, "ads_not_loaded");
  assert.equal(pub.error.type, "upstream_error");
  assert.match(pub.error.message, /广告未加载/);
});

class FakeWebSocket {
  static instances = [];
  constructor(url, options = {}) { this.url = url; this.options = options; this.readyState = 0; this.listeners = new Map(); this.sent = []; FakeWebSocket.instances.push(this); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  emit(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
  send(data) { this.sent.push(data); }
  close(code = 1000, reason = "") { if (this.readyState === 3) return; this.readyState = 3; this.emit("close", { code, reason }); }
  open() { this.readyState = 1; this.emit("open", {}); }
  message(data) { this.emit("message", { data }); }
}
const delta = (jamId, value) => JSON.stringify({ type: "delta", jamId, delta: value });

test("RealtimeClient：provider-error 的广告未加载错误不被上游 retryable 标记改成可重试", async () => {
  FakeWebSocket.instances = [];
  const client = new RealtimeClient({ WebSocketImpl: FakeWebSocket, settleMs: 5 });
  const iterator = client.stream({ token: "jwt", jamId: "jam_1" });
  const first = iterator.next();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.message(delta("jam_1", {
    type: "llm-event",
    event: { type: "provider-error", message: ADS_TEXT, code: "upstream_error", status: 502, retryable: true },
  }));
  const step = await first;
  assert.equal(step.value.type, "error");
  assert.equal(step.value.error.kind, "ads_not_loaded");
  assert.equal(step.value.error.status, 403);
  assert.equal(step.value.error.retryable, false);
  assert.match(step.value.error.message, /广告未加载/);
  assert.equal((await iterator.next()).done, true);
});

test("CapyAppClient.getThreadAd：GET /app/orgs/{org}/jams/{jam}/ad 并返回广告对象；广告闸门错误映射为 403", async () => {
  const calls = [];
  const okFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ adText: "x", brandName: "b" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = new CapyAppClient(okFetch, { sessionJwt: async () => "jwt" }, { currentVersion: async () => "0.14.0" });
  const ad = await client.getThreadAd("jwt", "org_1", "jam_1", undefined, "client_1");
  assert.equal(ad.brandName, "b");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/app\/orgs\/org_1\/jams\/jam_1\/ad$/);
  assert.equal(calls[0].init.method, "GET");

  const gateFetch = async () => new Response(JSON.stringify({ type: "upstream_error", code: "upstream_error", status: 502, message: ADS_TEXT }), { status: 502, headers: { "content-type": "application/json" } });
  const client2 = new CapyAppClient(gateFetch, { sessionJwt: async () => "jwt" }, { currentVersion: async () => "0.14.0" });
  await assert.rejects(() => client2.getThreadAd("jwt", "org_1", "jam_1"), (error) => isAdsNotLoadedError(error) && error.status === 403 && error.retryable === false);
});

function makeIds() {
  let n = 0;
  return { ulid: () => `01J0000000000000000000000${n++}`, uuid: () => `uuid-${n++}` };
}

test("ChatUseCase：广告模型复用线程发消息前先 GET 线程广告（尽力而为，失败不阻断发送）", async () => {
  const order = [];
  const log = [];
  const sent = [];
  const conversations = new ConversationRegistry({ now: () => 1_700_000_000_000 });
  const app = {
    async sessionJwt() { return "jwt"; },
    async createJam(jwt, orgId, input) { return { id: "jam_1", primaryMachine: { kind: "device" }, ask: null }; },
    async getThreadAd(jwt, orgId, jamId, signal, clientId) {
      order.push(`ad:${jamId}`);
      return { adText: "x", brandName: "b" };
    },
    async sendMessage(jwt, orgId, jamId, input, signal, clientId) {
      order.push(`send:${jamId}`);
      sent.push({ jamId, input });
      return { id: "msg_1", deduped: false };
    },
    async getJam(jwt, orgId, jamId) { return { id: jamId, status: "running" }; },
    async getJamEvents() { return []; },
    async interruptJam() {},
  };
  const realtime = { async* stream() { yield { type: "delta", text: "ok" }; yield { type: "done" }; } };
  const device = { async ensure() { return { id: "device_1" }; }, async owns() { return true; } };
  const chat = new ChatUseCase({
    app, device, ids: makeIds(), clock: { now: () => 1_700_000_000_000 }, tools: new PromptToolBridge(), toolsEnabled: true,
    realtime, conversations, reuseEnabled: true, logger: { event: (name, fields) => log.push({ name, fields }) },
  });
  const modelId = "deepseek/deepseek-v4.1-flash-1214-ads";
  const session = { accountId: "tester", uid: "user_1", orgId: "org_1", clientId: "c1", clerk: { clientJwt: "j", sessionId: "sess_1" } };
  const first = [];
  for await (const ev of chat.stream(session, { model: modelId, messages: [{ role: "user", content: "hi" }] }, { modelId, adsModel: true, conversation: { sessionId: "s1" } })) first.push(ev);
  assert.deepEqual(first, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.deepEqual(order, [], "新建线程时还没有 jam id，不做预检");

  const second = [];
  for await (const ev of chat.stream(session, { model: modelId, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }, { role: "user", content: "again" }] }, { modelId, adsModel: true, conversation: { sessionId: "s1" } })) second.push(ev);
  assert.deepEqual(second, [{ type: "delta", text: "ok" }, { type: "done" }]);
  assert.deepEqual(order, ["ad:jam_1", "send:jam_1"], "预检必须在发消息之前完成");
  const preflight = log.filter((item) => item.name === "thread_ad_preflight");
  assert.equal(preflight.length, 1);
  assert.equal(preflight[0].fields.ok, true);
  assert.equal(preflight[0].fields.jamId, "jam_1");
  assert.equal(sent.length, 1);
  assert.match(sent[0].input.text, /again/);

  // 预检失败不阻断发送，只记日志
  app.getThreadAd = async () => { throw new CapyError("upstream_error", "ad endpoint down"); };
  const third = [];
  for await (const ev of chat.stream(session, { model: modelId, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }, { role: "user", content: "again" }, { role: "assistant", content: "ok" }, { role: "user", content: "third" }] }, { modelId, adsModel: true, conversation: { sessionId: "s1" } })) third.push(ev);
  assert.deepEqual(third, [{ type: "delta", text: "ok" }, { type: "done" }]);
  const last = log.filter((item) => item.name === "thread_ad_preflight").at(-1);
  assert.equal(last.fields.ok, false);
  assert.equal(sent.length, 2);
});

test("ChatUseCase.jamFailure：线程失败事件里的广告未加载原文映射为 403 中文提示", async () => {
  const app = {
    async getJam() { return { id: "jam_1", status: "failed", runStatus: "failed" }; },
    async getJamEvents() { return [{ kind: "error", payload: { code: "upstream_error", message: ADS_TEXT } }]; },
  };
  const chat = new ChatUseCase({ app });
  const failure = await chat.jamFailure("jwt", "org_1", "jam_1");
  assert.equal(failure.kind, "ads_not_loaded");
  assert.equal(failure.status, 403);
  assert.equal(failure.retryable, false);
  assert.match(failure.message, /广告未加载/);
});
