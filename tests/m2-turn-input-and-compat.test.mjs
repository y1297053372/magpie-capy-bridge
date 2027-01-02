import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractClientWorkDirFromMessages, parseRequestSessionIdentity } from "../src/capy/adapters/compat/client-identity.mjs";
import {
  classifySyntheticToolResult, hasValidContextSource, isBackgroundNoticeMessage, isCompactionSummaryHead,
  isTruncatedMemorySnapshot, workDirFromSnapshot,
} from "../src/capy/adapters/compat/client-messages.mjs";
import { collectAttachments, isToolImageEcho, toolImagesByCall } from "../src/capy/application/attachments.mjs";
import { settleMatchedResults } from "../src/capy/application/tool-session.mjs";
import { buildTurnInput, isPassiveUser, latestWorkDirFromFacts, promptMessages } from "../src/capy/application/turn-projection.mjs";
import { latestToolReturn } from "../src/capy/application/tool-recovery.mjs";
import { namedImageReturn } from "./fixtures/multimodal-read.mjs";
import { decideTurn, hasPassiveOnlyTail } from "../src/capy/application/turn-decision.mjs";
import { clientWorkDirOf, createGatewayFetch } from "../src/capy/adapters/host/http-gateway.mjs";
import { parseChatRequest } from "../src/capy/protocol/openai.mjs";
import { parseResponsesRequest } from "../src/capy/protocol/responses.mjs";

const imageUrl = "data:image/png;base64,AA==";
const imagePart = type => ({ type, url: imageUrl });
const marker = { type: "text", text: "Attached image(s) from tool result:" };

test("来源证据只接受已知类型与合法参数，内部回声和推断快照不冒充显式声明", () => {
  const user = (content, source) => ({ role: "user", content, source });
  const valid = { kind: "runtime_snapshot", version: "v1.2", replaces: false, replaced: true };
  assert.equal(hasValidContextSource(valid), true);
  assert.equal(buildTurnInput([user("context", valid)])[0].provenance, "explicit");
  for (const source of [
    undefined, null, {}, { kind: "unverified" }, { kind: "unknown" }, { ...valid, version: 65536 },
    { ...valid, version: "broken" }, { ...valid, replaces: 1 }, { ...valid, replaced: "false" },
  ]) {
    assert.equal(hasValidContextSource(source), false);
    assert.equal(buildTurnInput([user("hello", source)])[0].provenance, "protocol");
  }
  const internal = { kind: "tool-image-echo" };
  const snapshot = "MNEMON RUNTIME MEMORY SNAPSHOT\r\nUSER.md (user profile) …";
  assert.equal(isTruncatedMemorySnapshot(snapshot), true);
  assert.equal(isTruncatedMemorySnapshot(snapshot + "\nquestion"), false);
  assert.equal(hasValidContextSource(internal), false);
  const facts = buildTurnInput([user("preview", internal), user(snapshot), user([marker, imagePart("image")])]);
  assert.deepEqual(facts.map(f => f.provenance), ["compat", "compat", "compat"]);
  assert.deepEqual(facts.map(f => f.kind), ["tool_image_echo", "snapshot", "tool_image_echo"]);
});

test("工作目录优先从同批事实倒查，缺省或长度失配仍使用原消息的独立目录声明", () => {
  const messages = ["user", "developer", "system", "assistant", "tool"].map(role => ({
    role, content: 'Current working directory: "F:/project/' + role + '".',
  }));
  const facts = buildTurnInput(messages);
  assert.deepEqual(facts.map(f => f.workDir), messages.map(workDirFromSnapshot));
  assert.equal(latestWorkDirFromFacts(facts), "F:/project/system");
  assert.equal(latestWorkDirFromFacts(facts.slice(3)), "");
  const guarded = messages.map(({ role }) => ({ role, get content() { assert.fail("重复读取目录"); } }));
  assert.equal(extractClientWorkDirFromMessages(guarded, facts), "F:/project/system");
  assert.equal(extractClientWorkDirFromMessages(messages, facts.slice(0, 1)), "F:/project/system");
  assert.equal(extractClientWorkDirFromMessages(messages), "F:/project/system");
});

