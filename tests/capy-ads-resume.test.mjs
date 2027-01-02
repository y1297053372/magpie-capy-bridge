import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { capyThreadUrl, enrichAdsNotLoadedError, resolveAdsResumeConfig, runWithAdsResume } from "../src/capy/application/ads-resume.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry } from "../src/capy/application/conversation.mjs";
import { PublicSseNormalizer } from "../src/capy/application/stream.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { sanitizeMessageUserStream, sniffToolPrefix, sniffToolStream } from "../src/capy/application/tool-sniff.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";
import { collectOutput } from "../src/capy/adapters/host/http-gateway.mjs";
import { adsNotLoadedError, CapyError, createAdsNotLoadedError, toOpenAiError } from "../src/capy/domain/errors.mjs";
import { encodeChatStream, encodeCompletion, encodeToolCallCompletion } from "../src/capy/protocol/openai.mjs";
import { encodeResponsesCompletion, encodeResponsesStream } from "../src/capy/protocol/responses.mjs";
import { encodeSseKeepalive, SseParser } from "../src/capy/protocol/sse.mjs";

const heartbeat = { type: "keepalive" };
const comment = ": keepalive\n\n";
const done = { type: "done" };
const answer = { type: "delta", text: "完整答复" };
const thinking = { type: "reasoning", text: "思考" };
const tool = { type: "tool", calls: [{ id: "call_1", name: "read", arguments: '{"path":"a"}' }] };
const meta = { id: "resp_demo", model: "demo-ads", created: 123 };
const config = { waitOnAds: true, retryMs: 2000, keepaliveMs: 1000, waitMs: 5000 };
const url = "https://capy.ai/threads/jam_demo";
const adError = () => ({ type: "error", error: adsNotLoadedError() });
async function* source(items) { yield* items; }

// 模拟真实墙钟和单次计时器，测试不依赖 socket 或进程保活。
function clock(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
  return async ms => {
    await nextTurn();
    t.mock.timers.tick(ms);
    await nextTurn();
  };
}

function assertAd(error) {
  assert.ok(error instanceof CapyError);
  assert.deepEqual([error.kind, error.detail, error.status, error.retryable],
    ["ads_not_loaded", "ads_not_loaded", 403, false]);
  assert.ok(error.message.includes(url));
  assert.equal(toOpenAiError(error).error.message, error.message);
  return true;
}

test("SSE 保活只有注释，解析无业务帧，公共流不改变文本状态", () => {
  assert.equal(encodeSseKeepalive(), comment);
  assert.deepEqual(new SseParser().feed(comment + "data: ok\n\n"), [{ event: "", data: "ok" }]);
  const normalizer = new PublicSseNormalizer();
  const frame = text => ({ event: "assistant", data: JSON.stringify({ callId: "id", text }) });
  normalizer.push(frame("完整"));
  assert.equal(normalizer.push(heartbeat)[0], heartbeat);
  assert.deepEqual(normalizer.push(frame(answer.text)), [{ type: "delta", text: "答复" }]);
});

