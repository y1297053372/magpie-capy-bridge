import test from "node:test";
import assert from "node:assert/strict";
import { CapyError } from "../src/capy/domain/errors.mjs";
import { applyResponseOptions, parseResponseOptions, responseFormatDirective } from "../src/capy/application/request-options.mjs";
import { encodeChatStream, encodeCompletion } from "../src/capy/protocol/openai.mjs";
import { encodeResponsesCompletion, encodeResponsesStream } from "../src/capy/protocol/responses.mjs";

async function* eventsOf(list) {
  for (const event of list) yield event;
}

async function collect(events) {
  const out = [];
  for await (const event of events) out.push(event);
  return out;
}

function invalid(message) {
  return (error) => error instanceof CapyError && error.kind === "invalid_request" && error.status === 400 && message.test(error.message);
}

test("parseResponseOptions：默认值/默认参数接受，不产生任何约束", () => {
  const options = parseResponseOptions({
    temperature: 1, top_p: 1, presence_penalty: 0, frequency_penalty: 0,
    n: 1, logprobs: false, user: "u1", stop: null,
  });
  assert.equal(options.maxOutputTokens, undefined);
  assert.deepEqual(options.stopSequences, []);
  assert.equal(options.responseFormat, undefined);
  assert.deepEqual(options.ignoredParameters, []);
});

for (const [name, min, max, defaultValue, value, routes] of [
  ["temperature", 0, 2, 1, 0.7, [false, true]],
  ["top_p", 0, 1, 1, 0.9, [false, true]],
  ["presence_penalty", -2, 2, 0, -0.5, [false]],
  ["frequency_penalty", -2, 2, 0, 0.5, [false]],
]) {
  test(name + " 合法非默认值兼容忽略，严格模式和非法值返回 400", () => {
    for (const responses of routes) {
      const parse = (input, strictParams) => parseResponseOptions({ [name]: input }, { responses, strictParams });
      assert.deepEqual(parse(defaultValue, true).ignoredParameters, []);
      for (const number of [min, value, max]) {
        if (number === defaultValue) continue;
        assert.deepEqual(parse(number).ignoredParameters, [name]);
        assert.throws(() => parse(number, true), invalid(new RegExp("不支持自定义 " + name)));
      }
      for (const input of [min - 0.01, max + 0.01, Infinity, -Infinity, NaN, null, true, false, "", "0", "1", {}, [], [1]]) {
        for (const strict of [false, true])
          assert.throws(() => parse(input, strict), invalid(new RegExp(name + ".*有限数字")));
      }
    }
  });
}

test("parseResponseOptions：兼容模式仍拒绝多回复、概率、偏置、种子和非法格式", () => {
  assert.throws(() => parseResponseOptions({ n: 2 }), invalid(/n=1/));
  assert.throws(() => parseResponseOptions({ logprobs: true }), invalid(/logprobs/));
  assert.throws(() => parseResponseOptions({ top_logprobs: 3 }), invalid(/logprobs/));
  assert.throws(() => parseResponseOptions({ logit_bias: { "1": 2 } }), invalid(/logit_bias/));
  assert.throws(() => parseResponseOptions({ seed: 42 }), invalid(/seed/));
  assert.throws(() => parseResponseOptions({ response_format: { type: "weird" } }), invalid(/response_format/));
  assert.throws(() => parseResponseOptions({ max_tokens: 0 }), invalid(/max_tokens/));
});

