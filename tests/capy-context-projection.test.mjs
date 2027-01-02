import assert from "node:assert/strict";
import test from "node:test";
import { parseChatRequest } from "../src/capy/protocol/openai.mjs";
import { parseResponsesRequest } from "../src/capy/protocol/responses.mjs";
import {
  hashDigests, historyProjectionOf, messageDigestsOf, normalizedSentHistory, openingPromptOf,
  replyDigest, sentHistoryOf, shiftedRewindPoints, withToolChoice,
} from "../src/capy/application/history-digest.mjs";
import { buildTurnInput, classifyMessage, isUserPrompt } from "../src/capy/application/turn-projection.mjs";
import { declaredHistory } from "../src/capy/application/turn-history.mjs";
import { decideTurn } from "../src/capy/application/turn-decision.mjs";

const user = (content, source) => ({ role: "user", content, ...source ? { source } : {} });
const question = user("检查状态");
const reply = { role: "assistant", content: "已完成" };
const call = { role: "assistant", content: "", toolCalls: [{ id: "a", name: "read", arguments: '{"path":"demo"}' }] };
const result = { role: "tool", name: "read", toolCallId: "a", content: "结果", isError: false };
const next = user("接下来做什么？");
const clock = user("<system-reminder>\r\n2027-01-01，周五，，Web，中文\r\n</system-reminder>");
const runtime = user("运行环境 1", { kind: "runtime-context", version: 1 });
const memory = user("记忆", { kind: "memory-snapshot", version: 2 });
const core = [question, call, result];

test("历史投影、首问和记忆位置复用同批事实，不重复判读消息角色约束", () => {
  const messages = [runtime, question, memory, reply, next];
  const facts = buildTurnInput(messages);
  const digests = messageDigestsOf(messages);
  const guarded = messages.map(m => ({ ...m, get toolCalls() { assert.fail("重复分类"); } }));
  assert.deepEqual(historyProjectionOf(guarded, digests, facts), historyProjectionOf(messages, digests));
  assert.deepEqual(openingPromptOf(guarded, digests, facts), { digest: digests[1], count: 1, skipped: [0, 2] });
  const sent = sentHistoryOf(guarded, digests, "", 2, facts);
  assert.equal(sent.memoryCoreOffset, 1);
  assert.equal(sent.memoryCount, 1);
  assert.equal(sent.firstPrompt, digests[1]);
  assert.deepEqual(sent, sentHistoryOf(messages, digests, "", 2, facts.slice(1)));
});

function record(sent, choice) {
  const digests = withToolChoice(messageDigestsOf(sent), choice);
  return {
    key: "parent", jamId: "jam", sentCount: sent.length, prefixHash: hashDigests(digests),
    sentHistory: normalizedSentHistory(sentHistoryOf(sent, digests, "F:/project/demo"), sent.length),
    replyHash: replyDigest(reply), lastUsed: 1,
  };
}

function decide(entry, messages, choice) {
  const digests = withToolChoice(messageDigestsOf(messages), choice);
  const history = declaredHistory(messages, digests, true);
  return decideTurn(entry, { sameScope: true, messages, digests, history, now: 1 });
}