for (const last of [tool, { type: "done", finishReason: "length" }]) {
  test("Chat 和 Responses 仅插入注释，保持首帧、代理对、序号、用量及终态 " + last.type, async () => {
    const plain = [
      { type: "reasoning", text: "想\ud83d" }, { type: "reasoning", text: "\ude00" },
      { type: "delta", text: "答\ud83d" }, { type: "delta", text: "\ude00" }, last,
    ];
    const beats = plain.flatMap(event => [heartbeat, event]);
    const usage = { promptTokens: 12, estimateCompletionTokens: text => text.length };
    for (const encode of [encodeChatStream, encodeResponsesStream]) {
      const expected = await encode(source(plain), meta, usage).text();
      const actual = await encode(source(beats), meta, usage).text();
      assert.ok(actual.startsWith(comment));
      assert.equal(actual.split(comment).length - 1, plain.length);
      assert.equal(actual.replaceAll(comment, ""), expected);
      if (encode === encodeResponsesStream) {
        const frames = new SseParser().feed(actual).map(f => JSON.parse(f.data));
        assert.equal(frames[0].type, "response.created");
        assert.deepEqual(frames.map(f => f.sequence_number), frames.map((_, i) => i));
        assert.equal(frames.at(-1).type, last === tool ? "response.completed" : "response.incomplete");
      }
    }
  });

  test("非流式聚合忽略保活并保留两种协议的推理、正文和终态 " + last.type, async () => {
    const items = [thinking, answer, last];
    const output = await collectOutput(source(items.flatMap(item => [heartbeat, item])));
    assert.deepEqual(output, await collectOutput(source(items)));
    const { reasoning, text, calls, finishReason } = output;
    const chat = calls.length
      ? encodeToolCallCompletion(meta.id, meta.model, meta.created, calls, {}, text, reasoning)
      : encodeCompletion(meta.id, meta.model, meta.created, text, {}, reasoning, finishReason);
    const choice = (await chat.json()).choices[0];
    assert.equal(choice.message.reasoning_content, thinking.text);
    assert.equal(choice.message.content, answer.text);
    assert.equal(choice.finish_reason, last === tool ? "tool_calls" : "length");
    const response = await encodeResponsesCompletion({ ...meta, createdAt: meta.created, ...output }).json();
    assert.equal(response.output[0].summary[0].text, thinking.text);
    assert.equal(response.output[1].content[0].text, answer.text);
    assert.equal(response.status, last === tool ? "completed" : "incomplete");
    if (last === tool) {
      assert.equal(choice.message.tool_calls[0].function.arguments, tool.calls[0].arguments);
      assert.equal(response.output[2].arguments, tool.calls[0].arguments);
    }
  });
}

test("保活即时穿过 message_user 半包、推理和工具嗅探缓冲", async () => {
  function split(call) {
    const json = JSON.stringify({ tool_calls: [call] });
    return source([{ type: "delta", text: json.slice(0, 11) }, heartbeat, thinking,
      { type: "delta", text: json.slice(11) }, done]);
  }
  const clean = sanitizeMessageUserStream(split({ name: "message_user", arguments: { state: "final", text: answer.text } }));
  assert.deepEqual(await Array.fromAsync(clean), [heartbeat, thinking, answer, done]);
  const call = { name: "read", arguments: { path: "a" } };
  const sniff = sniffToolStream(split(call), ["read"]);
  assert.equal((await sniff.next()).value, heartbeat);
  assert.deepEqual((await sniff.next()).value, thinking);
  const result = (await sniff.next()).value;
  assert.equal(result.type, "tool");
  assert.deepEqual(result.calls, [{ name: "read", arguments: tool.calls[0].arguments }]);
  assert.equal((await sniff.next()).done, true);
  assert.equal((await sniffToolPrefix(split(call), ["read"])).kind, "tool");
});

test("广告等待与浏览器默认关闭，支持环境变量、显式覆盖和上下界", () => {
  assert.deepEqual(resolveAdsResumeConfig({}, {}), {
    waitOnAds: false, openOnAds: false, waitMs: 90_000, retryMs: 8000, keepaliveMs: 10_000,
  });
  const env = {
    MAGPIE_CAPY_WAIT_ON_ADS: "true", MAGPIE_CAPY_ADS_WAIT_MS: "1",
    MAGPIE_CAPY_ADS_RETRY_MS: "90000", MAGPIE_CAPY_ADS_KEEPALIVE_MS: "0",
  };
  assert.deepEqual(resolveAdsResumeConfig({}, env),
    { waitOnAds: true, openOnAds: true, waitMs: 5000, retryMs: 60_000, keepaliveMs: 1000 });
  assert.equal(resolveAdsResumeConfig({ openOnAds: false }, env).openOnAds, false);
  assert.equal(resolveAdsResumeConfig({}, { ...env, MAGPIE_CAPY_OPEN_ON_ADS: "0" }).openOnAds, false);
  assert.deepEqual(resolveAdsResumeConfig({ waitOnAds: false, retryMs: 1, waitMs: 999999, keepaliveMs: 999999 },
    { ...env, MAGPIE_CAPY_OPEN_ON_ADS: "1" }),
  { waitOnAds: false, openOnAds: true, retryMs: 1000, waitMs: 600_000, keepaliveMs: 60_000 });
  assert.equal(resolveAdsResumeConfig({}, { MAGPIE_CAPY_WAIT_ON_ADS: "yes" }).waitOnAds, false);
});