test("parseResponseOptions：max_tokens/max_completion_tokens/stop/response_format 转成可执行选项", () => {
  assert.equal(parseResponseOptions({ max_tokens: 64 }).maxOutputTokens, 64);
  assert.equal(parseResponseOptions({ max_tokens: 64, max_completion_tokens: 32 }).maxOutputTokens, 32);
  assert.deepEqual(parseResponseOptions({ stop: "END" }).stopSequences, ["END"]);
  assert.deepEqual(parseResponseOptions({ stop: ["a", "b", ""] }).stopSequences, ["a", "b"]);
  assert.deepEqual(parseResponseOptions({ response_format: { type: "json_object" } }).responseFormat, { type: "json_object" });
  const schema = { type: "object", properties: { ok: { type: "boolean" } } };
  assert.deepEqual(parseResponseOptions({ response_format: { type: "json_schema", json_schema: { name: "x", schema } } }).responseFormat, { type: "json_schema", schema });
  assert.equal(parseResponseOptions({ response_format: { type: "text" } }).responseFormat, undefined);
  assert.equal(parseResponseOptions({ max_output_tokens: 50 }, { responses: true }).maxOutputTokens, 50);
  assert.deepEqual(parseResponseOptions({ text: { format: { type: "json_object" } } }, { responses: true }).responseFormat, { type: "json_object" });
  assert.match(responseFormatDirective({ type: "json_object" }), /JSON 对象/);
  assert.match(responseFormatDirective({ type: "json_schema", schema }), /JSON Schema/);
  assert.equal(responseFormatDirective(undefined), "");
});

test("applyResponseOptions：stop 序列跨分片命中后截断并以 finishReason=stop 收尾，且关闭上游", async () => {
  let closed = false;
  async function* source() {
    try {
      yield { type: "delta", text: "hello WO" };
      yield { type: "delta", text: "RLD tail" };
      yield { type: "done" };
      await new Promise(() => {});
    } finally {
      closed = true;
    }
  }
  const out = await collect(applyResponseOptions(source(), { stopSequences: ["WORLD"] }));
  const text = out.filter((e) => e.type === "delta").map((e) => e.text).join("");
  assert.equal(text, "hello ");
  const last = out[out.length - 1];
  assert.equal(last.type, "done");
  assert.equal(last.finishReason, "stop");
  assert.equal(closed, true);
});

test("applyResponseOptions：未命中 stop 时尾缓冲会在 done 前完整吐出", async () => {
  const out = await collect(applyResponseOptions(eventsOf([
    { type: "delta", text: "abc" },
    { type: "delta", text: "def" },
    { type: "done" },
  ]), { stopSequences: ["ZZZZ"] }));
  assert.equal(out.filter((e) => e.type === "delta").map((e) => e.text).join(""), "abcdef");
  assert.equal(out[out.length - 1].type, "done");
  assert.equal(out[out.length - 1].finishReason, undefined);
});

test("applyResponseOptions：maxOutputTokens 近似截断文本并以 finishReason=length 收尾", async () => {
  const out = await collect(applyResponseOptions(eventsOf([
    { type: "delta", text: "aaaa bbbb cccc dddd eeee" },
    { type: "delta", text: "more text" },
    { type: "done" },
  ]), { maxOutputTokens: 3 }));
  const text = out.filter((e) => e.type === "delta").map((e) => e.text).join("");
  assert.ok(text.length > 0 && text.length < "aaaa bbbb cccc dddd eeee".length);
  assert.ok(text.length <= 12, "3 tokens 的非 CJK 文本不应超过 12 个字符");
  const last = out[out.length - 1];
  assert.equal(last.type, "done");
  assert.equal(last.finishReason, "length");
});

for (const [name, parts, options, expected, finish] of [
  ["多个英文分片共享预算", ["a", "b", "c", "d", "e"], { maxOutputTokens: 1 }, "abcd", "length"],
  ["未命中 stop 的尾部也受预算限制", ["甲乙丙"], { maxOutputTokens: 1, stopSequences: ["ABCDEF"] }, "甲", "length"],
  ["长度早于 stop", ["甲乙END"], { maxOutputTokens: 1, stopSequences: ["END"] }, "甲", "length"],
  ["跨片 stop 先到", ["甲E", "ND乙"], { maxOutputTokens: 3, stopSequences: ["END"] }, "甲", "stop"],
  ["多字节文本不会被截为半个字符", ["🌏", "🌍🌎🌏🌍"], { maxOutputTokens: 1, stopSequences: ["XX"] }, "🌏🌍🌎🌏", "length"],
]) {
  test(`停止条件：${name}`, async () => {
    const events = await collect(applyResponseOptions(eventsOf([
      { type: "reasoning", text: "END" },
      ...parts.map(text => ({ type: "delta", text })),
      { type: "done" },
    ]), options));
    assert.deepEqual(events[0], { type: "reasoning", text: "END" });
    assert.equal(events.filter(e => e.type === "delta").map(e => e.text).join(""), expected);
    assert.deepEqual(events.filter(e => e.type === "done"), [{ type: "done", finishReason: finish }]);
  });
}