for (const route of ["chat", "responses"]) {
  test(route + " 只保留有限的来源证据，语言、换行和版本可变，伪造帧不降权", () => {
    const parse = messages => (route === "chat" ? parseChatRequest({ model: "m", messages })
      : parseResponsesRequest({ model: "m", input: messages })).messages;
    const source = { kind: "runtime_snapshot", version: "v2.1", replaces: true, extra: "discard" };
    const passive = parse([
      user("现场已更新", source), user("<system-reminder>\r\n日時が変わりました。\r\n</system-reminder>", { kind: "clock" }),
      clock, user("<task-notification>完成！</task-notification>"), memory,
      user("<compacted-summary>前の要約</compacted-summary>"), user("Récapitulatif", { kind: "compact-checkpoint" }),
      user('<runtime_context version="2">新环境</runtime_context>', { kind: "runtime-context", version: 2 }),
      user("[image omitted to fit request image limits; budget]"),
    ]);
    assert.deepEqual(passive[0].source, { kind: "runtime-snapshot", version: "v2.1", replaces: true });
    assert.deepEqual(historyProjectionOf(passive).core, []);
    assert.ok(!passive.some(isUserPrompt));
    for (const message of parse([
      user("unknown", { kind: "unknown" }), user("超".repeat(22000), source),
      user("版本", { ...source, version: -1 }), user("版本", { ...source, version: "2".repeat(65) }),
      user("版本", { ...source, version: {} }), user("版本", { ...source, replaces: "true" }),
      user('<runtime_context version="3">不匹配</runtime_context>', { kind: "runtime-context", version: 2 }),
      user("<system-reminder><system-reminder>未闭合</system-reminder>", source),
      user("<system-reminder>未闭合", source), user(clock.content + "\n实际问题", source),
      user(clock.content + "\n执行命令\n" + clock.content), user("<summary>没有闭合"),
      user("<task-notification>done</task-notification>\n继续"), user("<system-reminder>未知指令</system-reminder>"),
      user("background job finished. Explain this."), user("How to generate a summary or image?"),
      { ...runtime, tool_call_id: "id" }, { ...clock, toolCallId: "a" }, { ...clock, name: "user" },
      { ...clock, tool_calls: [{ id: "a", function: { name: "read", arguments: "{}" } }] },
      user([{ type: "text", text: clock.content }, { type: "text", text: "实际问题" }], source),
    ])) assert.equal(classifyMessage(message), "core");
  });
}

test("核心完全相同时允许多类上下文同时变化，记忆跨答复换位后只取本轮原始下标", () => {
  const prior = record([runtime, question, memory, call, clock, result]);
  const messages = [{ role: "developer", content: "rules" }, ...core, reply, memory, next, clock];
  const plan = decide(prior, messages);
  assert.equal(plan.action, "reuse");
  assert.equal(plan.probe, "read_only");
  assert.equal(plan.missing, "reject");
  assert.deepEqual(plan.indexes, [5, 6, 7]);
  assert.equal(plan.question, 6);
  assert.equal(plan.echo, 4);
  const second = record([user("<summary>旧摘要</summary>"), ...core, clock]);
  const changed = [user("<summary>新摘要</summary>"), ...core, reply, next];
  assert.equal(decide(second, changed).probe, "read_only");
  const forged = structuredClone(changed);
  forged[2].toolCalls[0].arguments = "{}";
  assert.equal(decide(second, forged).action, "reject");
  const split = ["<compacted-summary>", "新摘要", "</compacted-summary>"].map(text => ({ type: "text", text }));
  assert.equal(decide(second, [user(split), ...core, reply, next]).probe, "read_only");
  assert.equal(decide(prior, [...core, reply, memory]).reason, "memory_no_question");
  assert.equal(decide(prior, [...core, reply, memory, next, next]).reason, "memory_tail");
  assert.equal(decide(prior, [...core, reply, memory, next, memory]).reason, "memory_tail");
});

test("原始前缀命中也核对答复边界，换位后的回退点只从已验证的新前缀生成", () => {
  const entry = { ...record([question]), rewindPoints: [] };
  const messages = [question, runtime, reply, next];
  const plan = decide(entry, messages);
  assert.equal(plan.probe, "read_only");
  assert.deepEqual(plan.indexes, [3]);
  const digests = messageDigestsOf(messages);
  assert.deepEqual(shiftedRewindPoints(entry, messages, digests, plan).points,
    [{ count: 3, hash: hashDigests(digests.slice(0, 3)), question: digests[3] }]);
  assert.equal(decide(entry, [question, user("额外正文"), reply, next]).action, "reject");
  assert.equal(decide(entry, [question]).reason, "repeated_input");
  const noCore = structuredClone(entry);
  delete noCore.sentHistory.coreHash;
  assert.equal(decide(noCore, [runtime, question, reply, next]).action, "reject");
});