test("线程链接只用编码后的编号，不带组织、查询或上游正文", () => {
  const link = capyThreadUrl("demo/a b?#", "private-org");
  assert.equal(link, "https://capy.ai/threads/demo%2Fa%20b%3F%23");
  const error = enrichAdsNotLoadedError(new Error("private upstream"), { jamId: "jam_demo", waitedMs: 1250 });
  assertAd(error);
  assert.equal(error.message, createAdsNotLoadedError({ threadUrl: url, waitedSec: 1.25 }).message);
  assert.doesNotMatch(error.message, /private/u);
  const unsafe = "https://example.invalid/threads/jam_demo?auth=private#fragment";
  const rejected = enrichAdsNotLoadedError(new Error(unsafe), { jamId: unsafe });
  assert.equal(rejected.message, createAdsNotLoadedError().message);
});

for (const openOnAds of [false, true]) {
  test("关闭等待直接抛出 403，打开浏览器失败也不替换错误 openOnAds=" + openOnAds, async () => {
    const opened = [];
    let attempts = 0;
    const stream = runWithAdsResume({
      jamId: "jam_demo", config: { waitOnAds: false, openOnAds },
      async *attempt() { attempts++; throw adsNotLoadedError(); },
      onOpenUrl(link) { opened.push(link); throw new Error("no browser"); },
    });
    await assert.rejects(stream.next(), assertAd);
    assert.equal(attempts, 1);
    assert.deepEqual(opened, openOnAds ? [url] : []);
  });
}

for (const output of [answer, thinking, tool, { type: "final", text: "已交付" }]) {
  test("已交付 " + output.type + " 后广告错误不再重试或打开网页", async () => {
    const opened = [];
    let attempts = 0;
    const stream = runWithAdsResume({
      jamId: "jam_demo", config, onOpenUrl: link => opened.push(link),
      async *attempt() { attempts++; yield output; yield adError(); },
    });
    assert.equal((await stream.next()).value, output);
    await assert.rejects(stream.next(), assertAd);
    assert.equal(attempts, 1);
    assert.deepEqual(opened, []);
  });
}

test("等待超时按真实经过秒数提示，仅弹窗一次，短重试不挤掉保活", async t => {
  const tick = clock(t);
  const opened = [], events = [];
  let attempts = 0, refreshes = 0;
  const stream = runWithAdsResume({
    jamId: "jam_demo", config: { ...config, retryMs: 1000, keepaliveMs: 1500 },
    onOpenUrl: link => opened.push(link), onBeforeRetry: () => refreshes++,
    async *attempt() { attempts++; throw adsNotLoadedError(); },
  });
  const result = assert.rejects(async () => {
    for await (const event of stream) events.push(event);
  }, error => assertAd(error) && /已等待 5 秒/u.test(error.message));
  for (let i = 0; i < 10; i++) await tick(500);
  await result;
  assert.equal(attempts, 5);
  assert.equal(refreshes, 4);
  assert.deepEqual(events, [heartbeat, heartbeat, heartbeat]);
  assert.deepEqual(opened, [url]);
});

