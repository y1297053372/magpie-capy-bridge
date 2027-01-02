import assert from "node:assert/strict";
import test from "node:test";
import { applyResponseOptions, parseResponseOptions, responseFormatDirective } from "../src/capy/application/request-options.mjs";
import { guardRegionRefusalStream } from "../src/capy/application/response-guards.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";
import {
  encodeChatStream, encodeCompletion, encodeToolCallCompletion, encodeToolCallStream, parseChatRequest,
} from "../src/capy/protocol/openai.mjs";
import {
  encodeResponsesCompletion, encodeResponsesStream, encodeResponsesToolStream, parseResponsesRequest,
} from "../src/capy/protocol/responses.mjs";
import { decodeSseStream, SseParser } from "../src/capy/protocol/sse.mjs";
import { buildTurnInput } from "../src/capy/application/turn-projection.mjs";

const meta = { model: "m", id: "audit", created: 1 };
const call = { id: "c1", name: "read", arguments: "{}" };
const user = { role: "user", content: "ok" };
const chat = messages => parseChatRequest({ model: "m", messages }).messages;
const responses = (input, instructions) => parseResponsesRequest({ model: "m", input, instructions }).messages;
const invalid = error => error instanceof CapyError && error.kind === "invalid_request";
const invalid400 = error => invalid(error) && error.status === 400;

test("Chat 和 Responses 文本块别名产生一致的提醒、真实提问与工具关系", () => {
  for (const type of ["text", "input_text", "output_text"]) {
    const content = text => [{ type, text }];
    const messages = [
      { role: "user", content: content("job_list") },
      { role: "user", content: content("请解释 job_list") },
      { role: "assistant", content: content("answer") },
      { role: "tool", tool_call_id: "call", content: content("result") },
    ];
    const left = chat(messages), right = responses(messages);
    assert.deepEqual(left, right);
    assert.ok(left.every(m => m.content[0].type === "text"));
    assert.deepEqual(buildTurnInput(left).map(f => f.intent), ["context", "instruction", "reply", "tool"]);
    assert.equal(buildTurnInput(left)[0].contextKind, "background");
  }
});

for (const [name, parse] of [["Chat", chat], ["Responses", responses]]) {
  test(name + " 拒绝畸形消息与 content，不静默丢掉部分输入", () => {
    for (const item of [null, 1, "text", [], { role: "unknown", content: "?" }])
      assert.throws(() => parse([user, item]), invalid, JSON.stringify(item));
    for (const content of [42, {}, [null], [[{ type: "text", text: "nested" }]],
      [{ type: "input_text", text: 3 }], [{ type: "image_url", image_url: {} }],
      [{ type: "input_image", image_url: "   " }], [{ type: "input_file", filename: "empty.txt" }]])
      assert.throws(() => parse([{ ...user, content }]), invalid, JSON.stringify(content));
  });

  test(name + " 多模态保留嵌套图片地址、文件地址及内联数据", () => {
    const image = "https://example.org/img.png";
    const file = "https://example.org/doc.pdf";
    const [message] = parse([{ ...user, content: [
      { type: "image_url", image_url: { url: image } },
      { type: "input_image", image_url: image },
      { type: "input_file", filename: "doc.pdf", file_url: file },
      { type: "file", file: { filename: "note.txt", media_type: "text/plain", file_data: "YQ==" } },
    ] }]);
    const [a, b, c, d] = message.content;
    assert.deepEqual([a.url, b.url, c.url, c.name], [image, image, file, "doc.pdf"]);
    assert.deepEqual(d, { type: "file", name: "note.txt", mediaType: "text/plain", data: "YQ==" });
  });
}

test("Responses instructions 不能替代空 input，也不把忽略的历史项当消息", () => {
  for (const input of [[], [{ type: "reasoning" }, { type: "item_reference" }]])
    assert.throws(() => responses(input, "system"), invalid);
  assert.deepEqual(responses([{ type: "reasoning" }, user], "system"), [{ role: "system", content: "system" }, user]);
});

test("Responses 超长消息数组转换不依赖函数实参数量限制", () => {
  const history = Array(150000).fill(user);
  const messages = responses(history, "system");
  assert.equal(messages.length, history.length + 1);
  assert.deepEqual(messages.at(-1), user);
});

