import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createGatewayFetch } from "../src/capy/adapters/host/http-gateway.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { CompactionBridge, startCompactionBridgeServer } from "../src/capy/application/compaction-bridge.mjs";
import {
  ConversationRegistry, hashDigests, hashMessages, messageDigestsOf, replyDigest, sentHistoryOf,
} from "../src/capy/application/conversation.mjs";
import { historyProjectionOf, withToolChoice } from "../src/capy/application/history-digest.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { HISTORY_TRUNCATION_PREFIX, sanitizeMessageUserMessages } from "../src/capy/application/tool-sniff.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";
import { isTurnUpdate } from "../src/capy/application/turn-history.mjs";
import { parseChatRequest } from "../src/capy/protocol/openai.mjs";

const workspace = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const script = path.join(workspace, "scripts", "setup-dsh-compaction-bridge.mjs");
const require = createRequire(import.meta.url);
const moduleName = "capybridge-compaction-bridge";
const start = "# >>> capybridge-compaction-bridge (managed by scripts/setup-dsh-compaction-bridge.mjs)";
const end = "# <<< capybridge-compaction-bridge";
const model = "test-model", sessionId = "offline-session";
const user = content => ({ role: "user", content });
const assistant = content => ({ role: "assistant", content });
const system = { role: "system", content: "rules" };
const developer = { role: "developer", content: "update" };
const blocks = text => [{ type: "text", text }];
const marker = "ONLY_IN_OLD_HISTORY_";