for (const refreshing of [false, true]) {
  test("广告" + (refreshing ? "换票挂起" : "等待") + "时取消，无须推进时钟且清除定时器和监听器", async t => {
    const tick = clock(t);
    const timers = new Set();
    const schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout;
    t.mock.method(globalThis, "setTimeout", (fn, ms) => {
      const timer = schedule(() => { timers.delete(timer); fn(); }, ms);
      timers.add(timer);
      return timer;
    });
    t.mock.method(globalThis, "clearTimeout", timer => { timers.delete(timer); cancel(timer); });
    const controller = new AbortController();
    let attempts = 0, refreshes = 0;
    const stream = runWithAdsResume({
      jamId: "jam_demo", signal: controller.signal, config: { ...config, keepaliveMs: 3000, openOnAds: false },
      async *attempt() { attempts++; throw adsNotLoadedError(); },
      onBeforeRetry() { refreshes++; return new Promise(() => {}); },
    });
    const read = stream.next();
    await tick(refreshing ? 2000 : 0);
    assert.equal(timers.size, 1);
    controller.abort("cancelled");
    await assert.rejects(read, { name: "AbortError" });
    assert.equal(timers.size, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await tick(10_000);
    assert.equal(attempts, 1);
    assert.equal(refreshes, Number(refreshing));
  });
}

// 走实际的回合复用、短票缓存、广告预检和最终提交，只有网络与浏览器使用替身。
function fixture({ adsResume = config, streamKeepaliveMs, bridge = false } = {}) {
  let n = 0;
  const session = { accountId: "demo", uid: "user", orgId: "org", clientId: "client", clerk: { sessionId: "demo" } };
  const log = { opened: [], sent: [], created: [], streams: [], interrupts: [], tickets: [], ads: [], public: [] };
  const conversations = new ConversationRegistry();
  const app = {
    async sessionJwt() {
      const ticket = "sample-" + log.tickets.length;
      log.tickets.push(ticket);
      return ticket;
    },
    async createJam(jwt, orgId, input) {
      log.created.push(input);
      return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
    },
    async getThreadAd(jwt, orgId, jamId) { log.ads.push({ jwt, jamId }); },
    async getJam() { return { id: "jam_demo", status: "idle" }; },
    async getJamEvents() { return []; },
    async interruptJam(jwt, orgId, jamId) { log.interrupts.push(jamId); },
    async sendMessage(jwt, orgId, jamId, input) {
      log.sent.push({ jwt, jamId, input });
      if (log.sent.length <= fx.rejectSends) throw adsNotLoadedError();
      return { id: "sent", deduped: false };
    },
  };
  const options = {
    app, conversations, adsResume, streamKeepaliveMs,
    ids: { ulid: () => "demo", uuid: () => "request-" + n++ }, clock: { now: () => Date.now() },
    tools: new PromptToolBridge(), toolsEnabled: true,
    toolBridge: bridge ? new ToolBridgeHub() : undefined,
    openUrl: link => log.opened.push(link),
    device: { async ensure() { return { id: "device" }; } },
    realtime: {
      async *stream(params) {
        log.streams.push(params.jamId);
        params.onSubscribed?.();
        yield* fx.events(params);
      },
    },
    publicApi: {
      async *streamThread(_, jamId, signal) {
        log.public.push(jamId);
        yield* fx.frames(signal);
      },
    },
  };
  const chat = new ChatUseCase(options);
  const messages = [{ role: "user", content: "first" }, { role: "assistant", content: answer.text },
    { role: "user", content: "second" }];
  const fx = {
    app, chat, options, log, rejectSends: 0, events: () => [answer, done], frames: assert.fail,
    stream(count = 1, signal) {
      return chat.stream(session, {
        model: meta.model, messages: messages.slice(0, count),
        ...bridge ? { tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }] } : {},
      }, { signal, conversation: { sessionId: "chat" }, responseId: "resp_" + count });
    },
    async first() {
      assert.deepEqual(await Array.fromAsync(fx.stream()), [answer, done]);
      const entry = conversations.getResponse("resp_1");
      assert.equal(entry.jamId, "jam_demo");
      return entry;
    },
  };
  return fx;
}

test("复用发送被拦时保持 SSE 和原租约，强刷后预检，沿用同一线程和 clientKey", async t => {
  const tick = clock(t);
  let enabled = false;
  const fx = fixture({ adsResume: () => ({ ...config, waitOnAds: enabled }) });
  const { log, options } = fx;
  const entry = await fx.first();
  enabled = true;
  fx.rejectSends = 1;
  const read = encodeChatStream(sanitizeMessageUserStream(fx.stream(3)), meta).text();
  await tick(1000);
  assert.equal(entry.busy, true);
  assert.deepEqual(log.opened, [url]);
  assert.equal(log.sent.length, 1);
  await tick(1000);
  const sse = await read;
  assert.ok(sse.startsWith(comment));
  assert.equal(sse.replaceAll(comment, ""), await encodeChatStream(source([answer, done]), meta).text());
  assert.equal(log.created.length, 1);
  assert.equal(log.sent.length, 2);
  assert.ok(log.sent[0].input.clientKey);
  assert.deepEqual(log.sent[0].input, log.sent[1].input);
  assert.deepEqual(log.sent.map(s => s.jamId), ["jam_demo", "jam_demo"]);
  assert.deepEqual(log.tickets, ["sample-0", "sample-1"]);
  assert.deepEqual(log.sent.map(s => s.jwt), log.tickets);
  assert.deepEqual(log.ads, log.tickets.map(jwt => ({ jwt, jamId: "jam_demo" })));
  assert.deepEqual(log.interrupts, []);
  assert.equal(options.conversations.getResponse("resp_3"), entry);
  assert.equal(entry.sentCount, 3);
  assert.equal(entry.busy, false);
});