const chatArgs = value => chat([{ role: "assistant", content: null, tool_calls: [
  { id: call.id, type: "function", function: { name: call.name, arguments: value } },
] }])[0].toolCalls[0].arguments;
const responseArgs = value => responses([
  { type: "function_call", call_id: call.id, name: call.name, arguments: value },
])[0].toolCalls[0].arguments;
const responseOutput = output => responses([{ type: "function_call_output", call_id: call.id, output }])[0].content;

for (const [name, convert] of [["Chat tool_calls", chatArgs], ["Responses function_call", responseArgs],
  ["Responses function_call_output", responseOutput]]) {
  test(name + " 原样传递字符串，无法序列化时返回 invalid_request", () => {
    assert.equal(convert("{partial"), "{partial");
    assert.equal(convert({ x: 1 }), '{"x":1}');
    const cyclic = {};
    cyclic.self = cyclic;
    for (const bad of [cyclic, { x: 1n }, { toJSON: () => undefined }])
      assert.throws(() => convert(bad), invalid);
  });
}

test("Responses 保留工具结果中的图文和文件，纯文本数组仍拼接成字符串", () => {
  const text = { type: "input_text", text: "see" };
  const url = "https://example.org/image.png";
  assert.equal(responseOutput(["a", text, { type: "refusal", refusal: "b" }]), "a\nsee\nb");
  assert.deepEqual(responseOutput([text, { type: "input_image", image_url: url },
    { type: "input_file", file_data: "YQ==" }]), [
    { type: "text", text: "see" }, { type: "image_url", url }, { type: "file", data: "YQ==" },
  ]);
});

test("无法转成字符串的 role/type 和稀疏数组也走 invalid_request", () => {
  const malformed = { toString: null };
  assert.throws(() => chat([{ role: malformed, content: "x" }]), invalid);
  assert.throws(() => chat([{ ...user, content: [{ type: malformed }] }]), invalid);
  assert.throws(() => chat(Array(1)), invalid);
  assert.throws(() => chat([{ ...user, content: Array(1) }]), invalid);
  for (const output of [[[{ type: "text", text: "nested" }]], [{ type: "input_text", text: 42 }]])
    assert.throws(() => responseOutput(output), invalid);
});

async function* events(...items) {
  yield* items;
}

async function frames(response) {
  const decoded = [];
  for await (const { event, data } of decodeSseStream(response.body)) {
    if (data === "[DONE]") {
      decoded.push(data);
      continue;
    }
    const frame = JSON.parse(data);
    if (event) {
      assert.equal(frame.type, event);
      assert.equal(frame.sequence_number, decoded.length);
    }
    decoded.push(frame);
  }
  return decoded;
}

const done = { type: "done" };
const tool = { type: "tool", calls: [call] };
const delta = text => ({ type: "delta", text });
const reasoning = text => ({ type: "reasoning", text });
const chatUsage = async usage => (await encodeCompletion("a", "m", 1, "ok", usage).json()).usage;
const responsesUsage = async usage => (await encodeResponsesCompletion({ ...meta, createdAt: 1, usage }).json()).usage;

for (const [name, get, input, output] of [["Chat", chatUsage, "prompt_tokens", "completion_tokens"],
  ["Responses", responsesUsage, "input_tokens", "output_tokens"]]) {
  test(name + " 用量保留数字字符串、覆盖值 0 和明细 0", async () => {
    const usage = await get({ promptTokens: 12, promptTokensOverride: 0, completionTokens: "4",
      cachedTokens: "0", cacheWriteTokens: "3", reasoningTokens: "2" });
    assert.deepEqual(usage, {
      [input]: 0, [output]: 4, total_tokens: 4,
      [input + "_details"]: { cached_tokens: 0, cache_write_tokens: 3 },
      [output + "_details"]: { reasoning_tokens: 2 },
    });
    const zero = await get({ completionTokens: 4, completionTokensOverride: 0, cachedTokens: 0,
      cacheWriteTokens: 0, reasoningTokens: 0 });
    assert.equal(zero.total_tokens, 0);
    assert.deepEqual(zero[input + "_details"], { cached_tokens: 0, cache_write_tokens: 0 });
    assert.deepEqual(zero[output + "_details"], { reasoning_tokens: 0 });
  });

  test(name + " 缺省明细保持原形状，异常计数不生成 null 或错误总数", async () => {
    const empty = { [input]: 0, [output]: 0, total_tokens: 0 };
    if (name === "Responses")
      empty.output_tokens_details = { reasoning_tokens: 0 };
    assert.deepEqual(await get(), empty);
    for (const bad of [NaN, Infinity, "invalid", " ", 1.25, 1e308, true, {}, 1n]) {
      assert.deepEqual(await get({ promptTokens: bad, completionTokens: bad, cachedTokens: bad,
        cacheWriteTokens: bad, reasoningTokens: bad }), empty);
    }
    assert.equal((await get({ promptTokens: -1, completionTokens: -2 })).total_tokens, 0);
    assert.equal((await get({ promptTokensOverride: NaN, promptTokens: 2,
      completionTokensOverride: Infinity, completionTokens: 3 })).total_tokens, 5);
  });
}