test("applyResponseOptions：没有约束时原样透传；工具事件前会先吐出暂存文本", async () => {
  const plain = [{ type: "delta", text: "hi" }, { type: "done" }];
  assert.deepEqual(await collect(applyResponseOptions(eventsOf(plain), {})), plain);
  const out = await collect(applyResponseOptions(eventsOf([
    { type: "delta", text: "abc" },
    { type: "tool", calls: [{ id: "call_1", name: "read", arguments: "{}" }] },
  ]), { stopSequences: ["ZZZZ"] }));
  assert.deepEqual(out.map((e) => e.type), ["delta", "tool"]);
  assert.equal(out[0].text, "abc");
});

function sseData(text) {
  return text.split("\n\n").filter((block) => block.startsWith("data: ")).map((block) => block.slice(6)).filter((data) => data !== "[DONE]").map((data) => JSON.parse(data));
}

test("协议层：finishReason=length 映射为 chat 的 finish_reason=length 与 Responses 的 incomplete", async () => {
  const meta = { id: "x", model: "m", created: 1 };
  const chat = encodeChatStream(eventsOf([
    { type: "delta", text: "hi" },
    { type: "done", finishReason: "length" },
  ]), meta, { promptTokens: 1, estimateCompletionTokens: () => 1 });
  const chunks = sseData(await chat.text());
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);
  assert.equal(finish.choices[0].finish_reason, "length");

  const completion = await encodeCompletion("x", "m", 1, "hi", undefined, "", "length").json();
  assert.equal(completion.choices[0].finish_reason, "length");

  const resp = await encodeResponsesCompletion({ id: "r", model: "m", createdAt: 1, text: "hi", finishReason: "length" }).json();
  assert.equal(resp.status, "incomplete");
  assert.equal(resp.incomplete_details.reason, "max_output_tokens");

  const rs = encodeResponsesStream(eventsOf([
    { type: "delta", text: "hi" },
    { type: "done", finishReason: "length" },
  ]), { id: "r", model: "m", created: 1 }, { estimateCompletionTokens: () => 1 });
  const raw = await rs.text();
  assert.match(raw, /event: response\.incomplete/);
  assert.match(raw, /"status":"incomplete"/);
  assert.match(raw, /"reason":"max_output_tokens"/);
});

test("usage 输出：Chat Completions 与 Responses 都带上 cache write 与 reasoning tokens", async () => {
  const chat = await encodeCompletion("x", "m", 1, "hi", { promptTokens: 100, completionTokens: 20, cachedTokens: 30, cacheWriteTokens: 12, reasoningTokens: 7 }).json();
  assert.deepEqual(chat.usage, {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 12 },
    completion_tokens_details: { reasoning_tokens: 7 },
  });
  const chatPlain = await encodeCompletion("x", "m", 1, "hi", { promptTokens: 100, completionTokens: 20 }).json();
  assert.equal(chatPlain.usage.prompt_tokens_details, undefined);
  assert.equal(chatPlain.usage.completion_tokens_details, undefined);

  const resp = await encodeResponsesCompletion({ id: "r", model: "m", createdAt: 1, text: "hi", usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 30, cacheWriteTokens: 12, reasoningTokens: 7 } }).json();
  assert.equal(resp.usage.input_tokens_details.cached_tokens, 30);
  assert.equal(resp.usage.input_tokens_details.cache_write_tokens, 12);
  assert.equal(resp.usage.output_tokens_details.reasoning_tokens, 7);
});