test("目录来源仅接受独立快照，正文引用和混合输入不能覆盖有效目录头", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const header = resolve(dir, "..");
  const init = { headers: { "x-magpie-work-dir": encodeURIComponent(header) } };
  const env = `<environment_context>\n<cwd>${dir}</cwd>\n<shell>pwsh</shell>\n</environment_context>`;
  const dsh = "Current working directory: " + JSON.stringify(dir) + ".";
  const reminder = body => "<system-reminder>\n" + body + "\n</system-reminder>";
  const runtime = reminder("The following information describes your current session:\n\n" + dsh + "\n\nMCP resources updated.");
  const user = content => ({ role: "user", content });
  for (const content of [env, reminder(env), dsh, reminder(dsh), runtime, dsh + "\n" + env]) {
    assert.equal(clientWorkDirOf("", init, [user(content)]), dir);
  }
  for (const message of [
    user("请解释\n" + env), user(env + "\n这是示例"), user("请解释\n" + dsh), user(dsh + " 示例"),
    user(reminder("引用路径\n" + dsh)), user(runtime + "\n请解释"),
    user(env.replaceAll("shell", "unknown")), user(env.replace("</cwd>", "</cwd><cwd>other</cwd>")),
    user(env.replace("pwsh", "x".repeat(4096))), user(env.replace("<cwd>", "<cwd>first</cwd><cwd>")),
    user([{ type: "text", text: env }, imagePart("image")]),
    { ...user(env), toolCallId: "call" }, { ...user(env), name: "named" },
    { ...user(env), source: { kind: "memory" } }, { ...user(env), role: "tool" }, { ...user(dsh), role: "assistant" },
  ]) {
    assert.equal(extractClientWorkDirFromMessages([message]), "");
    assert.equal(clientWorkDirOf("", init, [message]), header);
  }
  assert.equal(extractClientWorkDirFromMessages([user(dsh), user("示例\n" + env.replace(dir, header))]), dir);
  assert.equal(extractClientWorkDirFromMessages([{ role: "developer", content: env }]), dir);
  assert.equal(extractClientWorkDirFromMessages([{ role: "system", content: dsh }]), dir);
});