test("Chat 流在没有估算器时也能用已知用量完成正文和工具调用", async () => {
  for (const last of [done, tool]) {
    const result = await frames(encodeChatStream(events(delta("ok"), last), meta, { promptTokens: 4, completionTokens: "2" }));
    assert.equal(result.at(-1), "[DONE]");
    assert.equal(result.at(-2).usage.total_tokens, 6);
    assert.equal(result.at(-3).choices[0].finish_reason, last === tool ? "tool_calls" : "stop");
  }
});

test("两种流的已知用量优先于估算，非法覆盖值不掩盖有效计数", async () => {
  const usage = { promptTokens: 2, completionTokens: 3, completionTokensOverride: NaN,
    reasoningTokens: 1, estimateCompletionTokens: () => 99 };
  const a = await frames(encodeChatStream(events(delta("ok"), done), meta, usage));
  const b = await frames(encodeResponsesStream(events(delta("ok"), done), meta, usage));
  assert.equal(a.at(-2).usage.total_tokens, 5);
  assert.equal(b.at(-1).response.usage.total_tokens, 5);
});

test("工具专用流与非流式输出的用量一致，包括显式零", async () => {
  const usage = { promptTokens: "1", completionTokens: 0, reasoningTokens: 0, cachedTokens: "0", cacheWriteTokens: 1 };
  const a = await frames(encodeToolCallStream(meta, [call], usage));
  const b = await frames(encodeResponsesToolStream(meta, [call], usage));
  assert.deepEqual(a.at(-2).usage, await chatUsage(usage));
  assert.deepEqual(b.at(-1).response.usage, await responsesUsage(usage));
});

for (const [name, encode] of [["Chat", encodeChatStream], ["Responses", encodeResponsesStream]]) {
  test(name + " 估算失败不截断终帧，释放上游一次", async () => {
    for (const estimateCompletionTokens of [true, () => { throw new Error("estimate failed"); }, () => NaN]) {
      let closed = 0;
      async function* input() {
        try {
          yield delta("ok");
          yield tool;
        } finally {
          closed++;
        }
      }
      const data = await frames(encode(input(), meta, { promptTokens: 1, estimateCompletionTokens }));
      const usage = name === "Chat" ? data.at(-2).usage : data.at(-1).response.usage;
      assert.equal(usage.total_tokens, 1);
      assert.equal(closed, 1);
    }
  });
}

test("Responses 流式估算各部分独立转成数字，保留显式 reasoning_tokens", async () => {
  const result = await frames(encodeResponsesStream(events(reasoning("ab"), delta("xyz"), done),
    meta, { estimateCompletionTokens: s => String(s.length) }));
  assert.equal(result.at(-1).response.usage.output_tokens, 5);
  const explicit = await frames(encodeResponsesStream(events(reasoning("ab"), delta("xyz"), done),
    meta, { reasoningTokens: 0, estimateCompletionTokens: s => s.length }));
  assert.equal(explicit.at(-1).response.usage.output_tokens_details.reasoning_tokens, 0);
});

test("Chat 正文、推理和并行调用在两种编码中都可还原", async () => {
  const calls = [call, { ...call, id: "c2", name: "list", arguments: "{raw" }];
  const stream = await frames(encodeChatStream(events(reasoning("想"), delta("前"), delta("文"),
    { type: "tool", calls }), meta));
  const choices = stream.slice(0, -1).map(frame => frame.choices[0]);
  assert.equal(choices.at(-1).finish_reason, "tool_calls");
  assert.equal(choices.map(c => c.delta.reasoning_content).join(""), "想");
  assert.equal(choices.map(c => c.delta.content).join(""), "前文");
  const tools = choices.flatMap(c => c.delta.tool_calls ?? []);
  assert.deepEqual(tools.map(t => t.index), [0, 1]);
  const body = await encodeToolCallCompletion("a", "m", 1, calls, {}, "前文", "想").json();
  const message = body.choices[0].message;
  assert.equal(message.content, "前文");
  assert.equal(message.reasoning_content, "想");
  assert.deepEqual(message.tool_calls, tools.map(({ index, ...t }) => t));
});