// 只在 node --test 的独立测试进程中切换环境。子进程和实际生成的 CJS 使用同一临时主页。
async function isolated(run) {
  const id = randomUUID();
  const parent = tmpdir();
  const root = path.join(parent, id);
  const home = path.join(root, "home"), stateDir = path.join(root, "state");
  const patch = path.join(home, "cordis.patch.yml"), helper = path.join(home, moduleName + ".cjs");
  const env = { TEMP: root, TMP: root, TMPDIR: root, GIT_CEILING_DIRECTORIES: root,
    HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, npm_config_cache: path.join(root, "npm"),
    DSH_HOME: home, MAGPIE_CAPY_STATE_DIR: stateDir };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  function setup(...args) {
    const proc = spawnSync(process.execPath, ["--no-warnings", script, ...args], { windowsHide: true, encoding: "utf8", timeout: 10000 });
    assert.equal(proc.status, 0);
    assert.ok(!proc.stderr && !proc.stdout.includes(root));
  }
  function load() {
    setup();
    return require(helper);
  }
  fs.mkdirSync(root, { mode: 0o700 });
  try {
    Object.assign(process.env, env);
    await run({ home, stateDir, patch, helper, setup, load });
  } finally {
    delete require.cache[helper];
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.ok(path.dirname(root) === parent && path.basename(root) === id && fs.lstatSync(root).isDirectory());
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function loopback(run) {
  await isolated(async ({ load, stateDir }) => {
    const plugin = load();
    const bridge = new CompactionBridge();
    const server = await startCompactionBridgeServer({ bridge, stateDir });
    try {
      await run({ plugin, bridge, server });
    } finally {
      await server.close();
      bridge.dispose();
    }
  });
}

test("独立安装、重复更新和一键卸载仅管理自己的 Cordis 条目", () => isolated(({ patch, helper, setup, load }) => {
  const plugin = load();
  assert.equal(plugin.name, moduleName);
  assert.deepEqual(plugin.inject, ["compaction"]);
  assert.equal(typeof plugin.apply, "function");
  const installed = fs.readFileSync(patch, "utf8");
  assert.equal(installed, [start, "# patch-file: created", "- insert:", "    - id: " + moduleName,
    '      name: "./capybridge-compaction-bridge.cjs"', end, ""].join("\n"));
  const source = fs.readFileSync(helper, "utf8");
  assert.deepEqual([...source.matchAll(/require\("node:(\w+)"\)/gu)].map(m => m[1]).sort(),
    ["crypto", "fs", "http", "os", "path"]);
  fs.writeFileSync(helper, "// previous version\n");
  setup();
  assert.ok(fs.readFileSync(helper, "utf8") === source);
  assert.equal(fs.readFileSync(patch, "utf8"), installed);
  setup("--uninstall");
  setup("--uninstall");
  assert.ok(!fs.existsSync(patch) && !fs.existsSync(helper));
}));

test("安装期沿相对依赖打包多行、别名与重导出，忽略模板与注释，失败时保留旧助手", () =>
  isolated(({ home, helper, patch }) => {
    const root = path.dirname(home);
    const installer = path.join(root, "scripts", path.basename(script));
    const app = path.join(root, "src", "capy", "application");
    fs.mkdirSync(path.dirname(installer));
    fs.copyFileSync(script, installer);
    fs.mkdirSync(app, { recursive: true });
    const run = () => spawnSync(process.execPath, [installer], { cwd: root, windowsHide: true, timeout: 10000 });
    const leaf = path.join(app, "..", "leaf.mjs");
    fs.writeFileSync(leaf, [
      "/*", 'import { fake } from "missing";', "export const ignored = 1;", "*/",
      "export const literal = `", 'import { fake } from "missing";', "export class Fake {}", "`;",
      "export let count = 0;",
      "export class Counter { next() { return ++count; } }",
    ].join("\n"));
    fs.writeFileSync(path.join(app, "history-digest.mjs"), [
      "import {", "  Counter as Local,", "  literal,", "} from '../leaf.mjs';",
      "import * as shared from '../leaf.mjs';",
      "export { literal as withToolChoice } from '../leaf.mjs';",
      "function probe() { return [new Local().next(), shared.count, literal]; }",
      "export { probe as hashDigests };",
    ].join("\r\n"));
    fs.writeFileSync(path.join(app, "tool-sniff.mjs"), [
      "import * as shared from '../leaf.mjs';",
      "export function stripMessageUserEnvelopes() { return shared.count; }",
    ].join("\n"));
    assert.equal(run().status, 0);
    const generated = require(helper);
    const literal = '\nimport { fake } from "missing";\nexport class Fake {}\n';
    assert.deepEqual(generated.hashDigests(), [1, 1, literal]);
    assert.equal(generated.withToolChoice, literal);
    assert.equal(generated.stripMessageUserEnvelopes(), 1);
    const installed = [helper, patch].map(file => fs.readFileSync(file));
    for (const specifier of ["external-package", "../../../outside.mjs", "./application/history-digest.mjs"]) {
      fs.writeFileSync(leaf, `export { name } from "${specifier}";`);
      assert.equal(run().status, 1);
      assert.deepEqual([helper, patch].map(file => fs.readFileSync(file)), installed);
    }
  }));

for (const [name, initial] of [
  ["空文件", ""], ["纯空白", "  \r\n\t\r\n"], ["纯 BOM", "\uFEFF"], ["LF", "# local\n- insert: []\n"],
  ["BOM 与 CRLF", "\uFEFF# 项目\r\n- insert: []\r\n\r\n"], ["无末尾换行", "# user config"],
]) {
  test("重复安装和卸载逐字节还原已有补丁 " + name, () => isolated(({ home, patch, helper, setup }) => {
    fs.mkdirSync(home);
    fs.writeFileSync(patch, initial);
    setup();
    const installed = fs.readFileSync(patch);
    const source = fs.readFileSync(helper);
    assert.equal(installed.toString().split(start).length, 2);
    setup();
    assert.deepEqual(fs.readFileSync(patch), installed);
    assert.ok(fs.readFileSync(helper).equals(source));
    for (let i = 0; i < 2; i++) {
      setup("--uninstall");
      assert.ok(!fs.existsSync(helper));
      assert.ok(fs.existsSync(patch));
      assert.deepEqual(fs.readFileSync(patch), Buffer.from(initial));
    }
  }));
}

test("新建补丁在托管块外后加的 BOM、空行和空白必须保留", () => isolated(({ patch, setup }) => {
  setup();
  const block = fs.readFileSync(patch, "utf8");
  fs.writeFileSync(patch, "\uFEFF\r\n" + block + " \t");
  setup();
  setup("--uninstall");
  assert.equal(fs.readFileSync(patch, "utf8"), "\uFEFF\r\n \t");
}));

test("旧版块无法确认文件来源，直接卸载或升级后卸载都保留文件", () => isolated(({ home, patch, setup }) => {
  fs.mkdirSync(home);
  for (const upgrade of [false, true]) {
    fs.writeFileSync(patch, [start, "- insert: []", end, ""].join("\n"));
    if (upgrade) setup();
    setup("--uninstall");
    assert.equal(fs.readFileSync(patch, "utf8"), "");
  }
}));

test("保留 MCP 托管块、用户条目、BOM、CRLF、块后新增项及无末尾换行", () =>
  isolated(({ patch, helper, home, setup }) => {
    fs.mkdirSync(home);
    const other = [
      "\uFEFF- id: private-extension", "  config: {}", "",
      "# >>> capybridge-mcp-on-demand (managed by scripts/setup-dsh-mcp-on-demand.mjs)",
      "- id: magpie-mcp-example", '  name: "@deepseek-ai/dsh-mcp-client"', "# <<< capybridge-mcp-on-demand", "", "",
    ].join("\r\n");
    fs.writeFileSync(patch, other);
    setup();
    const later = "- id: another-extension\r\n";
    fs.appendFileSync(patch, later);
    const first = fs.readFileSync(patch, "utf8");
    assert.ok(first.startsWith(other + start) && first.endsWith(end + "\r\n" + later));
    setup();
    assert.equal(fs.readFileSync(patch, "utf8"), first);
    setup("--uninstall");
    assert.equal(fs.readFileSync(patch, "utf8"), other + later);
    assert.ok(!fs.existsSync(helper));
    fs.writeFileSync(patch, other.trimEnd());
    setup();
    setup("--uninstall");
    assert.equal(fs.readFileSync(patch, "utf8"), other.trimEnd());
  }));

test("裁剪提示仅从 assistant 开头移除一次，压缩桥与网关的历史和答复摘要一致", () =>
  isolated(({ load }) => {
    const plugin = load();
    const prefix = HISTORY_TRUNCATION_PREFIX;
    const call = { id: "card", name: "read", arguments: "{}" };
    const original = [
      user(prefix + "用户原文"), assistant("正文" + prefix), assistant(prefix + "回答"),
      assistant(blocks(prefix + "回答")), assistant([...blocks(prefix), ...blocks("回答")]),
      { ...assistant(prefix.trimEnd()), toolCalls: [call] }, { role: "tool", toolCallId: call.id, content: prefix },
      assistant(prefix + prefix + "回答"), assistant([...blocks("正文"), ...blocks(prefix)]),
    ];
    const expected = [original[0], original[1], assistant("回答"), assistant(blocks("回答")), assistant(blocks("回答")),
      { ...assistant(""), toolCalls: [call] }, original[6], assistant(prefix + "回答"), original[8]];
    assert.deepEqual(sanitizeMessageUserMessages(original), expected);
    assert.deepEqual(plugin.messageDigestsOf(original), messageDigestsOf(expected));
    assert.deepEqual(original.map(plugin.replyDigest), expected.map(replyDigest));
  }));

test("每条非系统前缀、末轮回复、工具及 message_user 清洗与生产网关逐字符一致", () =>
  isolated(({ load }) => {
    const plugin = load();
    const envelope = args => JSON.stringify({ tool_calls: [{ name: "message_user", arguments: args }] });
    const final = envelope(JSON.stringify({ state: "final", text: 'done } " here' }));
    const messages = [
      system, user("plain"), assistant("reply"), developer,
      user([...blocks("before"), { type: "image_url", image_url: { url: "offline" } },
        ...blocks("[image omitted to fit request image limits; size]"), ...blocks("Image a; request preview 20x30px."),
        ...blocks("Attached image(s) from tool result:"), { type: "input_text", text: "after" }]),
      { ...assistant(""), toolCalls: [{ id: "id1", name: "read", arguments: '{"n":1}' }] },
      { role: "tool", toolCallId: "id1", name: "read", content: [...blocks("result"), { type: "image" }] },
      assistant(envelope({ state: "final", text: final })), assistant("done" + final + final), assistant(blocks(envelope({ state: "final", text: "visible" }))),
      assistant(envelope({ state: "progress", text: "hidden" })), assistant('{"tool_calls":['),
      { ...assistant([{ type: "output_text", text: "visible" }]), toolCalls: [{ id: "id2", name: "test", arguments: "{}" }] },
    ];
    for (let i = 1; i <= messages.length; i++) {
      const prefix = messages.slice(0, i);
      const canonical = sanitizeMessageUserMessages(prefix);
      const digests = messageDigestsOf(canonical);
      const prior = sentHistoryOf(canonical, digests);
      assert.deepEqual(plugin.messageDigestsOf(prefix), digests);
      assert.equal(plugin.hashDigests(digests), hashDigests(digests));
      if (prior) assert.deepEqual(plugin.historyOf(prefix), { count: prior.count, hash: prior.hash });
      assert.equal(plugin.replyDigest(prefix.at(-1)), replyDigest(canonical.at(-1)));
    }
    const native = [user(blocks("before")), assistant([...blocks("one"), ...blocks("two"),
      { type: "reasoning", text: "internal" }, { type: "tool-call", id: "a", name: "read", arguments: '{ "n": 1 }' }]),
      { role: "tool", toolCallId: "a", content: [...blocks("line1"), ...blocks("line2")] }];
    const wire = parseChatRequest({ model, messages: [native[0], { ...assistant("onetwo"),
      tool_calls: [{ id: "a", function: { name: "read", arguments: '{"n":1}' } }] },
      { role: "tool", tool_call_id: "a", content: "line1\nline2" }] }).messages;
    assert.deepEqual(plugin.messageDigestsOf(plugin.projectMessages(native)), messageDigestsOf(wire));
  }));

test("首轮独立模型切换通知不参与 firstPrompt，压缩助手与主桥的 sentHistory 全字段一致", () =>
  isolated(({ load }) => {
    const plugin = load();
    const prompt = user("请整理项目结构");
    const notice = "[model changed: assistant turns above this point were generated by auto/model; the session continues with capy/model]";
    for (const opening of [[prompt, user(notice)], [user(blocks(notice)), prompt]]) {
      const messages = [system, ...opening, assistant("完成"), user("继续")];
      const expected = sentHistoryOf(messages, withToolChoice(messageDigestsOf(messages), "none"), "demo");
      const actual = plugin.sentHistoryOf(messages, plugin.withToolChoice(plugin.messageDigestsOf(messages), "none"), "demo");
      assert.equal(expected.firstPrompt, messageDigestsOf([prompt])[0]);
      assert.equal(actual.firstPrompt, expected.firstPrompt);
      assert.deepEqual(actual, expected);
    }
  }));

test("生成的 CJS 与生产逐前缀核对核心、上下文、媒体、目录及工具选择", () =>
  isolated(({ load }) => {
    const plugin = load();
    const image = { type: "image_url", url: "data:image/png;base64,QQ==" };
    const compact = { ...user(blocks("checkpoint")), source: { kind: "compact-checkpoint", compactionId: "local" } };
    const wire = plugin.projectMessages([compact]);
    assert.equal(wire[0].source, undefined);
    assert.equal(compact.source.compactionId, "local");
    assert.deepEqual(plugin.messageDigestsOf(wire), messageDigestsOf([user(blocks("checkpoint"))]));
    const messages = [
      system, { ...user("环境"), source: { kind: "runtime-context", version: 2, replaces: true } },
      user("<system-reminder>Time sampled while preparing turn 1, step 2"),
      user("<system-reminder>Time sampled while preparing turn 1, step 2\n实际问题"),
      user(["<compacted-summary>", "摘要", "</compacted-summary>"].flatMap(blocks)),
      user("[Compaction Summary] previous work"), user("<summary>未闭合"),
      { ...user("记忆"), source: { kind: "memory-snapshot", version: "v2" } },
      user([{ type: "input_file", name: "notes", file_data: "data:text/plain;base64,QQ==" }]),
      developer, { ...assistant(""), toolCalls: [{ id: "r", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "r", content: "result", isError: false },
      user([...blocks("[From the result of read (tool call r):]"), image]),
      user([...blocks("Attached image(s) from tool result:"),
        ...blocks("Image img; request preview 32x32px. normalized copy at F:/project/demo.png"), image]),
      { role: "tool", toolCallId: "w", isError: true, error: { code: "TOOL_NOT_STARTED" }, content: "failed" },
      user([{ type: "text", text: "文档", attachmentDigest: "stable" }]),
      assistant("完成"), user("继续"),
    ];
    const root = "F:/project/demo";
    for (let end = 1; end <= messages.length; end++) {
      const prefix = messages.slice(0, end);
      const expected = withToolChoice(messageDigestsOf(prefix), "required");
      const actual = plugin.withToolChoice(plugin.messageDigestsOf(prefix), "required");
      assert.deepEqual(actual, expected);
      assert.equal(actual.toolChoiceHash, expected.toolChoiceHash);
      assert.deepEqual(plugin.historyProjectionOf(prefix, actual), historyProjectionOf(prefix, expected));
      assert.deepEqual(plugin.sentHistoryOf(prefix, actual, root), sentHistoryOf(prefix, expected, root));
    }
  }));

test("非系统摘要只接受整段，检查点的原始边界不能吞掉快照或追加过的消息", () => {
  const bridge = new CompactionBridge();
  const checkpoint = [user("summary"), assistant("tail"), user("question")];
  const snapshot = user("<system-reminder>Time sampled while preparing turn 2, step 1");
  const input = messages => ({ sessionId, modelId: model, messages, digests: messageDigestsOf(messages) });
  const shifted = [system, ...checkpoint.slice(0, 2), developer, checkpoint.at(-1)];
  const entry = { jamId: "old", modelId: model, sentCount: 1, prefixHash: hashMessages([user("old")]),
    replyHash: replyDigest(assistant("reply")) };
  try {
    const ticket = bridge.openSummary({ sessionId, mainModel: model, compactionId: "test",
      messageCount: 3, messagesHash: hashMessages(checkpoint) });
    for (const wrong of [[...shifted, user("more")], shifted.slice(0, -1), [...shifted.slice(0, -1), user("edit")]]) {
      assert.equal(bridge.matchSummary(input(wrong)), null);
    }
    assert.equal(bridge.matchSummary(input(shifted)).ticketId, ticket);
    const trailing = bridge.openSummary({ sessionId, mainModel: model, compactionId: "tail",
      messageCount: 3, messagesHash: hashMessages(checkpoint) });
    assert.equal(bridge.matchSummary(input([...checkpoint, developer]))?.ticketId, trailing);
    const commit = prefix => bridge.commitCompaction({ sessionId, mainModel: model, trigger: "pressure",
      compactionId: "test", originalCount: 1, originalPrefixHash: entry.prefixHash, originalReplyHash: entry.replyHash,
      checkpointCount: prefix.length, checkpointHash: hashMessages(prefix), shadowedCount: 2, retainedCount: 2 });
    commit(checkpoint);
    const claim = messages => bridge.claimSwitch({ ...input(messages), entry });
    for (const wrong of [[...shifted, developer, snapshot], [...shifted, assistant("echo")],
      [...shifted, { role: "tool", content: "result" }], [...shifted.slice(0, -1), user("modified")]]) {
      assert.equal(claim(wrong), null);
    }
    claim(shifted).release();
    claim([...shifted, user("next"), snapshot]).release();
    commit([snapshot]);
    assert.equal(claim([system, snapshot]), null);
    commit([system, ...checkpoint]);
    claim([system, ...checkpoint, user("new")]).release();
    commit([system, ...checkpoint]);
    assert.equal(claim(shifted), null);
  } finally {
    bridge.dispose();
  }
});

function history() {
  return [system, user(blocks(marker.repeat(300))), assistant(blocks("early")),
    user(blocks("middle")), assistant(blocks("answer")), user(blocks("retained question")), assistant(blocks("retained reply"))];
}

// 只模拟 DSH 的公开服务和可见投影。结果、替换与摘要流分别控制，允许在替换后模拟保存失败。
function harness(plugin, { initial = history(), shadowedCount = 4, stream, fault, controller = new AbortController() } = {}) {
  const nodes = initial.map((_, i) => i);
  const events = initial.map(data => ({ type: data.role + "/message", data }));
  const session = {
    id: sessionId, surface: { nodes }, get seq() { return events.length; },
    requestHeader: () => ({ config: { model: "capy/" + model } }),
    deriveMessages: () => nodes.map(seq => events[seq].data),
    eventAt: seq => events[seq],
  };
  const agent = { session };
  const llm = { stream: stream ?? async function* () { yield "summary"; } };
  const result = { compactionId: randomUUID(), shadowedSeqs: nodes.slice(1, shadowedCount + 1),
    shadowedRange: { start: 1, end: shadowedCount } };
  const failure = new Error("synthetic failure");
  const calls = [];
  class Engine {
    compactNow(...args) { return this.execute("manual", ...args); }
    compactIfNeeded(agent, trigger, signal) { return this.execute(trigger, agent, signal); }
    async execute(trigger, owner, signal) {
      assert.equal(owner, agent);
      assert.equal(signal, controller.signal);
      calls.push(trigger);
      if (fault === "empty") return null;
      events.push({ type: "compaction/start", data: { compactionId: result.compactionId } });
      const options = { purpose: "compaction", model: "capy/summary-model", sessionId, signal,
        messages: [...session.deriveMessages().slice(0, shadowedCount + 1), user(blocks("summarize"))] };
      for await (const _ of llm.stream(options)) {}
      if (fault === "unchanged") return result;
      const source = { kind: fault === "untrusted" ? "user" : "compact-checkpoint",
        compactionId: fault === "wrong-id" ? randomUUID() : result.compactionId };
      const checkpoint = { ...user(blocks("checkpoint")), source };
      nodes.splice(1, shadowedCount, events.length);
      events.push({ type: "user/message", data: checkpoint });
      if (fault === "throw") throw failure;
      if (fault === "abort") controller.abort();
      if (fault === "changed-tail") events[nodes.at(-1)].data = assistant(blocks("other"));
      if (fault === "wrong-range") result.shadowedSeqs[0] = 0;
      if (fault === "incomplete") return { compactionId: result.compactionId };
      return result;
    }
  }
  const compaction = new Engine();
  const original = [compaction.compactNow, compaction.compactIfNeeded, llm.stream];
  let dispose;
  plugin.apply({ compaction, llm, effect(fn) { dispose = fn(); } }, {});
  assert.notEqual(compaction.compactNow, original[0]);
  assert.notEqual(compaction.compactIfNeeded, original[1]);
  assert.notEqual(llm.stream, original[2]);
  return {
    session, result, failure, calls, llm,
    run: trigger => trigger === "manual" ? compaction.compactNow(agent, controller.signal, "command")
      : compaction.compactIfNeeded(agent, trigger, controller.signal),
    dispose() {
      dispose();
      assert.equal(compaction.compactNow, original[0]);
      assert.equal(compaction.compactIfNeeded, original[1]);
      assert.equal(llm.stream, original[2]);
      assert.ok(!Object.hasOwn(compaction, "compactNow") && !Object.hasOwn(compaction, "compactIfNeeded"));
    },
  };
}

// 每次调用持有独立的可变历史，同一 sessionId 共享 Cordis 服务。用 Promise 精确控制交叠顺序。
function controlled(plugin, inject, stream) {
  const llm = { stream: stream ?? async function* () { yield "ok"; } };
  const compaction = {
    compactNow: agent => agent.execute(),
    compactIfNeeded: agent => agent.execute(),
  };
  let dispose;
  plugin.apply({ compaction, llm, inject, effect(setup) { dispose = setup(); } }, {});
  async function summarize(service = llm, id = sessionId) {
    const options = { purpose: "compaction", model, sessionId: id, messages: [user(blocks("summarize"))] };
    for await (const _ of service.stream(options)) {}
  }
  function run(work, { initial = history(), id = sessionId, signal, auto = false } = {}) {
    let current = initial;
    const agent = {
      session: { id, deriveMessages: () => current }, options: { model },
      async execute() {
        await work();
        const compactionId = randomUUID();
        const source = { kind: "compact-checkpoint", compactionId };
        current = [initial[0], { ...user(blocks("checkpoint")), source }, ...initial.slice(5)];
        return { compactionId, shadowedSeqs: [1, 2, 3, 4] };
      },
    };
    return auto ? compaction.compactIfNeeded(agent, "pressure", signal) : compaction.compactNow(agent, signal);
  }
  return { llm, run, summarize, dispose };
}

for (const tracking of ["normal", "missing-snapshot"]) {
  test("并发压缩首笔先返回时第三笔不能认领第二笔摘要或提交 " + tracking, t =>
    loopback(async ({ plugin, bridge }) => {
      const opened = t.mock.method(bridge, "openSummary");
      const committed = t.mock.method(bridge, "commitCompaction");
      const dsh = controlled(plugin);
      const first = Promise.withResolvers(), second = Promise.withResolvers(), third = Promise.withResolvers();
      try {
        const tx1 = dsh.run(() => first.promise);
        const tx2 = dsh.run(async () => {
          await second.promise;
          await dsh.summarize();
        }, { auto: true, initial: tracking === "normal" ? history() : [system, user(blocks("no reply"))] });
        first.resolve();
        await tx1;
        const tx3 = dsh.run(async () => {
          await third.promise;
          await dsh.summarize();
        });
        second.resolve();
        await tx2;
        third.resolve();
        await tx3;
        assert.equal(opened.mock.callCount(), 0);
        assert.equal(committed.mock.callCount(), 0);
        const next = await dsh.run(() => dsh.summarize());
        assert.equal(opened.mock.callCount(), 1);
        assert.equal(committed.mock.callCount(), 1);
        assert.equal(committed.mock.calls[0].arguments[0].compactionId, next.compactionId);
      } finally {
        first.resolve();
        second.resolve();
        third.resolve();
        dsh.dispose();
      }
    }));
}

test("并发压缩首笔无法建立快照时仍跟踪，其他会话独立登记", t => loopback(async ({ plugin, bridge }) => {
  const opened = t.mock.method(bridge, "openSummary");
  const committed = t.mock.method(bridge, "commitCompaction");
  const dsh = controlled(plugin);
  const gate = Promise.withResolvers();
  const pending = dsh.run(() => gate.promise, { initial: [] });
  try {
    await dsh.run(() => dsh.summarize());
    await dsh.run(() => dsh.summarize(dsh.llm, "other"), { id: "other" });
    assert.deepEqual(opened.mock.calls.map(c => c.arguments[0].sessionId), ["other"]);
    assert.deepEqual(committed.mock.calls.map(c => c.arguments[0].sessionId), ["other"]);
  } finally {
    gate.resolve();
    await pending;
    dsh.dispose();
  }
}));

test("同会话交叠至最后一笔退出才恢复登记，另一会话的摘要和检查点独立", t =>
  loopback(async ({ plugin, bridge }) => {
    const opened = t.mock.method(bridge, "openSummary");
    const committed = t.mock.method(bridge, "commitCompaction");
    const dsh = controlled(plugin);
    const run = (id, gate) => {
      const initial = history();
      initial[5] = user(blocks("retained " + id));
      return dsh.run(async () => {
        if (gate) await gate.promise;
        await dsh.summarize(dsh.llm, id);
      }, { id, initial });
    };
    const a = Promise.withResolvers(), b = Promise.withResolvers();
    const first = run("A", a), second = run("A", b);
    const sessions = spy => spy.mock.calls.map(call => call.arguments[0].sessionId).sort();
    try {
      await run("B");
      a.resolve();
      await first;
      await run("A");
      b.resolve();
      await second;
      for (const spy of [opened, committed]) assert.deepEqual(sessions(spy), ["B"]);
      await Promise.all([run("A"), run("B")]);
      for (const spy of [opened, committed]) assert.deepEqual(sessions(spy), ["A", "B", "B"]);
      for (const call of committed.mock.calls) {
        const ticket = call.arguments[0];
        assert.equal(call.result, true);
        assert.equal(ticket.checkpointHash, hashMessages([
          user(blocks("checkpoint")), user(blocks("retained " + ticket.sessionId)), assistant("retained reply"),
        ]));
      }
    } finally {
      a.resolve();
      b.resolve();
      await Promise.allSettled([first, second]);
      dsh.dispose();
    }
  }));

test("动态注入在 llm 延迟就绪、热替换、销毁时分别绑定和还原原方法", t =>
  loopback(async ({ plugin, bridge }) => {
    const opened = t.mock.method(bridge, "openSummary");
    let bind, required, unbind;
    const dsh = controlled(plugin, (services, callback) => { required = services; bind = callback; });
    const a = { async *stream() { yield "a"; } }, b = { async *stream() { yield "b"; } };
    const originalA = a.stream, originalB = b.stream;
    function activate(service) {
      unbind?.();
      bind({ get: key => key === "llm" ? service : undefined, effect(setup) { unbind = setup(); } });
    }
    try {
      assert.deepEqual(required, ["llm"]);
      await dsh.run(() => dsh.summarize());
      assert.equal(opened.mock.callCount(), 0);
      activate(a);
      assert.notEqual(a.stream, originalA);
      await dsh.run(() => dsh.summarize(a));
      assert.equal(opened.mock.callCount(), 1);
      activate(b);
      assert.equal(a.stream, originalA);
      assert.notEqual(b.stream, originalB);
      await dsh.run(async () => { await dsh.summarize(a); await dsh.summarize(b); });
      assert.equal(opened.mock.callCount(), 2);
    } finally {
      unbind?.();
      dsh.dispose();
    }
    assert.equal(a.stream, originalA);
    assert.equal(b.stream, originalB);
  }));

for (const phase of ["open", "commit"]) {
  for (const interruption of ["cancel", "overlap"]) {
    test("环回请求途中失去唯一归属时仅撤销一次 " + phase + " " + interruption, t =>
      loopback(async ({ plugin, bridge }) => {
        const controller = new AbortController();
        const closed = t.mock.method(bridge, "closeSummary");
        const aborted = t.mock.method(bridge, "abortCompaction");
        const error = new Error("stream interrupted");
        let other, closedBeforeStream;
        const dsh = controlled(plugin, undefined, phase === "open" ? async function* () {
          closedBeforeStream = closed.mock.callCount();
          throw error;
        } : undefined);
        const method = phase === "open" ? "openSummary" : "commitCompaction";
        const original = bridge[method].bind(bridge);
        t.mock.method(bridge, method, fields => {
          const result = original(fields);
          if (interruption === "cancel") controller.abort();
          else other = dsh.run(() => {}, { auto: true });
          return result;
        });
        try {
          const task = dsh.run(() => dsh.summarize(), { signal: controller.signal });
          if (phase === "open") {
            await assert.rejects(task, e => e === error);
            assert.equal(closedBeforeStream, 1);
            assert.equal(closed.mock.callCount(), 1);
            assert.equal(closed.mock.calls[0].result, true);
          } else {
            await task;
            assert.equal(aborted.mock.callCount(), 1);
            assert.equal(aborted.mock.calls[0].result, true);
          }
          await other;
        } finally {
          dsh.dispose();
        }
      }));
  }
}

test("投影兼容缺省和损坏的工具参数，区分无文本、空白和多段工具输出", () => isolated(({ load }) => {
  const plugin = load();
  const call = args => ({ type: "tool-call", id: "a", name: "read", arguments: args });
  for (const [args, expected] of [[undefined, "{}"], [null, "{}"], ["{", "{"], ["", ""],
    ['{ "key": 2 }', '{"key":2}'], [{ key: 3 }, '{"key":3}']]) {
    const [message] = plugin.projectMessages([assistant([call(args)])]);
    assert.equal(message.toolCalls[0].arguments, expected);
    assert.equal(message.content, "");
  }
  for (const [content, expected] of [[[], "(no output)"], [blocks(""), "(no output)"],
    [blocks("  "), "(no tool output)"], [[...blocks("first"), ...blocks(""), ...blocks("last")], "first\nlast"]]) {
    const [message] = plugin.projectMessages([{ role: "tool", toolCallId: "a", content }]);
    assert.equal(message.content, expected);
  }
  const invalid = [null, true, 4, [], "null", "[]", "invalid"];
  for (const args of invalid) {
    const raw = JSON.stringify({ tool_calls: [{ name: "message_user", arguments: args }] });
    assert.equal(plugin.stripMessageUserEnvelopes(raw), sanitizeMessageUserMessages([assistant(raw)])[0].content);
  }
}));

test("投影省略空 user 和空 assistant，保留空白用户及带调用助手并按原节点核对替换", t =>
  loopback(async ({ plugin, bridge }) => {
    const committed = t.mock.method(bridge, "commitCompaction");
    const opened = t.mock.method(bridge, "openSummary");
    const retained = [user(blocks(" ")), user([]), assistant(blocks(" ")), assistant(blocks("visible"))];
    const initial = [system, user(blocks("old")), assistant([]), user(blocks("")), assistant(blocks("reply")), ...retained];
    const expected = [system, user(blocks("old")), assistant("reply"), user(blocks(" ")), assistant("visible")];
    assert.deepEqual(plugin.projectMessages(initial), expected);
    const dsh = harness(plugin, { initial });
    try {
      await dsh.run("pressure");
      assert.equal(opened.mock.callCount(), 1);
      assert.equal(opened.mock.calls[0].arguments[0].messageCount, 3);
      assert.equal(committed.mock.callCount(), 1);
      const ticket = committed.mock.calls[0].arguments[0];
      assert.equal(ticket.originalCount, 3);
      assert.equal(ticket.originalPrefixHash, hashMessages(expected.slice(1, -1)));
      assert.equal(ticket.checkpointCount, 3);
      assert.equal(ticket.checkpointHash, hashMessages([user(blocks("checkpoint")), ...expected.slice(-2)]));
      assert.equal(ticket.shadowedCount, 4);
      assert.equal(ticket.retainedCount, 2);
    } finally {
      dsh.dispose();
    }
  }));

test("投影仅在摘要流遇到工具图片时也不登记或切换，下一次压缩可恢复", t =>
  loopback(async ({ plugin, bridge }) => {
    const opened = t.mock.method(bridge, "openSummary");
    const committed = t.mock.method(bridge, "commitCompaction");
    const dsh = controlled(plugin);
    const image = { role: "tool", toolCallId: "a", content: [{ type: "image" }] };
    try {
      const result = await dsh.run(async () => {
        const options = { sessionId, purpose: "compaction", model, messages: [image, user(blocks("summarize"))] };
        for await (const _ of dsh.llm.stream(options)) {}
      });
      assert.ok(result.compactionId);
      assert.equal(opened.mock.callCount(), 0);
      assert.equal(committed.mock.callCount(), 0);
      await dsh.run(() => dsh.summarize());
      assert.equal(opened.mock.callCount(), 1);
      assert.equal(committed.mock.callCount(), 1);
    } finally {
      dsh.dispose();
    }
  }));

test("投影无法逐条核对工具图片、缺失节点或无助手时保留 DSH 结果但不挂票", t =>
  loopback(async ({ plugin, bridge }) => {
    const opened = t.mock.method(bridge, "openSummary");
    const committed = t.mock.method(bridge, "commitCompaction");
    const picture = { type: "image", attachment: { attachmentId: "offline" } };
    for (const variant of ["image", "image-with-text", "before", "after", "no-assistant"]) {
      const initial = history();
      const previousOpens = opened.mock.callCount();
      if (variant.startsWith("image")) initial[3] = { role: "tool", toolCallId: "read",
        content: variant === "image" ? [picture] : [...blocks("result"), picture] };
      if (variant === "no-assistant") initial.fill(user(blocks("pending")), 1);
      const dsh = harness(plugin, { initial });
      const derive = dsh.session.deriveMessages;
      dsh.session.deriveMessages = () => {
        const messages = derive();
        return variant === "before" || (variant === "after" && messages.length < initial.length)
          ? messages.slice(1) : messages;
      };
      try {
        assert.equal(await dsh.run("manual"), dsh.result);
        assert.equal(committed.mock.callCount(), 0, variant);
        assert.equal(opened.mock.callCount() - previousOpens, variant === "after" ? 1 : 0, variant);
      } finally {
        dsh.dispose();
      }
    }
  }));

async function passThrough(plugin) {
  for (const trigger of ["manual", "pressure"]) {
    const dsh = harness(plugin);
    try {
      assert.equal(await dsh.run(trigger), dsh.result);
      assert.deepEqual(dsh.calls, [trigger]);
    } finally {
      dsh.dispose();
    }
  }
}

test("未发布发现文件时手动与自动压缩原样通过，销毁时还原原型及流方法", () =>
  isolated(({ load }) => passThrough(load())));

for (const mode of ["closed", "wrong-token", "invalid-json"]) {
  test("发现信息不可用时两种入口都保留原结果并还原方法 " + mode, t => loopback(async ({ bridge, server, plugin }) => {
    const read = fs.readFileSync;
    // 仅在内存改写读取结果。磁盘发现文件由真实服务独占发布和清理。
    const record = JSON.parse(read(server.file, "utf8"));
    if (mode === "closed") {
      const port = createServer();
      await new Promise(resolve => port.listen(0, "127.0.0.1", resolve));
      record.port = port.address().port;
      await new Promise(resolve => port.close(resolve));
    } else if (mode === "wrong-token") record.token = "0".repeat(64);
    let reads = 0;
    const mock = t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (file !== server.file) return read(file, ...args);
      reads++;
      return mode === "invalid-json" ? "{" : JSON.stringify(record);
    });
    const opened = t.mock.method(bridge, "openSummary");
    const committed = t.mock.method(bridge, "commitCompaction");
    try {
      await passThrough(plugin);
      assert.ok(reads >= 2);
      assert.equal(opened.mock.callCount(), 0);
      assert.equal(committed.mock.callCount(), 0);
    } finally {
      mock.mock.restore();
    }
  }));
}

test("环回服务接受连接但不响应时，摘要等待有上限且引擎仍能返回", t => loopback(async ({ plugin, server }) => {
  let opens = 0;
  const stalled = createServer((req, res) => {
    req.resume();
    if (req.url === "/v1/compaction/summary/open") {
      opens++;
      return;
    }
    res.writeHead(503).end();
  });
  await new Promise(resolve => stalled.listen(0, "127.0.0.1", resolve));
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (file, ...args) => file === server.file
    ? JSON.stringify({ version: 1, token: "0".repeat(64), port: stalled.address().port }) : read(file, ...args));
  const dsh = harness(plugin);
  const watchdog = setTimeout(() => stalled.closeAllConnections(), 5000);
  const before = performance.now();
  try {
    assert.equal(await dsh.run("manual"), dsh.result);
    assert.equal(opens, 1);
    assert.ok(performance.now() - before < 4500);
  } finally {
    clearTimeout(watchdog);
    dsh.dispose();
    mock.mock.restore();
    stalled.closeAllConnections();
    await new Promise(resolve => stalled.close(resolve));
  }
}));

function capy(bridge, defaultReply) {
  const registry = new ConversationRegistry();
  const hub = new ToolBridgeHub();
  const trace = { created: [], read: [], sent: [], deltas: [], rotated: [], summarized: [], settled: [] };
  const app = {
    async sessionJwt() { return "offline"; },
    async getJam(_jwt, _org, id) {
      trace.read.push(id);
      return { id, status: "idle", ask: null };
    },
    async createJam(_jwt, _org, input) {
      trace.created.push(input);
      return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
    },
    async sendMessage(_jwt, _org, id, input) { trace.sent.push(id); trace.deltas.push(input.text); },
    async getContextUsage() { return {}; },
    async interruptJam() {},
  };
  let reply = defaultReply;
  const realtime = {
    async *stream({ jamId, signal, onSubscribed }) {
      onSubscribed?.();
      if (reply === null) {
        const call = hub.hold(jamId, { invocationId: randomUUID(), handler: "read", params: { path: "sample.txt" },
          respond: () => trace.settled.push(jamId) });
        assert.ok(call.held);
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return;
      }
      yield { type: "delta", text: reply };
      yield { type: "done" };
    },
  };
  const chat = new ChatUseCase({
    clock: Date, app, ids: { uuid: randomUUID, ulid: randomUUID }, realtime,
    device: { async ensure() { return { id: "offline" }; } },
    compactionBridge: bridge, conversations: registry, toolBridge: hub, toolsEnabled: true, tools: new PromptToolBridge(),
    onJamRotated: (from, to) => trace.rotated.push([from, to]),
    onCompactionSummaryFinished: id => trace.summarized.push(id),
  });
  const account = { uid: "offline", orgId: "offline", clerk: { sessionId: "offline" } };
  async function turn(messages, responseId, answer, options = {}) {
    reply = answer;
    const run = { conversation: { sessionId, declared: true }, responseId };
    const events = [];
    for await (const event of chat.stream(account, { model, messages, ...options }, run)) {
      if (event.type === "error") throw event.error;
      events.push(event);
    }
    return { run, events };
  }
  function dispose() {
    for (const { jamId } of trace.created) {
      hub.closeSession(jamId);
      hub.unregister(jamId);
    }
  }
  return { trace, registry, hub, turn, dispose, chat, app };
}

// 经真实 Responses 网关解析历史，摘要和主会话共用本轮生成的本地身份。
function responsesClient(bridge) {
  const client = capy(bridge, "ok");
  const { chat, app, registry } = client;
  const value = () => Buffer.from(randomUUID()).toString("base64url");
  const auth = { type: "oauth", access: value(), refresh: {
    clientJwt: value(), sessionId: "offline", userId: "tester", orgId: "demo",
  } };
  let current;
  const stream = chat.stream.bind(chat);
  chat.stream = (session, request, run) => {
    current = run;
    return stream(session, request, run);
  };
  const gateway = createGatewayFetch({
    getAuth: async () => auth, compactionBridge: bridge, conversations: registry, chat, app,
    loadCatalogFor: async () => ({ models: [model, "summary-model"].map(id => ({ id, name: id })) }),
    clock: Date, ids: { ulid: randomUUID }, logger: { event() {} }, toolsEnabled: true,
  });
  async function request(input, modelId = model) {
    const response = await gateway("https://offline.invalid/v1/responses", {
      method: "POST", headers: { "x-magpie-session": sessionId }, body: JSON.stringify({ model: modelId, input }),
    });
    const { id } = await response.json();
    return { status: response.status, id, kind: current?.historyKind, entry: registry.getResponse(id) };
  }
  return { ...client, request };
}

const reminder = text => user("<system-reminder>\n" + text + "\n</system-reminder>");
const intro = "The following information describes your current session:";
const replacement = "The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.";
const cleared = "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";
const memory = user("MNEMON RUNTIME MEMORY SNAPSHOT\nEntry annotations default to importance=normal and ages=days. Current instructions win. For old_text/oldText, use entry content only.\n\nUSER.md (user profile)\nNEW_MEMORY");
const fresh = reminder(replacement + "\n\nFRESH_ENV");
const refreshCases = {
  unchanged: [], add: [reminder(intro + "\n\nFRESH_ENV")], replace: [fresh],
  clear: [reminder(cleared), memory], memory: [memory], both: [fresh, memory],
};
// 只拼接助手文本。用户分段和字符串具有不同摘要，不能扁平化检查点。
const responseMessages = messages => messages.map(({ role, content }) => ({
  role, content: role === "assistant" && Array.isArray(content) ? content.map(part => part.text).join("") : content,
}));

for (const trigger of ["manual", "pressure"]) {
  for (const [mode, updates] of Object.entries(refreshCases)) {
    test(`压缩提交后立即刷新环境并追问：${trigger} ${mode}`, t => loopback(async ({ plugin, bridge }) => {
      const { request, trace, registry, dispose } = responsesClient(bridge);
      const commit = t.mock.method(bridge, "commitCompaction");
      const initial = responseMessages(history());
      initial.splice(3, 0, reminder(intro + "\n\nOLD_ENV_SNAPSHOT"));
      for (const item of initial) if (item.role === "assistant") item.content = "ok";
      let dsh;
      try {
        let old;
        for (const end of [2, 5, 7]) {
          old = await request(initial.slice(0, end));
          assert.equal(old.status, 200);
        }
        assert.equal(trace.created.length, 1);
        const before = structuredClone(old.entry);
        dsh = harness(plugin, { initial, shadowedCount: 5, async *stream(options) {
          const summary = await request([developer, ...responseMessages(options.messages)], "summary-model");
          assert.equal(summary.status, 200);
          assert.equal(summary.kind, "compaction_summary");
          assert.equal(summary.entry, undefined);
          assert.deepEqual(trace.summarized, [trace.created[1].jamId]);
          assert.deepEqual(registry.getResponse(old.id), before);
          assert.equal(commit.mock.callCount(), 0);
          yield "summary";
        } });
        assert.equal(await dsh.run(trigger), dsh.result);
        assert.equal(commit.mock.callCount(), 1);
        const ticket = commit.mock.calls[0].arguments[0];
        assert.equal(commit.mock.calls[0].result, true);
        assert.equal(ticket.trigger, trigger);
        assert.equal(ticket.originalPrefixHash, before.sentHistory.hash);
        assert.equal(ticket.originalReplyHash, before.replyHash);
        const checkpoint = responseMessages(dsh.session.deriveMessages());
        assert.equal(ticket.checkpointHash, hashDigests(messageDigestsOf(checkpoint).filter(d => d !== "system")));
        const prefix = [developer, ...checkpoint, ...updates];
        if (updates.length) {
          assert.ok(updates.every(isTurnUpdate));
          assert.equal(bridge.claimSwitch({ sessionId, entry: old.entry, modelId: model,
            messages: prefix, digests: messageDigestsOf(prefix) }), null);
        }
        const short = [...prefix, user("Q_AFTER_REFRESH")];
        const reads = trace.read.length, sends = trace.sent.length;
        const next = await request(short);
        assert.equal(next.status, 200);
        assert.equal(next.kind, "compacted");
        assert.ok(old.entry.dropped && !registry.getResponse(old.id));
        assert.equal(next.entry.key, before.key);
        assert.notEqual(next.entry.jamId, before.jamId);
        assert.equal(next.entry.sentCount, short.length);
        assert.equal(next.entry.prefixHash, hashMessages(short));
        assert.deepEqual(trace.read.slice(reads), [before.jamId]);
        assert.deepEqual(trace.rotated, [[before.jamId, next.entry.jamId]]);
        const prompt = trace.created[2].message;
        assert.doesNotMatch(prompt, /ONLY_IN_OLD_HISTORY_|OLD_ENV_SNAPSHOT|summarize/);
        assert.ok(prompt.length < trace.created[0].message.length);
        for (const text of ["checkpoint", "retained question", "Q_AFTER_REFRESH", ...updates.map(item => item.content)])
          assert.equal(prompt.split(text).length, 2);
        assert.equal(bridge.commitCompaction(ticket), false);
        assert.equal((await request(short)).status, 409);
        assert.equal(trace.created.length, 3);
        assert.equal(trace.sent.length, sends);
        const follow = await request([...short, assistant("ok"), user("NEXT_QUESTION")]);
        assert.equal(follow.status, 200);
        assert.equal(follow.entry.jamId, next.entry.jamId);
        assert.deepEqual(trace.sent.slice(sends), [next.entry.jamId]);
        assert.match(trace.deltas.at(-1), /NEXT_QUESTION/);
        assert.doesNotMatch(trace.deltas.at(-1), /Q_AFTER_REFRESH|FRESH_ENV|NEW_MEMORY|checkpoint|OLD_ENV|Earlier runtime-context/);
      } finally {
        dsh?.dispose();
        dispose();
      }
    }));
  }
}

// 独立模拟 pi-ai 的纯文本 Chat Completions 出口，故意改变系统提示数量和位置。
function wire(messages) {
  const body = [developer, system, ...messages.filter(m => !["system", "developer"].includes(m.role))
    .map(m => m.role === "assistant" ? assistant(m.content.map(p => p.text).join("")) : user(m.content))];
  return sanitizeMessageUserMessages(parseChatRequest({ model, messages: body }).messages);
}

async function longThread(client) {
  const all = wire(history());
  for (let i = 0; i < 3; i++) {
    const end = 3 + 2 * i;
    const { events } = await client.turn(all.slice(0, end), "old-" + i, all[end].content);
    assert.equal(events.at(-1).type, "done");
  }
  assert.equal(client.trace.created.length, 1);
  const entry = client.registry.getResponse("old-2");
  assert.equal(entry.replyHash, replyDigest(all.at(-1)));
  assert.deepEqual(entry.sentHistory, sentHistoryOf(all.slice(0, -1), messageDigestsOf(all.slice(0, -1)), ""));
  return entry;
}

for (const scenario of ["manual", "pressure", "pressure-queued"]) {
  test("生成的 CJS 经真实环回隔离摘要、切换短线程、追问、交付工具并回填 " + scenario, t =>
    loopback(async ({ plugin, bridge }) => {
      const opened = t.mock.method(bridge, "openSummary");
      const closed = t.mock.method(bridge, "closeSummary");
      const committed = t.mock.method(bridge, "commitCompaction");
      const client = capy(bridge);
      const { trace, registry, hub, turn } = client;
      const queued = scenario === "pressure-queued";
      const trigger = queued ? "pressure" : scenario;
      const question = user(blocks("fresh question"));
      let dsh;
      try {
        const old = await longThread(client);
        const before = structuredClone(old);
        const previousReads = trace.read.length, previousSends = trace.sent.length;
        dsh = harness(plugin, { initial: queued ? [...history(), question] : history(), async *stream(options) {
          assert.equal(opened.mock.callCount(), 1);
          const result = await turn(wire(options.messages), "isolated", "summary", { model: "summary-model" });
          assert.equal(result.run.historyKind, "compaction_summary");
          assert.equal(result.events.at(-1).type, "done");
          assert.equal(registry.getResponse("isolated"), undefined);
          assert.equal(registry.getResponse("old-2"), old);
          assert.deepEqual(old, before);
          assert.equal(trace.created.length, 2);
          assert.notEqual(trace.created[1].jamId, old.jamId);
          assert.deepEqual(trace.summarized, [trace.created[1].jamId]);
          assert.ok(trace.created[1].message.includes(marker));
          assert.equal(trace.read.length, previousReads);
          assert.equal(trace.sent.length, previousSends);
          assert.equal(committed.mock.callCount(), 0);
          yield result.events[0].text;
        } });
        assert.equal(await dsh.run(trigger), dsh.result);
        assert.equal(closed.mock.callCount(), 1);
        assert.equal(closed.mock.calls[0].result, false); // 已被 ChatUseCase 消费
        assert.equal(committed.mock.callCount(), 1);
        const commit = committed.mock.calls[0];
        assert.equal(commit.result, true);
        const checkpoint = wire(dsh.session.deriveMessages());
        const prior = sentHistoryOf(checkpoint, messageDigestsOf(checkpoint));
        assert.deepEqual(commit.arguments[0], {
          sessionId, compactionId: dsh.result.compactionId, mainModel: model, trigger,
          originalCount: old.sentHistory.count, originalPrefixHash: old.sentHistory.hash, originalReplyHash: old.replyHash,
          checkpointCount: prior.count, checkpointHash: prior.hash, shadowedCount: 4, retainedCount: queued ? 3 : 2,
        });
        assert.equal(opened.mock.calls[0].arguments[0].compactionId, dsh.result.compactionId);
        assert.deepEqual(old, before);
        const short = queued ? checkpoint : [...checkpoint, question];
        const first = await turn(short, "short", "short answer");
        assert.equal(first.run.historyKind, "compacted");
        assert.equal(first.events.at(-1).type, "done");
        const entry = registry.getResponse("short");
        assert.ok(old.dropped && entry.key === old.key && entry.jamId !== old.jamId);
        assert.deepEqual(trace.read.slice(previousReads), [old.jamId]);
        assert.equal(trace.sent.length, previousSends);
        assert.deepEqual(trace.rotated, [[old.jamId, entry.jamId]]);
        assert.equal(trace.created.length, 3);
        const prompt = trace.created[2].message;
        assert.ok(trace.created[0].message.includes(marker) && !prompt.includes(marker));
        assert.ok(prompt.length < trace.created[0].message.length && prompt.includes("checkpoint") && prompt.includes("retained reply"));
        assert.equal(prompt.split("fresh question").length, 2);
        for (let i = 0; i < 3; i++) assert.equal(registry.getResponse("old-" + i), undefined);
        const follow = [...short, assistant("short answer"), user("follow up")];
        await turn(follow, "follow", "second answer");
        assert.equal(registry.getResponse("follow"), entry);
        const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
        const toolInput = [...follow, assistant("second answer"), user("read sample")];
        const tool = await turn(toolInput, "tool", null, { tools });
        const event = tool.events.at(-1);
        assert.equal(event.type, "tool");
        assert.equal(event.calls.length, 1);
        assert.equal(event.calls[0].name, "read");
        assert.equal(hub.pendingFor(entry.jamId).length, 1);
        await turn([...toolInput, { ...assistant(""), toolCalls: event.calls },
          { role: "tool", toolCallId: event.calls[0].id, content: "ok" }], "settled", "finished", { tools });
        assert.deepEqual(trace.settled, [entry.jamId]);
        assert.deepEqual(trace.sent.slice(previousSends), [entry.jamId, entry.jamId]);
        assert.equal(trace.created.length, 3);
      } finally {
        dsh?.dispose();
        client.dispose();
      }
    }));
}

for (const fault of ["empty", "throw", "abort", "unchanged", "untrusted", "wrong-id", "wrong-range", "changed-tail", "incomplete", "stream"]) {
  test("压缩未成功或无法核验时不登记提交、不误切换 " + fault, t => loopback(async ({ plugin, bridge }) => {
    const opened = t.mock.method(bridge, "openSummary");
    const closed = t.mock.method(bridge, "closeSummary");
    const committed = t.mock.method(bridge, "commitCompaction");
    const client = capy(bridge);
    const streamError = new Error("stream failed");
    try {
      const entry = await longThread(client);
      for (const trigger of ["manual", "pressure"]) {
        const dsh = harness(plugin, { fault, stream: fault === "stream" ? async function* () { throw streamError; } : undefined });
        try {
          if (fault === "throw" || fault === "stream") {
            await assert.rejects(dsh.run(trigger), e => e === (fault === "throw" ? dsh.failure : streamError));
          } else {
            const result = await dsh.run(trigger);
            if (fault === "empty") assert.equal(result, null);
          }
        } finally {
          dsh.dispose();
        }
      }
      assert.equal(opened.mock.callCount(), fault === "empty" ? 0 : 2);
      assert.equal(closed.mock.callCount(), opened.mock.callCount());
      assert.ok(closed.mock.calls.every(call => call.result === true));
      assert.equal(committed.mock.callCount(), 0);
      const follow = await client.turn([...wire(history()), user("ordinary")], "ordinary", "ok");
      assert.notEqual(follow.run.historyKind, "compacted");
      assert.equal(client.registry.getResponse("ordinary"), entry);
      assert.deepEqual(client.trace.rotated, []);
      assert.equal(client.trace.created.length, 1);
    } finally {
      client.dispose();
    }
  }));
}
