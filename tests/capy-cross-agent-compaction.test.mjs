import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import {
  hasValidCompactionTail, isCompactionSummaryMessage, resolveCompactionSwitchMode,
} from "../src/capy/application/compaction-detect.mjs";
import {
  ConversationRegistry, hashDigests, hashMessages, messageDigestsOf, replyDigest, sentHistoryOf,
} from "../src/capy/application/conversation.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { decideTurn } from "../src/capy/application/turn-decision.mjs";
import { declaredHistory } from "../src/capy/application/turn-history.mjs";
import { buildTurnInput, classifyMessage } from "../src/capy/application/turn-projection.mjs";
import { PROMPT_CHAR_LIMIT, textOfContent } from "../src/capy/domain/chat.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

const user = content => ({ role: "user", content });
const assistant = content => ({ role: "assistant", content });
const system = { role: "system", content: "system rules" };
const developer = { role: "developer", content: "current rules" };
const update = user("<system-reminder>Time sampled while preparing turn 4, step 1");
const question = user("fresh question");
const ack = assistant("acknowledged");
const calls = (...ids) => ({ ...assistant(""), toolCalls: ids.map(id => ({ id, name: "read", arguments: "{}" })) });
const result = id => ({ role: "tool", toolCallId: id, content: "output" });
const claude = "This session is being continued from a previous conversation that ran out of context";
const codex = "Another language model started to solve this problem and produced a summary";
const dsh = ["<compacted-summary>", "retained fact", "</compacted-summary>"].map(text => ({ type: "text", text }));
const summary = user("<summary>retained fact</summary>");
const short = [summary, ack, question];
const original = [system, user("private old history ".repeat(200)), assistant("first"), user("second"),
  assistant("reply"), user("last")];
const answer = "source answer";

test("开关归一化，默认和未知值只允许标准摘要", () => {
  for (const value of [undefined, null, "", "unknown", " AUTO ", "True", true, "1", 1, " on "])
    assert.equal(resolveCompactionSwitchMode(value), "auto");
  for (const value of [false, " FaLse ", 0, "0", "oFF"]) assert.equal(resolveCompactionSwitchMode(value), "off");
  assert.equal(resolveCompactionSwitchMode(" Always "), "always");
});

test("识别各客户端的固定引导句和结构化前缀，支持分段文本", () => {
  for (const header of [claude, "The conversation is summarized below", codex, "The conversation so far was compacted",
    "<compaction_summary>", "<compaction-summary>", "<compacted-summary>", "<summary>", "<compaction>",
    "<conversation_summary>", "[Compaction Summary]", "[Conversation Summary]", "Conversation summary:",
    "Summary of earlier conversation:", "Summary of previous conversation:", "Earlier conversation summary:",
    "前情摘要：", "前情摘要:", "以下是前情摘要"]) {
    assert.equal(isCompactionSummaryMessage(user(" \n " + header + "\nfact")), true, header);
    assert.ok(isCompactionSummaryMessage(user([{ type: "input_text", text: header }, { type: "text", text: "fact" }])));
  }
  assert.ok(isCompactionSummaryMessage(user(dsh)));
  assert.ok(isCompactionSummaryMessage(user("client notice\n" + claude)));
  assert.ok(isCompactionSummaryMessage(user("x".repeat(400 - claude.length) + claude)));
});

test("普通提问、代码片段、非文本和工具消息不能触发自动切换", () => {
  for (const content of ["", "请给我一份摘要", "帮我总结一下", "请总结一下", "把以下代码修改成输出前情摘要：",
    "edit <summary> in the sample", "const text = '<compaction>'", "summary of a file", "Summary: see notes",
    "please explain " + codex, "x".repeat(400) + claude, "use [Conversation Summary] in docs", null,
    [{ type: "text", text: "<summary>" }, { type: "input_image" }]]) {
    assert.equal(isCompactionSummaryMessage(user(content)), false);
  }
  for (const patch of [{ role: "assistant" }, { role: "tool" }, { role: "developer" }, { role: "system" },
    { toolCallId: "t" }, { toolCalls: [{ id: "t" }] }, { toolCalls: {} }])
    assert.equal(isCompactionSummaryMessage({ ...summary, ...patch }), false);
});