test("Responses 工具前的正文和推理保留原序，索引和最终条目逐项一致", async () => {
  const calls = [call, { ...call, id: "c2", name: "list" }];
  const input = [reasoning("想"), delta("前"), reasoning("法"), delta("文")];
  for (const prefix of [input, input.slice().reverse()]) {
    const stream = await frames(encodeResponsesStream(events(...prefix, { type: "tool", calls }), meta));
    const added = stream.filter(f => f.type === "response.output_item.added");
    const completed = stream.filter(f => f.type === "response.output_item.done");
    const output = stream.at(-1).response.output;
    assert.deepEqual(added.map(f => f.output_index), [0, 1, 2, 3]);
    assert.equal(completed.length, 4);
    for (const frame of completed)
      assert.deepEqual(frame.item, output[frame.output_index]);
    for (const frame of stream) {
      if (frame.item_id) assert.equal(frame.item_id, output[frame.output_index].id);
      if (frame.content_index !== undefined) assert.equal(frame.content_index, 0);
      if (frame.summary_index !== undefined) assert.equal(frame.summary_index, 0);
    }
    assert.deepEqual(output.map(item => item.id), added.map(f => f.item.id));
    assert.deepEqual(output.slice(2).map(item => item.call_id), ["c1", "c2"]);
    assert.equal(output.find(item => item.type === "reasoning").summary[0].text, prefix === input ? "想法" : "法想");
    assert.equal(output.find(item => item.type === "message").content[0].text, prefix === input ? "前文" : "文前");
  }
});

test("Responses 工具专用流的空消息也要配对声明和结束 content_part", async () => {
  const stream = await frames(encodeResponsesToolStream(meta, [call], {}));
  const message = stream.at(-1).response.output[0];
  const parts = stream.filter(f => f.type.startsWith("response.content_part."));
  assert.deepEqual(parts.map(f => f.type), ["response.content_part.added", "response.content_part.done"]);
  for (const part of parts) {
    assert.equal(part.item_id, message.id);
    assert.equal(part.output_index, 0);
    assert.equal(part.content_index, 0);
    assert.deepEqual(part.part, message.content[0]);
  }
});

for (const [name, encode] of [["Chat", encodeChatStream], ["Responses", encodeResponsesStream]]) {
  test(name + " reader.cancel 与在途 next 交错，只通知并关闭一次", async () => {
    let resolveNext, start;
    const pending = new Promise(resolve => { resolveNext = resolve; });
    const started = new Promise(resolve => { start = resolve; });
    let returns = 0;
    const cancellations = [];
    const upstream = {
      [Symbol.asyncIterator]() { return this; },
      next() { start(); return pending; },
      async return() { returns++; return { done: true }; },
    };
    const reader = encode(upstream, meta, undefined, reason => cancellations.push(reason)).body.getReader();
    const reading = reader.read();
    await started;
    await reader.cancel("cancelled");
    resolveNext({ value: delta("late"), done: false });
    assert.equal((await reading).done, true);
    assert.equal((await reader.read()).done, true);
    assert.deepEqual(cancellations, ["cancelled"]);
    assert.equal(returns, 1);
  });

  test(name + " 缺少 done 或上游抛错时只发失败终帧", async () => {
    for (const throws of [true, false]) {
      async function* broken() {
        yield delta("partial");
        if (throws) throw new CapyError("upstream_unavailable", "error\n\ndata: injected");
      }
      const stream = await frames(encode(broken(), meta));
      if (name === "Chat") {
        assert.equal(stream.at(-1), "[DONE]");
        assert.equal(stream.at(-2).error.code, "upstream_unavailable");
        assert.equal(stream.filter(f => f.choices?.[0]?.finish_reason).length, 0);
      } else {
        assert.equal(stream.at(-2).type, "error");
        assert.equal(stream.at(-2).code, "upstream_unavailable");
        assert.equal(stream.at(-1).type, "response.failed");
        assert.equal(stream.at(-1).response.error.code, stream.at(-2).code);
        assert.equal(stream.some(f => f.type === "response.completed"), false);
      }
    }
  });

  test(name + " 纯推理后 done 不把推理当作正文", async () => {
    const stream = await frames(encode(events(reasoning("想法"), done), meta));
    if (name === "Chat") {
      assert.equal(stream.filter(f => f.choices?.[0]?.delta.content).length, 0);
      assert.equal(stream[1].choices[0].delta.reasoning_content, "想法");
      assert.equal(stream.at(-2).choices[0].finish_reason, "stop");
    } else {
      assert.deepEqual(stream.at(-1).response.output.map(item => item.type), ["reasoning"]);
      assert.equal(stream.at(-1).response.output[0].summary[0].text, "想法");
    }
  });
}