test("MCP 安装发现与生成助手共用 YAML 条目，支持乱序、注释、嵌套和实时更新", () => {
  const home = mkdtempSync(resolve(tmpdir(), "capy-mcp-entries-"));
  try {
    const profile = resolve(home, "profiles", "fixture");
    mkdirSync(profile, { recursive: true });
    const file = resolve(profile, "cordis.patch.yml");
    const source = [
      '- name: "@deepseek-ai/dsh-mcp-client"',
      '  config: { command: "before" }',
      '  id: magpie-mcp-direct',
      '- insert:',
      '    - id: magpie-mcp-nested',
      '      # comment', '      # comment', '      # comment', '      # comment',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config: { args: [one, two] }',
      '    - config:',
      '        - { name: "@deepseek-ai/dsh-mcp-client", id: magpie-mcp-inline, config: { enabled: true } }',
      '    - id: magpie-mcp-unrelated',
      '      name: "other"',
      '      config: !!js "ignored"',
      '    - { name: "@deepseek-ai/dsh-mcp-client", id: unrelated }',
      '    - { name: "@deepseek-ai/dsh-mcp-client", id: magpie-mcp-direct }',
    ].join("\n");
    writeFileSync(file, source);
    const run = (args, extraEnv = {}) => {
      const result = spawnSync(process.execPath, args, {
        cwd: home, windowsHide: true, encoding: "utf8", timeout: 15000,
        env: { ...process.env, DSH_HOME: home, DSH_MCP_PROFILE: "fixture", ...extraEnv },
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const isolatedEnv = {
      PATH: dirname(process.execPath),
      LOCALAPPDATA: resolve(home, "no-dsh-local"),
      HOME: resolve(home, "no-dsh-home"),
      USERPROFILE: resolve(home, "no-dsh-home"),
      DSH_APP_DIR: "",
    };
    for (const extraEnv of [isolatedEnv, {}]) {
      writeFileSync(file, source);
      run([fileURLToPath(new URL("../scripts/setup-dsh-mcp-on-demand.mjs", import.meta.url))], extraEnv);
      const patch = readFileSync(resolve(home, "cordis.patch.yml"), "utf8");
      assert.deepEqual([...patch.matchAll(/^- id: (.+)$/gmu)].map(m => m[1]),
        ["magpie-mcp-direct", "magpie-mcp-nested", "magpie-mcp-inline"]);
      writeFileSync(file, source.replace("before", "after"));
      const configs = run(["-e", 'const load = require("./mcp-on-demand-patch.cjs");'
        + 'console.log(JSON.stringify(["direct","nested","inline"].map(id => load("magpie-mcp-" + id))))'], extraEnv);
      assert.deepEqual(JSON.parse(configs), [
        { command: "after", toolLoading: "on-demand" },
        { args: ["one", "two"], toolLoading: "on-demand" },
        { enabled: true, toolLoading: "on-demand" },
      ]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("F5 标准工具结果图片按 toolCallId 关联，普通附件收集跳过它们", async () => {
  const responses = parseResponsesRequest({
    model: "m",
    input: [
      { type: "function_call", call_id: "resp-call", name: "read_image", arguments: "{}" },
      { type: "function_call_output", call_id: "resp-call", output: [{ type: "input_image", image_url: imageUrl }] },
    ],
  });
  const chat = parseChatRequest({
    model: "m",
    messages: [
      { role: "assistant", content: "", tool_calls: [{ id: "chat-call", function: { name: "read_image", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "chat-call", content: [{ type: "image_url", image_url: imageUrl }] },
    ],
  });
  for (const [messages, id] of [[responses.messages, "resp-call"], [chat.messages, "chat-call"]]) {
    assert.deepEqual(toolImagesByCall(messages).get(id), [{ mediaType: "image/png", data: "AA==" }]);
    const prepared = await collectAttachments(messages, { defer: true });
    assert.deepEqual(prepared.attachments, []);
    assert.ok(prepared.messages.some(message => message.role === "tool" && Array.isArray(message.content)
      && message.content.some(part => part.type === "image_url")));
  }
});

test("F5 settleMatchedResults 将直接工具图片写入图片工具结果，邻接两种兼容结构仍可用", async () => {
  const calls = [];
  const pending = { callId: "direct", image: true, settled: false };
  const context = { pending: new Map([[pending.callId, pending]]) };
  const hub = {
    findByCallId: id => id === pending.callId ? pending : undefined,
    contextOf: () => context,
    delivery() {},
    settle(_jam, id, value) {
      calls.push([id, value]);
      pending.settled = true;
      return true;
    },
  };
  const result = { role: "tool", toolCallId: "direct", content: [imagePart("image_url")] };
  const settled = settleMatchedResults(hub, "jam", 1, [result], [result]);
  assert.deepEqual([...settled.settled], ["direct"]);
  assert.deepEqual(calls[0][1].images, [{ mediaType: "image/png", data: "AA==" }]);

  const echo = { role: "user", content: [marker, imagePart("input_image")] };
  const pure = { role: "user", content: [imagePart("image")] };
  assert.equal(isToolImageEcho(echo), true);
  assert.deepEqual(toolImagesByCall([{ role: "tool", toolCallId: "echo", content: "ok" }, echo]).get("echo"), [
    { mediaType: "image/png", data: "AA==" },
  ]);
  assert.deepEqual(toolImagesByCall([{ role: "tool", toolCallId: "pure", content: "ok" }, pure]).get("pure"), [
    { mediaType: "image/png", data: "AA==" },
  ]);
  const prepared = await collectAttachments([{ role: "tool", toolCallId: "pure", content: "ok" }, pure], { defer: true });
  assert.deepEqual(prepared.attachments, []);
});

test("无编号媒体回声只归属紧邻的单个结果，不猜测并行归属或吞掉另附的用户文字", async () => {
  const first = { role: "tool", toolCallId: "first", content: "Image read successfully: a.png [image/png]" };
  const last = { ...first, toolCallId: "last" };
  const echo = { role: "user", content: [{ type: "text", text: "Attached media from tool result:" }, imagePart("image_url")] };
  assert.equal(isToolImageEcho(echo), true);
  assert.equal(toolImagesByCall([first, last, echo]).size, 0);
  assert.equal(toolImagesByCall([first, { role: "user", content: "follow up" }, echo]).size, 0);
  const mixed = { ...echo, content: [...echo.content, { type: "text", text: "my own image" }] };
  assert.equal(isToolImageEcho(mixed), false);
  assert.equal(toolImagesByCall([first, mixed]).size, 0);
  const prepared = await collectAttachments([first, last, echo, mixed], { defer: true });
  assert.deepEqual(prepared.attachments.map(item => item.messageIndex), [3]);
});

const firstImage = { id: "one", path: "F:/project/one/sample [1].png", data: "QQ==" };
const secondImage = { id: "two", path: "F:/project/two/sample [1].png", data: "Qg==" };

test("Chat 文件名回声在附件预处理保留图块和原下标，结算不夹带文件名追问", async () => {
  const { messages } = parseChatRequest(namedImageReturn([firstImage]));
  const before = structuredClone(messages);
  const prepared = await collectAttachments(messages, { defer: true });
  assert.deepEqual(messages, before);
  assert.deepEqual(prepared.attachments, []);
  assert.equal(prepared.messages.length, 5);
  const echo = prepared.messages[4];
  assert.deepEqual(echo.content, before[4].content);
  assert.equal(isToolImageEcho(echo), true);
  assert.equal(isPassiveUser(echo, 4, prepared.messages), true);
  assert.equal(buildTurnInput(prepared.messages)[4].contextKind, "tool_image");
  assert.equal(promptMessages(prepared.messages).includes(echo), false);
  const batch = latestToolReturn(prepared.messages);
  assert.equal(batch.userTail, false);
  const pending = { callId: firstImage.id, image: true };
  const hub = {
    findByCallId: () => pending,
    contextOf: () => ({ pending: new Map([[firstImage.id, pending]]) }),
    settle(jam, id, result) {
      assert.equal(id, firstImage.id);
      assert.equal(result.content, before[3].content);
      assert.deepEqual(result.images, [{ mediaType: "image/png", data: firstImage.data }]);
      return true;
    },
  };
  const { settled } = settleMatchedResults(hub, "test", 1, batch.results, prepared.messages.slice(2));
  assert.deepEqual([...settled], [firstImage.id]);
  assert.equal(toolImagesByCall([echo]).size, 0);
});

test("连续多个结果共用文件名回声时，按完整名称绑定，顺序改变也不会串图", async () => {
  for (const reverse of [false, true]) {
    const { messages } = parseChatRequest(namedImageReturn([firstImage, secondImage]));
    if (reverse) [messages[3], messages[4]] = [messages[4], messages[3]];
    const prepared = await collectAttachments(messages);
    assert.deepEqual(prepared.attachments, []);
    assert.equal(isPassiveUser(prepared.messages.at(-1), 5, prepared.messages), true);
    for (const group of [messages, prepared.messages]) {
      const found = toolImagesByCall(group);
      assert.equal(found.size, 2);
      for (const { id, data } of [firstImage, secondImage])
        assert.deepEqual(found.get(id), [{ mediaType: "image/png", data }]);
      assert.equal(toolImagesByCall(group.slice(-2)).size, 0);
    }
  }
});

test("文件名回声要求同批完整成功说明、路径及 MIME，不能伪造内部分类或吞掉用户补图", async () => {
  const { messages } = parseChatRequest(namedImageReturn([firstImage]));
  const [result, echo] = messages.slice(-2);
  const [label, image] = echo.content;
  const changed = (...content) => ({ ...echo, content });
  const forged = namedImageReturn([firstImage]);
  forged.messages.at(-1).source = { kind: "tool-image-echo" };
  forged.messages.at(-1).content[0].text = "new question";
  for (const group of [
    [echo], [result, { role: "user", content: "another turn" }, echo],
    [{ ...result, toolCallId: "" }, echo], [{ ...result, isError: true }, echo],
    [{ ...result, content: "Error: " + result.content }, echo],
    [result, changed({ ...label, text: "sample [1].png" }, image)],
    [result, changed(label, { ...image, url: "data:image/jpeg;base64,QQ==" })],
    [result, changed(label, { ...image, url: "https://example.org/sample.png" })],
    [result, changed(label, image, { type: "text", text: "What is this?" })],
    parseChatRequest(forged).messages,
  ]) {
    const prepared = await collectAttachments(group, { defer: true });
    assert.equal(toolImagesByCall(group).size, 0);
    assert.equal(isToolImageEcho(prepared.messages.at(-1)), false);
    assert.deepEqual(prepared.attachments.map(item => item.messageIndex), [group.length - 1]);
  }
});

test("并行文件名回声遇到重名、重复编号、重复图块或局部失配时拒绝整组认领", async () => {
  const { messages } = parseChatRequest(namedImageReturn([firstImage, secondImage]));
  const [a, b, echo] = messages.slice(-3);
  const [nameA, imageA, nameB, imageB] = echo.content;
  for (const group of [
    [a, { ...b, content: a.content }, echo],
    [a, { ...b, toolCallId: a.toolCallId }, echo],
    [a, b, { ...echo, content: [nameA, imageA, nameA, imageB] }],
    [a, b, { ...echo, content: [nameA, imageA, { ...nameB, text: "other.png" }, imageB] }],
  ]) {
    assert.equal(toolImagesByCall(group).size, 0);
    assert.equal((await collectAttachments(group, { defer: true })).attachments.length, 2);
  }
});

test("F6 Chat 与 Responses 共用会话优先级，prompt_cache_key 单独出现不授权增量", () => {
  const body = {
    model: "m",
    messages: [{ role: "user", content: "hello" }],
    input: "hello",
    conversation: "conversation-explicit",
    conversation_id: "top-conversation",
    session_id: "top-session",
    metadata: { session_id: "metadata-session" },
    prompt_cache_key: "cache-hint",
  };
  const chat = parseChatRequest(body);
  const responses = parseResponsesRequest(body);
  assert.equal(chat.conversationId, "conversation-explicit");
  assert.equal(responses.conversationId, "conversation-explicit");
  assert.deepEqual(parseRequestSessionIdentity(body), {
    conversation: "conversation-explicit",
    sessionId: "top-conversation",
    cacheHint: "cache-hint",
    conversationId: "conversation-explicit",
    explicit: true,
  });
  const cacheOnly = parseRequestSessionIdentity({ prompt_cache_key: "cache-hint" });
  assert.equal(cacheOnly.conversationId, "cache-hint");
  assert.equal(cacheOnly.explicit, false);
});

test("TurnInput 保留环境块与真实问题的正交事实，压缩和被动更新有统一上下文类型", () => {
  const environment = { role: "user", content: "<environment_context><cwd>F:/project/demo</cwd></environment_context>" };
  const question = { role: "user", content: "What should I inspect first?" };
  const memory = { role: "user", content: "MNEMON RUNTIME MEMORY SNAPSHOT\n"
    + "Entry annotations default to importance=normal. Current instructions win. For old_text/oldText, use entry content only.\n\n"
    + "USER.md (user profile)\nfixture" };
  const summary = { role: "user", content: "The conversation so far was compacted\nEarlier details" };
  const tool = { role: "tool", toolCallId: "c1", content: "TOOL_OUTCOME_UNKNOWN: unavailable", isError: true };
  const facts = buildTurnInput([environment, question, memory, summary, tool]);
  assert.equal(facts[0].intent, "context");
  assert.equal(facts[0].contextKind, "environment");
  assert.equal(facts[1].intent, "question");
  assert.equal(facts[1].contextKind, null);
  assert.equal(facts[2].contextKind, "memory");
  assert.equal(facts[3].contextKind, "compaction");
  assert.deepEqual(facts[4].toolRelation, { kind: "result", callId: "c1", synthetic: "suspect" });
  assert.equal(promptMessages([environment, question]).length, 1);
  assert.equal(promptMessages([environment, question])[0], question);
  assert.equal(isBackgroundNoticeMessage({ role: "user", content: "background job finished" }), true);
  assert.equal(isCompactionSummaryHead("The conversation so far was compacted"), true);
});

test("合成工具结果三态严格区分 none、suspect、fork", () => {
  assert.equal(classifySyntheticToolResult({ role: "tool", content: "ordinary output", toolCallId: "c" }), "none");
  assert.equal(classifySyntheticToolResult({ role: "tool", content: "TOOL_OUTCOME_UNKNOWN: unavailable", toolCallId: "c" }), "suspect");
  assert.equal(classifySyntheticToolResult({
    role: "tool", id: "forked-tool-result-c-1", toolCallId: "c", isError: true,
    content: "The history inherited by this branch records this tool call starting but does not include its result",
  }), "fork");
});

test("零 DSH 特征的标准客户端可经网关连续对话，并保留工具图片回填", async () => {
  const requests = [];
  async function* events() {
    yield { type: "delta", text: "ok" };
    yield { type: "done" };
  }
  const gateway = createGatewayFetch({
    getAuth: async () => ({ type: "oauth", access: "fixture",
      refresh: { clientJwt: "fixture", sessionId: "session", orgId: "org", userId: "user" } }),
    modelsFor: async () => ({ m: { id: "m", name: "model" } }),
    loadCatalogFor: async () => ({ models: [{ id: "m", name: "model" }] }),
    providerId: "capy",
    conversations: { getResponse: () => undefined },
    chat: { stream(_session, request) { requests.push(request); return events(); } },
    clock: { now: () => 1_000 },
    ids: { ulid: (() => { let id = 0; return () => String(++id); })() },
    logger: { event() {} },
    toolsEnabled: true,
    fetchImpl: async () => { throw new Error("network not expected"); },
    attachmentFetch: async () => { throw new Error("attachment network not expected"); },
  });
  const url = "https://api.capy.ai/api/v1/chat/completions";
  const send = body => gateway(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session-id": "standard-agent" },
    body: JSON.stringify(body),
  }));
  const first = await send({ model: "m", messages: [{ role: "user", content: "hello" }] });
  assert.equal(first.status, 200);
  const second = await send({ model: "m", messages: [
    { role: "user", content: "hello" }, { role: "assistant", content: "ok" }, { role: "user", content: "continue" },
  ] });
  assert.equal(second.status, 200);
  const third = await send({ model: "m", messages: [
    { role: "user", content: "hello" },
    { role: "assistant", content: "", tool_calls: [{ id: "standard-call", function: { name: "read_image", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "standard-call", content: [{ type: "image_url", image_url: imageUrl }] },
    { role: "user", content: "What is in the image?" },
  ] });
  assert.equal(third.status, 200);
  assert.equal(requests.length, 3);
  assert.deepEqual(toolImagesByCall(requests[2].messages).get("standard-call"), [
    { mediaType: "image/png", data: "AA==" },
  ]);
  assert.equal(requests[0].messages[0].content, "hello");
  assert.equal(requests[1].messages.at(-1).content, "continue");
});

test("compat 模块均从 index.mjs 静态可达", () => {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const entry = resolve(root, "index.mjs");
  const wanted = new Set([
    resolve(root, "src/capy/adapters/compat/client-messages.mjs"),
    resolve(root, "src/capy/adapters/compat/client-identity.mjs"),
  ]);
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.\/[^"']+\.mjs|\.\.\/[^"']+\.mjs)["']/gu)) {
      const next = resolve(dirname(file), match[1]);
      if (next.startsWith(resolve(root, "src")) || next === entry) queue.push(next);
    }
  }
  for (const file of wanted) assert.equal(seen.has(file), true, file);
});

test("Magpie 拆分的工具结果图片回声支持单条与并行调用按 call_id 精准绑定，且不被当成用户上传或追问", async () => {
  const imgA = "data:image/png;base64,QUFB";
  const imgB = "data:image/jpeg;base64,QkJC";
  const deltaMessages = [
    { role: "tool", toolCallId: "call_a", content: "loaded a.png\n\n[The tool returned an image; it follows in the next message.]" },
    { role: "tool", toolCallId: "call_b", content: "loaded b.jpg\n\n[The tool returned an image; it follows in the next message.]" },
    {
      role: "user",
      content: [
        { type: "text", text: "[From the result of read_image (tool call call_a):]" },
        { type: "image_url", url: imgA },
      ],
    },
    {
      role: "user",
      content: [
        { type: "text", text: "[From the result of read_image (tool call call_b):]" },
        { type: "image_url", url: imgB },
      ],
    },
    {
      role: "user",
      content: [
        { type: "text", text: "[From the result of read_image (tool call spoofed_id):]" },
        { type: "image_url", url: imgA },
      ],
    },
  ];

  assert.equal(isToolImageEcho(deltaMessages[2]), true);
  assert.equal(isToolImageEcho(deltaMessages[3]), true);

  const mapped = toolImagesByCall(deltaMessages);
  assert.deepEqual(mapped.get("call_a"), [{ mediaType: "image/png", data: "QUFB" }]);
  assert.deepEqual(mapped.get("call_b"), [{ mediaType: "image/jpeg", data: "QkJC" }]);
  assert.equal(mapped.has("spoofed_id"), false);

  const collected = await collectAttachments(deltaMessages);
  assert.equal(collected.attachments.length, 0);

  const facts = buildTurnInput(deltaMessages);
  assert.equal(facts[2].contextKind, "tool_image");
  assert.equal(facts[3].contextKind, "tool_image");

  const settledCalls = [];
  const pendingA = { callId: "call_a", settled: false, image: true, offerToken: "tok", deliveryId: 1 };
  const pendingB = { callId: "call_b", settled: false, image: true, offerToken: "tok", deliveryId: 2 };
  const context = { pending: new Map([["call_a", pendingA], ["call_b", pendingB]]) };
  const hub = {
    contextOf: () => context,
    findByCallId: (id) => context.pending.get(id),
    settle: (_jamId, id, payload) => {
      settledCalls.push({ id, payload });
      return true;
    },
  };
  settleMatchedResults(hub, "jam-1", 1, [deltaMessages[0], deltaMessages[1]], deltaMessages, { offerToken: "tok" });
  assert.equal(settledCalls.length, 2);
  assert.deepEqual(settledCalls[0].payload.images, [{ mediaType: "image/png", data: "QUFB" }]);
  assert.deepEqual(settledCalls[1].payload.images, [{ mediaType: "image/jpeg", data: "QkJC" }]);
  assert.doesNotMatch(settledCalls[0].payload.content, /The user added a message meanwhile/u);
  assert.doesNotMatch(settledCalls[1].payload.content, /The user added a message meanwhile/u);
});

test("DSH 首轮强制指令与初始技能提醒归为被动上下文（允许 fresh_branch），且首次投递仍保留进 promptMessages", () => {
  const instructions = {
    role: "user",
    content: "<system-reminder>\nThe following instructions are ACTIVE and MANDATORY for this session. Follow them.\n\nInstructions from: ~/.dsh/AGENTS.md\nBe concise.\n</system-reminder>",
  };
  const skillsInitial = {
    role: "user",
    content: "<system-reminder>\nA skill is a reusable set of task-specific instructions. The following skills are available in this session:\n\n<available_skills>\n<skill><name>demo</name></skill>\n</available_skills>\n\nA user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.\n</system-reminder>",
  };
  const question = { role: "user", content: "Reply with only OK" };
  const messages = [{ role: "system", content: "sys" }, question, instructions, skillsInitial];
  const facts = buildTurnInput(messages);
  assert.equal(facts[1].intent, "instruction");
  assert.equal(facts[1].contextKind, null);
  assert.equal(facts[2].intent, "context");
  assert.equal(facts[2].contextKind, "runtime");
  assert.equal(facts[3].intent, "context");
  assert.equal(facts[3].contextKind, "skills");
  // 原生桥首轮仍须保留首轮指令和初始技能目录，不能把用户配置悄悄删掉
  const visible = promptMessages(messages, true);
  assert.equal(visible.includes(question), true);
  assert.equal(visible.includes(instructions), true);
  assert.equal(visible.includes(skillsInitial), true);
});

test("新建或未复用会话在普通助手答复后仅携带时钟或后台通知等被动尾消息时仍拒绝 snapshot_only", () => {
  const u1 = { role: "user", content: "Remember badge 55. Reply OK." };
  const a1 = { role: "assistant", content: "OK" };
  const clock = { role: "user", content: "<system-reminder>\nTime sampled while preparing turn 2, step 1\n</system-reminder>" };
  const bg = { role: "user", content: "<task-notification><task-id>bg-1</task-id><status>completed</status><summary>done</summary></task-notification>" };
  const follow = { role: "user", content: "What was the badge?" };
  const toolCall = { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_image", arguments: "{}" }] };
  const toolRes = { role: "tool", toolCallId: "c1", content: "loaded" };
  const imgEcho = { role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, imagePart("image_url")] };

  assert.equal(hasPassiveOnlyTail([u1, a1, clock]), true);
  assert.equal(hasPassiveOnlyTail([u1, a1, bg]), true);
  assert.equal(hasPassiveOnlyTail([u1, a1, clock, bg]), true);
  assert.equal(hasPassiveOnlyTail([u1, a1, clock, follow]), false);
  assert.equal(hasPassiveOnlyTail([u1, a1]), false);
  assert.equal(hasPassiveOnlyTail([u1, toolCall, toolRes, imgEcho]), false);

  const dClock = decideTurn(null, { messages: [u1, a1, clock], digests: [], sameScope: true, now: 1_000 });
  assert.equal(dClock.action, "reject");
  assert.equal(dClock.reason, "snapshot_only");
  const dBg = decideTurn(null, { messages: [u1, a1, bg], digests: [], sameScope: true, now: 1_000 });
  assert.equal(dBg.action, "reject");
  assert.equal(dBg.reason, "snapshot_only");
  const dReal = decideTurn(null, { messages: [u1, a1, clock, follow], digests: [], sameScope: true, now: 1_000 });
  assert.equal(dReal.action, "create");
});