test("复用失败默认立即带链接退出，释放但保留原映射，下一回合可以热开启", async t => {
  const tick = clock(t);
  let enabled = false;
  const fx = fixture({ adsResume: () => ({ ...config, waitOnAds: enabled, openOnAds: false }) });
  const entry = await fx.first();
  fx.rejectSends = 2;
  await assert.rejects(fx.stream(3).next(), assertAd);
  assert.equal(entry.busy, false);
  assert.equal(entry.sentCount, 1);
  assert.equal(fx.options.conversations.getResponse("resp_1"), entry);
  assert.equal(fx.log.sent.length, 1);
  enabled = true;
  const output = Array.fromAsync(fx.stream(3));
  await tick(1000);
  await tick(1000);
  assert.deepEqual((await output).filter(e => e.type !== "keepalive"), [answer, done]);
  assert.deepEqual(fx.log.opened, []);
  assert.deepEqual(fx.log.interrupts, []);
  assert.equal(fx.log.created.length, 1);
  assert.equal(fx.options.conversations.getResponse("resp_3"), entry);
});

for (const path of ["realtime", "bridge", "failed", "public"]) {
  test("已受理后遇到广告错误仅重新订阅原线程，完整返回 " + path, async t => {
    const tick = clock(t);
    const fx = fixture({ bridge: path === "bridge" });
    const { app, log, options } = fx;
    const isPublic = path === "public";
    fx.events = () => {
      if (isPublic) return [done];
      if (log.streams.length > 1) return [answer, done];
      return path === "failed" ? [{ type: "failed" }] : [adError()];
    };
    app.getJam = async () => ({ status: "failed" });
    app.getJamEvents = async () => [{ kind: "error", payload: { code: "ads_not_loaded" } }];
    fx.frames = () => log.public.length === 1
      ? [{ event: "error", data: JSON.stringify({ code: "ads_not_loaded" }) }]
      : [{ event: "assistant", data: JSON.stringify({ callId: "id", text: answer.text }) }, { event: "done" }];
    const output = Array.fromAsync(fx.stream());
    await tick(1000);
    await tick(1000);
    const events = await output;
    assert.deepEqual(events[0], heartbeat);
    assert.deepEqual(events.filter(e => e.type !== "keepalive"),
      isPublic ? [answer, { type: "final", text: answer.text }, done] : [answer, done]);
    assert.equal(log.created.length, 1);
    assert.deepEqual(log.sent, []);
    assert.deepEqual(log.opened, [url]);
    assert.deepEqual(log.interrupts, []);
    assert.deepEqual(log.streams, isPublic ? ["jam_demo"] : ["jam_demo", "jam_demo"]);
    assert.deepEqual(log.public, isPublic ? ["jam_demo", "jam_demo"] : []);
    assert.deepEqual(log.ads, [{ jwt: "sample-1", jamId: "jam_demo" }]);
    assert.equal(options.conversations.getResponse("resp_1").busy, false);
    if (options.toolBridge) assert.equal(options.toolBridge.sessionOf("jam_demo"), null);
  });
}