function contentOf(frame) {
  return frame.type === "response.output_text.delta" ? frame.delta : frame.choices?.[0]?.delta.content;
}

function reasoningOf(frame) {
  return frame.type === "response.reasoning_summary_text.delta" ? frame.delta : frame.choices?.[0]?.delta.reasoning_content;
}

for (const [name, encode] of [["Chat", encodeChatStream], ["Responses", encodeResponsesStream]]) {
  test(name + " 空 delta 不屏蔽 final，已发出的正文不重复", async () => {
    for (const text of ["", "ok"]) {
      const result = await frames(encode(events(delta(text), { type: "final", text: "ok" }, done), meta));
      assert.equal(result.map(contentOf).join(""), "ok");
    }
  });

  test(name + " 分开的 UTF-16 代理对不作为孤立字符发给客户端", async () => {
    const result = await frames(encode(events(reasoning("想\ud83d"), reasoning("\ude00"),
      delta("中\ud83d"), delta("\ude00文"), done), meta));
    for (const field of [contentOf, reasoningOf]) {
      const chunks = result.map(field).filter(Boolean);
      assert.equal(chunks.every(text => text.isWellFormed()), true);
      assert.equal(chunks.join(""), field === contentOf ? "中😀文" : "想😀");
    }
  });

  test(name + " stop 跨中文和代理对命中，本地长度截断不发半个字符", async () => {
    for (const [chunks, options, expected, length] of [
      [["前文\ud83d", "\ude00停", "止后"], { stop: ["", "😀停止", "别处"] }, "前文", false],
      [["中", "文", "后"], { max_tokens: 1 }, "中", true],
      [["abc\ud83d", "\ude00def"], { max_tokens: 1 }, "abc😀", true],
    ]) {
      const limited = applyResponseOptions(events(...chunks.map(delta), done), parseResponseOptions(options));
      const result = await frames(encode(limited, meta));
      assert.equal(result.map(contentOf).join(""), expected);
      if (name === "Chat") {
        assert.equal(result.at(-2).choices[0].finish_reason, length ? "length" : "stop");
      } else {
        const { response } = result.at(-1);
        assert.equal(response.status, length ? "incomplete" : "completed");
        assert.equal(response.output[0].content[0].text, expected);
        if (length) assert.equal(response.incomplete_details.reason, "max_output_tokens");
      }
    }
  });
}

test("非流式本地截断也不留孤立高代理项", async () => {
  const text = "abc\ud83d";
  const a = await encodeCompletion("a", "m", 1, text, {}, "", "length").json();
  const b = await encodeResponsesCompletion({ ...meta, createdAt: 1, text, finishReason: "length" }).json();
  assert.equal(a.choices[0].message.content, "abc");
  assert.equal(b.output[0].content[0].text, "abc");
  assert.equal(a.choices[0].finish_reason, "length");
  assert.equal(b.incomplete_details.reason, "max_output_tokens");
});

test("SSE 混合换行、注释、多行 data、空值与尾帧在所有二分位置一致", () => {
  const input = ":ready\r\n\r\nevent: note\rid: 7\ndata: 一\r\ndata:  二\r\r\ndata:\n\n:tail\r\ndata: last";
  const expected = [
    { event: "note", id: "7", data: "一\n 二" },
    { event: "", data: "" },
    { event: "", data: "last" },
  ];
  for (let i = 0; i <= input.length; i++) {
    const parser = new SseParser();
    const result = [...parser.feed(input.slice(0, i)), ...parser.feed(input.slice(i)), ...parser.end()];
    assert.deepEqual(result, expected, "split " + i);
    assert.deepEqual(parser.end(), []);
    assert.equal(parser.bufferBytes, 0);
  }
});