test("只从连续末尾用户段取问题，追加范围不跨越确认或旧问题", () => {
  const prefix = [summary, ack, user("old"), assistant("old answer")];
  const tail = [update, system, question, developer, update];
  assert.ok(hasValidCompactionTail([...prefix, ...tail]));
  assert.ok(hasValidCompactionTail([...prefix, ...tail], prefix.length));
  assert.ok(!hasValidCompactionTail([...prefix, ...tail], 1));
  assert.ok(!hasValidCompactionTail([...short, update], short.length));
  for (const messages of [[], [summary, update], [system, developer], [question, ack, update],
    [...prefix, update], [...short, { ...question, toolCallId: "t" }], [{ ...question, toolCalls: [{ id: "t" }] }]])
    assert.equal(hasValidCompactionTail(messages), false);
});

test("压缩尾段复用整份历史的更新和提问事实，工具配对仍覆盖追加边界之前", () => {
  const prefix = [summary, calls("a", "b"), result("b"), update, result("a")];
  const image = user([{ type: "image_url", url: "data:image/png;base64,AA==" }]);
  for (const [tail, expected] of [
    [[image, system, update], false], [[image, question, update], true],
    [[user([{ type: "text", text: "[图片: demo.png]" }])], false],
    [[question, result("a")], false],
  ]) {
    const messages = [...prefix, ...tail];
    const facts = buildTurnInput(messages);
    const guarded = messages.map(m => ({ ...m, get content() { assert.fail("重复判定压缩消息"); } }));
    for (const start of [0, prefix.length]) {
      assert.equal(hasValidCompactionTail(messages, start), expected);
      assert.equal(hasValidCompactionTail(guarded, start, facts), expected);
      assert.equal(hasValidCompactionTail(messages, start, facts.slice(1)), expected);
    }
  }
});

test("工具核对覆盖整个历史，允许并行回填乱序，拒绝孤立、缺失、重复和跨问题回填", () => {
  const pair = [calls("a", "b"), result("b"), system, update, result("a")];
  assert.ok(hasValidCompactionTail([summary, ...pair, ack, question]));
  for (const batch of [[result("a")], [calls("a")], [calls("a"), result("b")], [calls("a", "b"), result("a")],
    [calls("a", "a"), result("a")], [calls("a"), result("a"), result("a")], [calls(""), result("")],
    [calls("a"), user("interleaved"), result("a")], [result("a"), calls("a")]]) {
    assert.ok(!hasValidCompactionTail([summary, ...batch, ack, question]));
    assert.ok(!hasValidCompactionTail([summary, ...batch, question], batch.length + 1));
  }
});

function plan(messages, { sent = original, patch, mode, canReconcile = true, ...extra } = {}) {
  const digests = messageDigestsOf(messages);
  const prior = messageDigestsOf(sent);
  const entry = {
    jamId: "source", sentCount: sent.length, prefixHash: hashDigests(prior), msgDigests: prior,
    sentHistory: sentHistoryOf(sent, prior), replyHash: replyDigest(assistant(answer)), lastUsed: 1, ...patch,
  };
  return decideTurn(entry, {
    messages, digests, history: declaredHistory(messages, digests, canReconcile), sameScope: true, now: 2,
    compactionSwitchMode: mode, ...extra,
  });
}