test("同轮跨越发送和读取拦截只打开一次，读取时不重发成功的投递", async t => {
  const tick = clock(t);
  const fx = fixture();
  const entry = await fx.first();
  fx.rejectSends = 1;
  fx.events = async function* () {
    if (fx.log.streams.length === 2) throw adsNotLoadedError();
    yield answer;
    yield done;
  };
  const output = Array.fromAsync(fx.stream(3));
  for (let i = 0; i < 4; i++) await tick(1000);
  assert.deepEqual((await output).filter(e => e.type !== "keepalive"), [answer, done]);
  assert.deepEqual(fx.log.opened, [url]);
  assert.equal(fx.log.sent.length, 2);
  assert.equal(fx.log.tickets.length, 3);
  assert.deepEqual(fx.log.interrupts, []);
  assert.equal(entry.sentCount, 3);
});

test("公共流与实时流部分输出后仅交付带链接的错误，不重放、不误中断", async () => {
  for (const isPublic of [false, true]) {
    const fx = fixture();
    fx.events = () => isPublic ? [done] : [thinking, adError()];
    fx.frames = () => [
      { event: "assistant", data: JSON.stringify({ callId: "x", text: answer.text }) },
      { event: "error", data: JSON.stringify({ message: "Ads pay for this free model" }) },
    ];
    const events = await Array.fromAsync(fx.stream());
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], isPublic ? answer : thinking);
    assertAd(events[1].error);
    assert.deepEqual(fx.log.opened, []);
    assert.deepEqual(fx.log.interrupts, []);
    assert.equal(fx.log.streams.length, 1);
  }
});

test("广告续订前只收到控制帧仍可续订，续订被拒绝后不绑定响应引用", async t => {
  const tick = clock(t);
  const fx = fixture();
  fx.events = () => [heartbeat, { type: "usage", usage: { inputTokens: 5 } }, { type: "compact" }, adError()];
  const output = Array.fromAsync(fx.stream());
  for (let i = 0; i < 5; i++) await tick(1000);
  const events = await output;
  assertAd(events.at(-1).error);
  assert.ok(events.slice(0, -1).every(event => event.type === "keepalive"));
  assert.equal(fx.options.conversations.responses.size, 0);
  assert.equal(fx.log.streams.length, 3);
  assert.deepEqual(fx.log.interrupts, []);
});

test("广告等待期间取消不会中断远端或释放错误的会话", async t => {
  const tick = clock(t);
  const fx = fixture();
  const entry = await fx.first();
  fx.events = () => [adError()];
  const controller = new AbortController();
  const read = fx.stream(3, controller.signal).next();
  await tick(0);
  assert.equal(entry.busy, true);
  controller.abort();
  await assert.rejects(read, { name: "AbortError" });
  await tick(6000);
  assert.equal(fx.options.conversations.getResponse("resp_1"), entry);
  assert.equal(entry.busy, false);
  assert.equal(entry.sentCount, 1);
  assert.deepEqual(fx.log.interrupts, []);
  assert.equal(fx.log.sent.length, 1);
  assert.equal(fx.log.tickets.length, 1);
});

test("云端压缩空边界静默期间多次保活，只有一次订阅与投递", async t => {
  const tick = clock(t);
  const fx = fixture({ streamKeepaliveMs: 15 });
  const entry = await fx.first();
  const gate = Promise.withResolvers();
  fx.events = async function* () {
    yield { type: "compact", triggeredBy: "auto" };
    yield { type: "empty_run_end" };
    await gate.promise;
    yield answer;
    yield done;
  };
  const stream = fx.stream(3);
  for (let i = 0; i < 2; i++) {
    const read = stream.next();
    await tick(15);
    assert.deepEqual((await read).value, heartbeat);
  }
  gate.resolve();
  assert.deepEqual(await Array.fromAsync(stream), [answer, done]);
  assert.equal(entry.sentCount, 3);
  assert.equal(fx.log.sent.length, 1);
  assert.equal(fx.log.streams.length, 2);
  assert.deepEqual(fx.log.interrupts, []);
});

test("公共流静默时默认 15 秒保活，提前关闭唤醒挂起的读取", async t => {
  const tick = clock(t);
  const fx = fixture();
  let closed = 0;
  fx.events = () => [done];
  fx.frames = async function* (signal) {
    try { await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })); }
    finally { closed++; }
  };
  const stream = fx.stream();
  const first = stream.next();
  await tick(15_000);
  assert.deepEqual((await first).value, heartbeat);
  await stream.return();
  await nextTurn();
  assert.equal(closed, 1);
  assert.deepEqual(fx.log.interrupts, ["jam_demo"]);
});