test("SSE UTF-8 逐字节解码，注释忽略，尾部无空行也刷新", async () => {
  const data = new TextEncoder().encode("\ufeff:hi\r\nevent: error\ndata: 中😀\r\n\r\ndata: 末尾");
  const source = Array.from(data, byte => Uint8Array.of(byte));
  assert.deepEqual(await Array.fromAsync(decodeSseStream(source)), [
    { event: "error", data: "中😀" }, { event: "", data: "末尾" },
  ]);
});

test("SSE 单帧上限不应误拒同一块内多条短帧，短帧后保留尾部", () => {
  const parser = new SseParser({ maxBufferBytes: 1024 });
  const chunk = "data: 好\r\n\r\n".repeat(200) + "data: end";
  const result = parser.feed(chunk);
  assert.equal(result.length, 200);
  assert.ok(result.every(f => f.data === "好"));
  assert.equal(parser.bufferBytes, 9);
  assert.deepEqual(parser.end(), [{ event: "", data: "end" }]);
});

test("SSE 片尾 CR 已经闭帧，下一片 LF 不能占用后续帧字节配额", () => {
  const parser = new SseParser({ maxBufferBytes: 1024 });
  assert.deepEqual(parser.feed("data: ok\r\n\r"), [{ event: "", data: "ok" }]);
  assert.deepEqual(parser.feed("\n"), []);
  assert.equal(parser.bufferBytes, 0);
  assert.equal(parser.feed("data: " + "x".repeat(1016) + "\n\n")[0].data.length, 1016);
});

test("SSE 字符串分片拆开代理对，字节数按还原后的 UTF-8 计算", () => {
  const parser = new SseParser({ maxBufferBytes: 1024 });
  parser.feed("data: \ud83d");
  parser.feed("\ude00");
  assert.equal(parser.bufferBytes, 10);
  assert.deepEqual(parser.feed("\n\n"), [{ event: "", data: "😀" }]);
  assert.equal(parser.bufferBytes, 0);
});

test("SSE 超长单行和跨片超限抛出可识别错误，清空后可继续解析", () => {
  for (const chunks of [["data: " + "x".repeat(1024) + "\n\n"], ["data: " + "界".repeat(300), "界".repeat(100)]]) {
    const parser = new SseParser({ maxBufferBytes: 1024 });
    assert.throws(() => chunks.forEach(chunk => parser.feed(chunk)),
      error => error instanceof CapyError && error.kind === "upstream_unavailable");
    assert.equal(parser.bufferBytes, 0);
    assert.deepEqual(parser.feed("data: ok\n\n"), [{ event: "", data: "ok" }]);
  }
});

test("SSE 含空字符的 id 不传播，合法 retry 和含冒号的数据保留", () => {
  const parser = new SseParser();
  assert.deepEqual(parser.feed("id: bad\0id\nretry: 30\ndata: http://example.org\n\nretry: -1\n\n"), [
    { event: "", data: "http://example.org", retry: 30 },
  ]);
});

test("SSE 小上限的错误信息不能显示成 0 MB", () => {
  const parser = new SseParser({ maxBufferBytes: 1024 });
  assert.throws(() => parser.feed("x".repeat(1025)),
    error => error.kind === "upstream_unavailable" && /1024|1 KB/u.test(error.message));
});

test("SSE 直接喂入文本时也只忽略流首 BOM", () => {
  const parser = new SseParser();
  assert.deepEqual(parser.feed("\ufeffdata: \ufeffok\n\n"), [{ event: "", data: "\ufeffok" }]);
});

for (const [key, responses] of [["max_tokens", false], ["max_completion_tokens", false], ["max_output_tokens", true]]) {
  test(key + " 走对应选项入口，拒绝非法长度并保留正整数", () => {
    const parse = value => parseResponseOptions({ [key]: value }, { responses });
    for (const value of [0, -1, NaN, 0.5, Infinity, "NaN"])
      assert.throws(() => parse(value), invalid, String(value));
    for (const value of [1, 1024, Number.MAX_SAFE_INTEGER])
      assert.equal(parse(value).maxOutputTokens, value);
    assert.equal(parse("1024").maxOutputTokens, 1024);
  });

  test(key + " 超出安全整数范围时返回 400", () => {
    for (const value of [Number.MAX_SAFE_INTEGER + 1, 1e30, "9007199254740992", "1e30"])
      assert.throws(() => parseResponseOptions({ [key]: value }, { responses }), invalid400, String(value));
  });
}