test("auto 识别客户端提示后的 Claude 摘要，仍须独立新问题且不改变普通消息分类", () => {
  const head = user("client notice\n" + claude);
  assert.equal(classifyMessage(head), "core");
  for (const middle of [[ack], [], [update]]) {
    const messages = [developer, head, ...middle, question];
    const decision = plan(messages, { mode: "auto" });
    assert.equal(decision.action, "compact_switch");
    assert.equal(decision.kind, "compacted");
    assert.notEqual(plan(messages, { mode: "off" }).action, "compact_switch");
  }
  assert.equal(plan([head, update], { mode: "auto" }).reason, "compaction_tail");
  for (const text of ["请解释 " + codex, "edit <summary> in the sample", "x".repeat(400) + claude]) {
    assert.equal(classifyMessage(user(text)), "core");
    assert.notEqual(plan([user(text), ack, question], { mode: "auto" }).action, "compact_switch");
  }
});

test("auto 保留显式压缩来源，其他来源、署名、工具引用和附件不能凭引导句切换", () => {
  const checkpoint = { ...user("已压缩的旧会话"), source: { kind: "compact-checkpoint" } };
  assert.equal(plan([checkpoint, ack, question], { mode: "auto" }).action, "compact_switch");
  for (const head of [
    { ...user(claude), source: { kind: "runtime-context" } },
    { ...user(claude), name: "worker" },
    { ...user(claude), tool_call_id: "a" },
    user([{ type: "text", text: claude, attachmentDigest: "document" }]),
  ]) {
    assert.equal(isCompactionSummaryMessage(head), false);
    assert.notEqual(plan([head, ack, question], { mode: "auto" }).action, "compact_switch");
  }
});

test("压缩仅适用于同域、可对账、首条被替换的显式全历史", () => {
  const { invalid, ...decision } = plan([developer, summary, question]);
  assert.equal(invalid.prefixMatch, false);
  assert.deepEqual(decision, { kind: "compacted", action: "compact_switch", start: 0, probe: "read_only", missing: "replace", allowTrim: false });
  for (const guard of [{ sameScope: false }, { canReconcile: false }, { toolReturn: { userTail: true } },
    { derived: { offset: () => -1 } }, { deltaInput: true }, { sent: [user("one")] }, { sent: [summary, assistant("other"), user("old")] },
    { patch: { sentHistory: undefined } }, { patch: { dropped: true } }, { patch: { heldTool: true } },
    { patch: { toolRecovery: { interrupted: {} } } }, { patch: { toolRecovery: { timedOut: true } } },
    { patch: { recoveryAttempt: "attempt" } }, { patch: { recoveryRootHash: "root" } }]) {
    for (const mode of ["auto", "always"]) assert.notEqual(plan(short, { ...guard, mode }).action, "compact_switch");
  }
  assert.equal(plan(short, { sent: [user("a"), user("b")] }).action, "compact_switch");
  assert.notEqual(plan(short, { sent: [user("a"), user("b")], mode: "always" }).action, "compact_switch");
});

test("前缀命中、系统移位、重复、记忆换位和可核验分叉优先", () => {
  const memory = label => user("MNEMON RUNTIME MEMORY SNAPSHOT\n"
    + "Entry annotations default to importance=normal. Current instructions win. For old_text/oldText, use entry content only.\n\n"
    + "USER.md (user profile)\n" + label);
  const sent = [summary, ack, user("previous")];
  const echo = assistant(answer);
  const prior = messageDigestsOf(sent);
  const point = { count: 2, hash: hashDigests(prior.slice(0, 2)), question: prior[2] };
  for (const mode of ["auto", "always"]) {
    assert.equal(plan([...sent, echo, question], { sent, mode }).kind, "matched");
    assert.equal(plan([system, ...sent, echo, question], { sent, mode }).kind, "system_shift");
    assert.equal(plan(sent, { sent, mode }).reason, "repeated_input");
    assert.equal(plan([...sent, echo, question, memory("new")], { sent: [...sent, memory("old")], mode }).kind, "memory_shift");
    assert.equal(plan(short, { sent, mode, patch: { rewindPoints: [point] } }).action, "fork");
    const replaced = [user(dsh), echo, question];
    const priorMemory = { sent: [...sent, memory("old")], mode };
    assert.equal(plan(replaced, priorMemory).reason, "memory_prefix");
    assert.equal(plan([...replaced, memory("new")], priorMemory).action, "compact_switch");
  }
});