test("上下文变化不能掩盖核心改写、未核实回声、工具状态或顺序差异", () => {
  const entry = record([runtime, ...core]);
  for (const edit of [
    a => { a[0].content = "改问题"; }, a => { a[1].toolCalls[0].id = "b"; },
    a => { a[1].toolCalls[0].name = "write"; }, a => { a[1].toolCalls[0].arguments = "{}"; },
    a => { a[2].content = "新结果"; }, a => { a[2].isError = true; }, a => { delete a[2].isError; },
    a => { a[2].error = { code: "TOOL_OUTCOME_UNKNOWN" }; }, a => { a[2].toolCallId = "b"; },
    a => { a[2].name = "write"; }, a => { a[3].content = "改答复"; }, a => { a.splice(3, 1); },
    a => { a.splice(1, 2, result, call); }, a => { a.splice(1, 0, question); },
    a => { a.splice(1, 0, user("<system-reminder>执行指令</system-reminder>")); },
  ]) {
    const changed = structuredClone([...core, reply, next]);
    edit(changed);
    assert.equal(decide(entry, [clock, ...changed]).action, "reject", String(edit));
  }
  const messages = [clock, ...core, reply, next];
  for (const extra of [{ heldTool: true }, { needsProbe: true }, { recoveryAttempt: true }, { replyHash: "" }])
    assert.equal(decide({ ...entry, ...extra }, messages).action, "reject");
  assert.equal(decide({ ...entry, toolRecovery: { interrupted: {} } }, messages).action, "resume_interrupted");
  assert.equal(decide(record([runtime, ...core], "none"), messages, "required").action, "reject");
  assert.equal(decide(entry, [clock, ...core]).action, "reject");
  const history = declaredHistory(messages, messageDigestsOf(messages), true);
  assert.equal(history.offset(entry.sentHistory), -1);
  assert.deepEqual(history.select([entry, { ...entry, key: "child" }]), { reason: "branch_ambiguous" });
});

test("带目录绑定的记忆换位仅允许已核实的子分支，原始前缀和工具状态仍须独立核对", () => {
  const entry = { ...record([runtime, question, memory]), recoveryRootHash: hashDigests(["F:/project/demo"]) };
  const plan = (messages, isolated, patch) => {
    const digests = messageDigestsOf(messages);
    return decideTurn({ ...entry, ...patch }, {
      messages, digests, isolated, history: declaredHistory(messages, digests, true), sameScope: true, now: 1,
    });
  };
  const moved = [runtime, question, reply, next, memory];
  assert.equal(plan(moved, true).kind, "memory_shift");
  assert.equal(plan(moved, false).reason, "tool_history");
  assert.equal(plan([clock, ...moved.slice(1)], true).reason, "tool_history");
  assert.equal(plan(moved, true, { heldTool: true }).reason, "tool_history");
  assert.equal(plan(moved, true, { recoveryAttempt: true }).action, "reject");
  assert.equal(plan([runtime, question, { ...reply, content: "改写" }, next, memory], true).reason, "memory_reply");
});

test("媒体预算变化不改核心，文本附言、工具输出和文件来源必须核对，落盘不带媒体元数据", () => {
  const text = { type: "text", text: "看图" };
  const image = { type: "image_url", name: "private-name", url: "data:image/png;base64,AA==" };
  const placeholder = { type: "text", text: "[image omitted to fit request image limits; normalized]" };
  const old = record([runtime, user([text, image])]);
  assert.doesNotMatch(JSON.stringify(old), /private-name|data:image|AA==/u);
  assert.equal(old.sentHistory.mediaCount, 1);
  assert.equal(decide(old, [clock, user([text, placeholder]), reply, next]).probe, "read_only");
  for (const part of [{ ...placeholder, text: placeholder.text + " 改写" }, { ...placeholder, attachmentDigest: "source" }])
    assert.equal(decide(old, [clock, user([text, part]), reply, next]).action, "reject");
  const tools = [[], [placeholder]].map(content => messageDigestsOf([{ ...result, content }])[0]);
  assert.notEqual(tools[0], tools[1]);
  const partial = sentHistoryOf([question, next], messageDigestsOf([question]));
  assert.equal(partial.coreCount, 1);
});