test("严格模式拒绝非默认采样参数，兼容模式仍拒绝非法 stop 并忽略空停止串", () => {
  for (const responses of [false, true]) {
    for (const body of [{ temperature: 0 }, { top_p: 0.9 }]) {
      assert.deepEqual(parseResponseOptions(body, { responses }).ignoredParameters, Object.keys(body));
      assert.throws(() => parseResponseOptions(body, { responses, strictParams: true }), invalid400);
    }
    assert.doesNotThrow(() => parseResponseOptions({ temperature: 1, top_p: 1 }, { responses }));
  }
  for (const options of [{ frequency_penalty: 1 }, { presence_penalty: 1 }])
    assert.throws(() => parseResponseOptions(options, { strictParams: true }), invalid400);
  for (const options of [{ n: 0 }, { n: 2 }, { seed: 0 },
    { stop: 0 }, { stop: ["stop", null] }, { stop: [["stop"]] }])
    assert.throws(() => parseResponseOptions(options), invalid);
  assert.deepEqual(parseResponseOptions({ n: 1, stop: ["", "end", "停止"] }).stopSequences, ["end", "停止"]);
  for (const stop of ["", [], [""], null])
    assert.deepEqual(parseResponseOptions({ stop }).stopSequences, []);
});

test("response_format 与 text.format 校验对象、类型和缺失的 schema", () => {
  for (const responses of [false, true]) {
    const parse = format => parseResponseOptions(responses ? { text: { format } } : { response_format: format }, { responses });
    for (const bad of ["json", [], {}, { type: "unknown" }, { type: "json_schema" }])
      assert.throws(() => parse(bad), invalid);
    assert.equal(parse({ type: "text" }).responseFormat, undefined);
    assert.deepEqual(parse({ type: "json_object" }).responseFormat, { type: "json_object" });
  }
  const schema = { type: "object", properties: {} };
  const json_schema = { name: "example", schema };
  assert.deepEqual(parseResponseOptions({ response_format: { type: "json_schema", json_schema } }).responseFormat.schema, schema);
});

for (const [name, encode] of [["Chat", encodeChatStream], ["Responses", encodeResponsesStream]]) {
  test(name + " 异常事件和不可序列化的工具批次返回错误并释放上游，不能交付一半", async () => {
    const cyclic = {};
    cyclic.self = cyclic;
    for (const event of [{ type: "tool", calls: [call, { ...call, id: "c2", arguments: cyclic }] },
      { type: "tool", calls: [] }, { type: "tool", calls: [null] }, null, delta({})]) {
      let closed = 0;
      async function* input() {
        try {
          yield event;
          yield done;
        } finally {
          closed++;
        }
      }
      const result = await frames(encode(input(), meta));
      assert.equal(closed, 1);
      assert.equal(result.some(f => f.item?.type === "function_call" || f.choices?.[0].delta.tool_calls), false);
      if (name === "Chat") {
        assert.equal(result.at(-2).error.code, "upstream_error");
        assert.equal(result.at(-1), "[DONE]");
      } else {
        assert.equal(result.at(-1).type, "response.failed");
        assert.equal(result.at(-1).response.error.code, "upstream_error");
      }
    }
  });
}

test("函数参数对象编码为字符串，同一调用在所有出口都能原样解析", async () => {
  const calls = [{ ...call, arguments: { path: "demo" } }, { id: "c2", name: "list" }];
  const expected = ['{"path":"demo"}', "{}"];
  const chatBody = await encodeToolCallCompletion("a", "m", 1, calls).json();
  const responsesBody = await encodeResponsesCompletion({ ...meta, createdAt: 1, calls }).json();
  const args = items => items.map(item => item.function?.arguments ?? item.arguments);
  assert.deepEqual(args(chatBody.choices[0].message.tool_calls), expected);
  assert.deepEqual(args(responsesBody.output.slice(1)), expected);
  const event = { type: "tool", calls };
  for (const stream of [encodeToolCallStream(meta, calls), encodeChatStream(events(event), meta)]) {
    const result = await frames(stream);
    assert.deepEqual(args(result.flatMap(f => f.choices?.[0].delta.tool_calls ?? [])), expected);
  }
  for (const stream of [encodeResponsesToolStream(meta, calls), encodeResponsesStream(events(event), meta)]) {
    const result = await frames(stream);
    assert.deepEqual(result.filter(f => f.type === "response.function_call_arguments.delta").map(f => f.delta), expected);
    assert.deepEqual(args(result.at(-1).response.output.filter(item => item.type === "function_call")), expected);
  }
});