test("index.mjs 通过静态导入到达 compaction-detect.mjs", () => {
  const seen = new Set();
  function visit(url) {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const source = readFileSync(url, "utf8");
    for (const [, specifier] of source.matchAll(/^(?:import|export)\s+(?:[^"';]*?\s+from\s+)?["'](\.[^"']+\.mjs)["']/gmu))
      visit(new URL(specifier, url));
  }
  visit(new URL("../index.mjs", import.meta.url));
  assert.ok(seen.has(new URL("../src/capy/application/compaction-detect.mjs", import.meta.url).href));
});

const session = { uid: "tester", orgId: "offline", clerk: { sessionId: "offline" } };
const conversation = { sessionId: "cross-agent", declared: true };
const tools = [{ type: "function", function: { name: "read", description: "private client tool", parameters: { type: "object" } } }];

async function fixture(t, mode) {
  const registry = new ConversationRegistry();
  const hub = new ToolBridgeHub();
  const state = { status: "idle" };
  const trace = { created: [], sent: [], read: [], rotated: [], failed: [], interrupted: [], logs: [] };
  const chat = new ChatUseCase({
    clock: Date, ids: { uuid: randomUUID, ulid: randomUUID }, conversations: registry,
    toolBridge: hub, toolsEnabled: true, device: { async ensure() { return { id: "device" }; } },
    ...mode !== undefined ? { compactionSwitchMode: mode } : {},
    logger: { event: (name, fields) => trace.logs.push([name, fields]) },
    onJamRotated: (from, to) => trace.rotated.push([from, to]),
    onJamRotationFailed: (from, to) => trace.failed.push([from, to]),
    app: {
      async sessionJwt() { return "offline"; },
      async getJam(_session, _org, id) {
        trace.read.push(id);
        state.onRead?.();
        if (state.status === "missing") throw new CapyError("not_found", "missing", { status: 404 });
        return { id, status: state.status, ask: null };
      },
      async createJam(_session, _org, input, _signal, _client, options) {
        trace.created.push({ ...input, options });
        if (state.failCreate) throw new Error("create failed");
        return { id: state.returnId ?? input.jamId, primaryMachine: { kind: "device" }, ask: null };
      },
      async sendMessage(_session, _org, id, input) { trace.sent.push({ id, text: input.text }); },
      async interruptJam(_session, _org, id) { trace.interrupted.push(id); },
    },
    realtime: {
      async *stream({ jamId, onSubscribed, signal }) {
        onSubscribed?.();
        if (state.hold) {
          const call = hub.hold(jamId, {
            invocationId: randomUUID(), handler: "read", params: { path: "demo.txt" }, respond() {},
          });
          assert.ok(call.held);
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
          return;
        }
        yield { type: "delta", text: answer };
        if (!state.disconnect) yield { type: "done" };
      },
    },
  });
  t.after(() => {
    for (const { jamId } of trace.created) {
      hub.closeSession(jamId);
      hub.unregister(jamId);
    }
  });
  const stream = (messages, run, extra = {}) => chat.stream(session, { model: "model", messages, ...extra }, run);
  async function turn(messages, overrides, extra) {
    const run = { conversation, responseId: "new", ...overrides };
    const events = [];
    for await (const event of stream(messages, run, extra)) {
      if (event.type === "error") throw event.error;
      events.push(event);
    }
    return { run, events };
  }
  await turn(original, { responseId: "old" });
  const entry = registry.getResponse("old");
  function retained() {
    assert.equal(registry.get(entry.key), entry);
    assert.equal(registry.getResponse("old"), entry);
    assert.equal(registry.getResponse("new"), undefined);
    assert.equal(entry.dropped, false);
    assert.equal(entry.busy, false);
    assert.equal(entry.prefixHash, hashMessages(original));
    assert.equal(entry.replyHash, replyDigest(assistant(answer)));
    assert.deepEqual(trace.rotated, []);
    assert.deepEqual(trace.sent, []);
    assert.ok(!trace.interrupted.includes(entry.jamId));
  }
  return { chat, registry, hub, state, entry, trace, turn, stream, retained };
}

for (const [agent, header, shapes] of [
  ["Claude Code", claude, ["UU", "UAU", "UAUAU"]],
  ["Codex", codex, ["UU", "UAU", "UUAU"]],
  ["DSH", dsh, ["UU", "UUAU"]],
  ["OpenCode", "[Compaction Summary] fact", ["UAU"]],
]) {
  for (const shape of shapes) {
    test(agent + " " + shape + " 默认无票切到完整短线程，旧引用只在完成时失效", async t => {
      const { stream, registry, trace, entry, turn } = await fixture(t);
      const middle = { UU: [], UAU: [ack], UAUAU: [ack, user("retained question"), assistant("kept answer")],
        UUAU: [user("retained question"), assistant("kept answer")] }[shape];
      const messages = [developer, user(header), ...middle, question];
      const run = { conversation, responseId: "new" };
      const events = stream(messages, run);
      assert.equal((await events.next()).value.type, "delta");
      assert.equal(registry.getResponse("old"), entry);
      assert.equal(registry.getResponse("new"), undefined);
      assert.deepEqual(trace.rotated, []);
      assert.equal((await events.next()).value.type, "done");
      assert.ok((await events.next()).done);
      assert.equal(run.historyKind, "compacted");
      const next = registry.getResponse("new");
      assert.equal(registry.getResponse("old"), undefined);
      assert.equal(next.key, entry.key);
      assert.ok(entry.dropped);
      assert.equal(next.rotationHistoryComplete, false);
      assert.equal(next.prefixHash, hashMessages(messages));
      assert.deepEqual(trace.read, [entry.jamId]);
      assert.deepEqual(trace.sent, []);
      assert.deepEqual(trace.rotated, [[entry.jamId, next.jamId]]);
      assert.equal(trace.created.length, 2);
      const candidate = trace.created[1];
      assert.equal(candidate.jamId, next.jamId);
      assert.equal(candidate.options.retry, false);
      for (const message of messages) assert.ok(candidate.message.includes(textOfContent(message.content)));
      assert.doesNotMatch(candidate.message, /private old history/);
      assert.deepEqual(trace.logs.filter(([key]) => key === "compaction_auto_switched"), [
        ["compaction_auto_switched", { jamId: entry.jamId, mode: "auto", oldSentCount: original.length, messages: messages.length }],
      ]);
      assert.ok(!JSON.stringify(trace.logs).includes(textOfContent(header)));
      assert.doesNotMatch(JSON.stringify(trace.logs), /private old history|fresh question/);
      await turn([...messages, assistant(answer), user("continue")], { responseId: "follow" });
      assert.deepEqual(trace.sent, [{ id: next.jamId, text: "continue" }]);
    });
  }
}

test("候选首批工具交付前绑定新线程，主轨提示词不带客户端工具表", async t => {
  const { state, turn, hub, trace, registry, entry } = await fixture(t);
  state.hold = true;
  const { run, events } = await turn(short, {}, { tools });
  const next = registry.getResponse("new");
  assert.equal(run.historyKind, "compacted");
  assert.equal(events.at(-1).type, "tool");
  assert.ok(next.heldTool && next.toolRecovery);
  assert.equal(hub.pendingFor(next.jamId).length, 1);
  assert.equal(registry.getResponse("old"), undefined);
  assert.deepEqual(trace.rotated, [[entry.jamId, next.jamId]]);
  assert.doesNotMatch(trace.created[1].message, /private client tool|tool_calls|JSON 信封/);
});

for (const mode of ["auto", "off"]) {
  test(mode + " 保留普通 UU 对账和不明确的 UAU、UAUAU 拒绝行为", async t => {
    const { entry, turn, trace, retained } = await fixture(t, mode);
    const head = mode === "off" ? summary : user("edited question");
    for (const middle of [[ack], [ack, user("old"), assistant("reply")]]) {
      await assert.rejects(turn([head, ...middle, question]), { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u });
      retained();
    }
    const { run } = await turn([head, question]);
    assert.equal(run.historyKind, "reconciled");
    assert.equal(trace.created.length, 1);
    assert.equal(trace.sent[0].id, entry.jamId);
    assert.match(trace.sent[0].text, /客户端历史有变化/);
  });
}

test("always 接受自定义短历史，条数按非系统消息计算，failed 可替换", async t => {
  const { entry, state, turn, trace } = await fixture(t, " Always ");
  state.status = "failed";
  const messages = [system, user("custom"), developer, ack, system, user("kept"), ack, question];
  assert.equal((await turn(messages)).run.historyKind, "compacted");
  assert.deepEqual(trace.rotated, [[entry.jamId, trace.created[1].jamId]]);
  assert.equal(trace.sent.length, 0);
});

test("远端确实不存在时释放旧占位并按完整短输入重建", async t => {
  const { state, turn, trace, registry, entry } = await fixture(t);
  state.status = "missing";
  assert.equal((await turn(short)).run.historyKind, "new");
  assert.ok(entry.dropped);
  assert.equal(registry.getResponse("new").jamId, trace.created[1].jamId);
  assert.deepEqual(trace.sent, []);
  assert.deepEqual(trace.rotated, []);
  for (const message of short) assert.ok(trace.created[1].message.includes(message.content));
});

for (const guard of ["heldTool", "hasPending", "hasReservation", "toolRecovery", "recoveryAttempt", "recoveryRootHash", "responseId"]) {
  test("短输入不能越过 " + guard + " 守卫", async t => {
    const f = await fixture(t);
    if (guard === "hasPending") t.mock.method(f.hub, "hasPending", () => true);
    if (guard === "hasReservation") t.mock.method(f.hub.invocations, "hasPendingForJam", () => true);
    if (guard === "heldTool") f.entry.heldTool = true;
    if (guard === "toolRecovery") f.entry.toolRecovery = { interrupted: {} };
    if (guard === "recoveryAttempt") f.entry.recoveryAttempt = "attempt";
    if (guard === "recoveryRootHash") f.entry.recoveryRootHash = hashDigests([""]);
    const responseId = guard === "responseId" ? "old" : "new";
    await assert.rejects(f.turn([summary, question], { responseId }), ["hasPending", "hasReservation"].includes(guard)
      ? { status: 503 } : guard === "responseId" ? { status: 400 } : { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u });
    assert.deepEqual(f.trace.read, []);
    assert.equal(f.trace.created.length, 1);
    f.retained();
  });
}

test("孤立工具、未关闭的调用和待确认回填均不能借压缩投递", async t => {
  const f = await fixture(t);
  for (const batch of [[result("a")], [result("a"), ack], [calls("a")], [calls("a"), result("a")]]) {
    await assert.rejects(f.turn([summary, ...batch, question]), { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u });
    f.retained();
  }
  assert.equal(f.trace.created.length, 1);
  assert.equal(f.trace.read.length, 0);
  const closed = [summary, calls("a"), result("a"), ack, question];
  assert.equal((await f.turn(closed)).run.historyKind, "compacted");
});

test("禁用原生桥或没有工具桥时也不能把待确认回填带进短线程", async t => {
  const f = await fixture(t);
  const messages = [summary, calls("a"), result("a"), question];
  f.chat.options.toolsEnabled = false;
  f.chat.options.nativeBridgePrimary = false;
  await assert.rejects(f.turn(messages), { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u });
  f.chat.options.toolBridge = undefined;
  await assert.rejects(f.turn(messages), { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u });
  assert.equal(f.trace.created.length, 1);
  assert.deepEqual(f.trace.read, []);
  f.retained();
});

test("previous_response_id 增量只能续发引用的原线程", async t => {
  const f = await fixture(t, "always");
  const resume = messages => f.turn(messages, { reuseEntry: f.entry, deltaInput: true }, { previousResponseId: "old" });
  await assert.rejects(resume(short), { status: 409, retryable: false, message: /答复.*改写/ });
  f.retained();
  const { run } = await resume([summary, assistant(answer), question]);
  assert.equal(run.historyKind, "incremental");
  assert.equal(f.registry.getResponse("new"), f.entry);
  assert.equal(f.trace.created.length, 1);
  assert.equal(f.trace.sent[0].id, f.entry.jamId);
  assert.deepEqual(f.trace.rotated, []);
});

for (const status of ["running", "waiting", "offline", "unknown"]) {
  test("远端 " + status + " 只读一次后返回 503，不中断或重建", async t => {
    const f = await fixture(t);
    f.state.status = status;
    await assert.rejects(f.turn(short), { status: 503 });
    assert.deepEqual(f.trace.read, [f.entry.jamId]);
    assert.equal(f.trace.created.length, 1);
    f.retained();
  });
}

for (const when of ["probe", "missing", "upload", "commit"]) {
  test("等待期间出现工具预留时中止切换 " + when, async t => {
    const f = await fixture(t);
    let reserved = false;
    const reserve = () => { reserved = true; };
    t.mock.method(f.hub.invocations, "hasPendingForJam", id => id === f.entry.jamId && reserved);
    if (when === "probe" || when === "missing") f.state.onRead = reserve;
    if (when === "missing") f.state.status = "missing";
    const overrides = when === "upload" ? { uploadFiles: async () => { reserve(); return []; } }
      : when === "commit" ? { onThread: reserve } : {};
    await assert.rejects(f.turn(short, overrides), { status: 503 });
    assert.equal(f.trace.created.length, when === "commit" ? 2 : 1);
    f.retained();
  });
}

test("探测后磁盘分支改变，短线程不能覆盖外部推进", async t => {
  const f = await fixture(t);
  f.state.onRead = () => t.mock.method(f.registry, "matchesDisk", () => false);
  await assert.rejects(f.turn(short), { status: 400, message: /快照/ });
  assert.equal(f.trace.created.length, 1);
  f.retained();
});

for (const fault of ["create", "unexpected_id", "disconnect", "cancel", "close", "save", "oversized"]) {
  test("自动切换失败保留旧线程、锁和引用 " + fault, async t => {
    const f = await fixture(t);
    if (fault === "create") f.state.failCreate = true;
    if (fault === "unexpected_id") f.state.returnId = "unrelated";
    if (fault === "disconnect") f.state.disconnect = true;
    if (fault === "save") f.registry.store = { save() { throw new Error("storage"); } };
    if (fault === "cancel" || fault === "close") {
      const controller = new AbortController();
      const events = f.stream(short, { conversation, responseId: "new", signal: controller.signal });
      assert.equal((await events.next()).value.type, "delta");
      if (fault === "cancel") {
        controller.abort();
        await assert.rejects(events.next(), { name: "AbortError" });
      } else await events.return();
    } else if (fault === "oversized") {
      const large = [summary, user("x".repeat(PROMPT_CHAR_LIMIT)), question];
      await assert.rejects(f.turn(large), { status: 400, message: /过长.*保留原会话/ });
      assert.deepEqual(f.trace.read, []);
    } else await assert.rejects(f.turn(short));
    assert.equal(f.trace.created.length, fault === "oversized" ? 1 : 2);
    assert.equal(f.trace.failed.length, fault === "oversized" ? 0 : 1);
    if (["disconnect", "close", "cancel", "save"].includes(fault))
      assert.deepEqual(f.trace.failed, [[f.entry.jamId, f.trace.created[1].jamId]]);
    f.retained();
  });
}