test("禁用静默保活不改变长思考后的输出", async t => {
  const tick = clock(t);
  const fx = fixture({ streamKeepaliveMs: 0 });
  const gate = Promise.withResolvers();
  fx.events = async function* () { yield thinking; await gate.promise; yield answer; yield done; };
  const output = Array.fromAsync(fx.stream());
  await tick(60_000);
  gate.resolve();
  assert.deepEqual(await output, [thinking, answer, done]);
});

test("普通 403 直接上抛，不能触发广告等待或弹窗", async () => {
  const error = new CapyError("region_unsupported", "不可用");
  const opened = [];
  const stream = runWithAdsResume({
    jamId: "jam_demo", config, async attempt() { throw error; }, onOpenUrl: link => opened.push(link),
  });
  await assert.rejects(stream.next(), value => value === error);
  assert.deepEqual(opened, []);
});

test("关闭等待的实时错误帧带线程链接，只按显式选项打开一次", async () => {
  const fx = fixture({ adsResume: { waitOnAds: false, openOnAds: true } });
  fx.events = () => [adError()];
  const events = await Array.fromAsync(fx.stream());
  assert.equal(events.length, 1);
  assertAd(events[0].error);
  assert.deepEqual(fx.log.opened, [url]);
  assert.deepEqual(fx.log.interrupts, []);
  assert.deepEqual(fx.log.public, []);
});

test("换票超过广告窗口后保留原 403，迟到的票不能继续预检或发送", async t => {
  const tick = clock(t);
  const fx = fixture();
  const entry = await fx.first();
  const refresh = Promise.withResolvers();
  fx.app.sessionJwt = () => refresh.promise;
  fx.rejectSends = 1;
  const result = assert.rejects(Array.fromAsync(fx.stream(3)), error => assertAd(error) && /已等待 5 秒/u.test(error.message));
  for (let i = 0; i < 5; i++) await tick(1000);
  await result;
  assert.equal(entry.busy, false);
  refresh.resolve("late");
  await nextTurn();
  assert.equal(fx.log.ads.length, 1);
  assert.equal(fx.log.sent.length, 1);
  assert.deepEqual(fx.log.interrupts, []);
});

test("自动压缩续流明确返回广告错误，结束原订阅后才续订，旧期限不会中断新流", async t => {
  const tick = clock(t);
  const fx = fixture();
  const entry = await fx.first();
  fx.options.cloudCompactionWaitMs = 100;
  let active = 0;
  const overlap = [];
  fx.events = async function* ({ signal }) {
    overlap.push(++active);
    try {
      if (fx.log.streams.length === 2) {
        yield { type: "compact", triggeredBy: "auto" };
        yield { type: "empty_run_end" };
        yield adError();
      } else {
        assert.equal(signal.aborted, false);
        yield answer;
        yield done;
      }
    } finally {
      active--;
    }
  };
  const result = Array.fromAsync(fx.stream(3));
  await tick(1000);
  assert.equal(active, 0);
  await tick(1000);
  assert.deepEqual((await result).filter(e => e.type !== "keepalive"), [answer, done]);
  assert.deepEqual(overlap, [1, 1]);
  assert.equal(active, 0);
  assert.equal(fx.log.sent.length, 1);
  assert.deepEqual(fx.log.interrupts, []);
  assert.equal(entry.sentCount, 3);
});

test("用量通知不推迟下游保活，恢复输出后停止心跳", async t => {
  const tick = clock(t);
  const fx = fixture({ streamKeepaliveMs: 10 });
  const usage = Promise.withResolvers(), reply = Promise.withResolvers();
  fx.events = async function* () {
    await usage.promise;
    yield { type: "usage", usage: { outputTokens: 1 } };
    await reply.promise;
    yield answer;
    yield done;
  };
  const stream = fx.stream();
  const first = stream.next();
  await tick(8);
  usage.resolve();
  await tick(2);
  assert.deepEqual((await first).value, heartbeat);
  reply.resolve();
  assert.deepEqual(await Array.fromAsync(stream), [answer, done]);
  assert.deepEqual(fx.log.interrupts, []);
});