const parseFormat = format => parseResponseOptions({ text: { format } }, { responses: true }).responseFormat;

test("Responses 扁平与嵌套 json_schema 生成相同约束，保留完整 schema", () => {
  const schema = { type: "object", properties: { answer: { type: "string" } },
    required: ["answer"], additionalProperties: false };
  const descriptor = { name: "result", schema, strict: true };
  const expected = { type: "json_schema", schema };
  for (const format of [
    { type: "json_schema", ...descriptor },
    { type: "json_schema", json_schema: descriptor },
    { type: "json_schema", name: "result", schema },
    { type: "json_schema", name: "result", schema, strict: false },
  ]) {
    const parsed = parseFormat(format);
    assert.deepEqual(parsed, expected);
    assert.ok(responseFormatDirective(parsed).endsWith(JSON.stringify(schema)));
  }
  assert.throws(() => parseResponseOptions({ response_format: { type: "json_schema", ...descriptor } }), invalid400);
});

test("Responses 扁平与嵌套 json_schema 缺少必填字段或类型错误返回 400", () => {
  const schema = { type: "object" };
  for (const descriptor of [
    {}, { name: "result" }, { schema }, { name: " ", schema }, { name: 1, schema },
    { name: "result", schema: null }, { name: "result", schema: [] }, { name: "result", schema: "object" },
    { name: "result", schema, strict: "true" },
  ]) {
    for (const format of [{ type: "json_schema", ...descriptor }, { type: "json_schema", json_schema: descriptor }])
      assert.throws(() => parseFormat(format), invalid400, JSON.stringify(format));
  }
});

test("本地预算按完整码点扣减，所有 UTF-16 二分位置的正文和结束原因一致", async () => {
  for (const [source, options, expected, reason] of [
    ["abc😀def", { max_tokens: 1 }, "abc😀", "length"],
    ["😀abc", { max_completion_tokens: 1 }, "😀abc", "length"],
    ["😀😀😀😀x", { max_tokens: 1 }, "😀😀😀😀", "length"],
    ["中🦊abc后", { max_tokens: 2 }, "中🦊abc", "length"],
    ["a😀b", { max_tokens: 1 }, "a😀b", undefined],
    ["a😀END后", { max_tokens: 1, stop: "END" }, "a😀", "stop"],
    ["a😀停", { max_tokens: 2, stop: "😀停止" }, "a😀停", undefined],
  ]) {
    for (let i = 0; i <= source.length; i++) {
      const chunks = [source.slice(0, i), source.slice(i)];
      const input = guardRegionRefusalStream(events(...chunks.map(delta), done));
      const result = await Array.fromAsync(applyResponseOptions(input, parseResponseOptions(options)));
      const parts = result.filter(event => event.type === "delta").map(event => event.text);
      const context = source + " split " + i;
      assert.equal(parts.join(""), expected, context);
      assert.ok(parts.every(text => text.isWellFormed()), context);
      assert.equal(result.at(-1).type, "done", context);
      assert.equal(result.at(-1).finishReason, reason, context);
    }
  }
});

test("本地预算跨空片、推理和 final 衔接代理对，不重复消费预算", async () => {
  const input = events(delta("abc\ud83d"), delta(""), reasoning("想法"), { type: "final", text: "\ude00x" }, done);
  const options = parseResponseOptions({ max_output_tokens: 1 }, { responses: true });
  assert.deepEqual(await Array.fromAsync(applyResponseOptions(input, options)), [
    delta("abc"), reasoning("想法"), delta("😀"), { type: "done", finishReason: "length" },
  ]);
});

test("本地预算在终帧前丢弃悬空高代理项，保留停止串前缀与工具或错误", async () => {
  for (const last of [done, tool, { type: "error", error: new CapyError("upstream_error", "test") }]) {
    const options = parseResponseOptions({ max_tokens: 1, stop: "ab😀x" });
    const result = await Array.fromAsync(applyResponseOptions(events(delta("ab\ud83d"), last), options));
    assert.deepEqual(result, [delta("ab"), last]);
  }
});
