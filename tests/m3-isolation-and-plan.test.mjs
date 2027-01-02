import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { classifySyntheticToolResult } from "../src/capy/adapters/compat/client-messages.mjs";
import { collectAttachments } from "../src/capy/application/attachments.mjs";
import { checkReturnWithQuestion, selectIsolatedBranch } from "../src/capy/application/branch-isolation.mjs";
import { digest, hashDigests, messageDigestsOf, replyDigest, sentHistoryOf } from "../src/capy/application/history-digest.mjs";
import {
  inspectSidechat, isQuestion, isSyntheticToolResult, sidechatMessages, sidechatScope, verifiedPrefix,
} from "../src/capy/application/sidechat-fork.mjs";
import {
  interruptedQuestions, latestToolReturn, recoveryQuestions, settledHistory,
} from "../src/capy/application/tool-recovery.mjs";
import { declaredHistory } from "../src/capy/application/turn-history.mjs";
import {
  buildTurnInput, isActiveUserFact, isPassiveUser, isUserPrompt, messageFactOf,
} from "../src/capy/application/turn-projection.mjs";
import { activitySnapshot } from "../src/capy/application/turn-reuse.mjs";

const toolConflict = { status: 409, retryable: false, message: /工具可能已执行.*检查文件或进程状态/u };

const user = content => ({ role: "user", content });
const text = text => ({ type: "text", text });
const goal = user("Inspect this file");
const card = { role: "assistant", content: "", toolCalls: [{ id: "c", name: "read", arguments: "{}" }] };
const result = { role: "tool", toolCallId: "c", content: "ok" };
const forked = { ...result, id: "forked-tool-result-c-1", isError: true, content: "TOOL_OUTCOME_UNKNOWN" };
const question = user("Fix foo.js");
const marker = text("Attached image(s) from tool result:");
const omitted = text("[image omitted to fit request image limits; preview]");
const image = { type: "image_url", url: "data:image/png;base64,AA==" };
const memory = user("MNEMON RUNTIME MEMORY SNAPSHOT\n"
  + "Entry annotations default to importance=normal. Current instructions win. For old_text/oldText, use entry content only.\n\n"
  + "USER.md (user profile)\nfixture");
const environment = user("<environment_context><cwd>F:/project/demo</cwd></environment_context>");
const notice = user("<task_notification>done</task_notification>");
const summary = user("The conversation so far was compacted\nEarlier details");

test("侧聊通过 TurnInput 复用 compat 方言分类器，不保留旧模板、图片和提醒正则", () => {
  const source = readFileSync(new URL("../src/capy/application/sidechat-fork.mjs", import.meta.url), "utf8");
  const projection = readFileSync(new URL("../src/capy/application/turn-projection.mjs", import.meta.url), "utf8");
  assert.match(projection, /classifySyntheticToolResult[^;]*from "\.\.\/adapters\/compat\/client-messages\.mjs"/u);
  assert.match(source, /turnFactsOf[^;]*from "\.\/turn-projection\.mjs"/u);
  assert.doesNotMatch(source, /classifySyntheticToolResult|isToolImageEchoText|inspectMessage/u);
  for (const literal of [
    "MNEMON RUNTIME MEMORY SNAPSHOT", "TOOL_OUTCOME_UNKNOWN", "The history inherited by this branch",
    "[image omitted", "request preview", "Attached image", "<system-reminder>", "<task", "job_list",
    "STARTED", "ERROR_LABEL", "INTERRUPTED", "SERIALIZED", "resultKind", "IMAGE_ECHO", "FILE_LABEL",
  ]) assert.ok(!source.includes(literal), literal);
});

const prefix = [goal, card, result];
const prior = settledHistory(prefix, messageDigestsOf(prefix));
const reject = reason => { throw new Error(reason); };
const offer = { ids: new Set(["c"]) };
for (const [label, message, intent] of [
  ["疑问句", user("Why?"), "question"],
  ["祈使句", question, "instruction"],
  ["时钟后追加正文", user("<system-reminder>\nTime sampled while preparing turn 3, step 1\n</system-reminder>\nExplain this time."), "instruction"],
  ["独立用户文件", user([{ type: "file", data: "data:text/plain;base64,QQ==" }]), "instruction"],
  ["混合图片、占位和正文", user([image, omitted, text("为什么？")]), "question"],
  ["环境", environment], ["记忆", memory], ["后台通知", notice],
  ["显式后台来源", { ...question, source: { kind: "tool-jobs" } }],
  ["压缩摘要", summary], ["分段压缩摘要", user([text("<compacted-summary>"), text("Why?"), text("</compacted-summary>")])],
  ["未闭合的分段摘要保留用户问题", user([text("<compacted-summary>"), text("Why?")]), "question"],
  ["图片回声", user([marker, image])], ["图片标记", user(marker.text)],
  ["图片占位", user([omitted])], ["图片预览", user("Image demo; request preview 20x30px.")],
  ["附件标签", user([text("[附件: demo.txt]"), text("[图片: demo.png]")])],
  ["空白", user("  ")], ["署名", { ...question, name: "worker" }],
  ["调用编号", { ...question, toolCallId: "c" }], ["带调用", { ...question, toolCalls: card.toolCalls }],
]) {
  test("TurnInput、侧聊、回填恢复、中断与首轮历史共用判据 · " + label, () => {
    const active = Boolean(intent);
    const [fact] = buildTurnInput([message]);
    assert.equal(isActiveUserFact(fact), active);
    if (active) assert.equal(fact.intent, intent);
    assert.equal(isUserPrompt(message), active);
    assert.equal(isQuestion(message), active);
    assert.equal(declaredHistory([message], messageDigestsOf([message]), true).firstTurn, active);
    // userTail 是回填边界，即使它为真仍须核对新增消息。
    const batch = { calls: ["c"], results: [result], start: 0, userTail: true };
    const messages = [...prefix, message];
    assert.deepEqual(recoveryQuestions(offer, batch, messages, false), active ? new Set([3]) : undefined);
    const resume = () => interruptedQuestions(prior, messages, messageDigestsOf(messages), reject);
    const fork = () => inspectSidechat([goal, card, forked, message]);
    if (active) {
      assert.deepEqual(resume(), new Set([3]));
      assert.equal(fork().question, 3);
    } else {
      assert.throws(resume, /no_question|unexpected_tail/u);
      assert.throws(fork, toolConflict);
    }
  });
}

test("历史投递只保留正文，新问题和附件沿用原对象，摘要加提问不能绕过压缩核对", () => {
  const tail = user([text("Fix foo.js"), image]);
  const input = [user([text("goal"), image, text("[附件: old.txt]"), omitted]), user([marker, image]),
    card, forked, notice, environment, tail, memory];
  const fork = inspectSidechat(input);
  const projected = sidechatMessages(input, fork);
  assert.deepEqual(projected, [user("goal"), tail]);
  assert.equal(projected[1], input[6]);
  const short = [summary, question];
  assert.equal(declaredHistory(short, messageDigestsOf(short), true).firstTurn, false);
});

test("独立图片可作用户输入，紧随工具的纯图片和卸载后的回声不能授权恢复或隔离", () => {
  const pure = user([image]);
  assert.equal(isUserPrompt(pure), true);
  for (const echo of [pure, user([marker, omitted])]) {
    const input = [...prefix, echo];
    assert.equal(buildTurnInput(input).at(-1).toolRelation.kind, "image_echo");
    assert.equal(latestToolReturn(input).userTail, false);
    assert.throws(() => inspectSidechat([goal, card, forked, echo]), toolConflict);
    assert.equal(inspectSidechat([goal, card, forked, echo, question]).question, 4);
    const next = [...input, question];
    assert.deepEqual(recoveryQuestions(offer, latestToolReturn(next.slice(1)), next, false), new Set([4]));
  }
});

test("中断恢复只为实际追问选择附件下标，更新或摘要即使和问题同批也不能入选", () => {
  const input = [...prefix, memory, notice, environment, summary, question, memory];
  assert.deepEqual(interruptedQuestions(prior, input, messageDigestsOf(input), reject), new Set([7]));
});

test("预处理后的纯图片可上传，剩余标签不能单独授权恢复", async () => {
  const prepared = await collectAttachments([user([image])], { defer: true });
  assert.equal(prepared.attachments.length, 1);
  const [label] = prepared.messages;
  assert.equal(isPassiveUser(label), false);
  assert.equal(isUserPrompt(label), false);
  const input = [...prefix, label];
  assert.throws(() => interruptedQuestions(prior, input, messageDigestsOf(input), reject), /no_question/u);
});

test("普通结果可回填，可疑结果只拒收，分支结果才可用来核对继承批次", () => {
  for (const [kind, tool] of [
    ["none", result], ["suspect", { ...result, content: "TOOL_OUTCOME_UNKNOWN" }],
    ["suspect", { ...forked, id: "forked-tool-result-other-1" }], ["fork", forked],
  ]) {
    const messages = [goal, card, tool, question];
    assert.equal(classifySyntheticToolResult(tool), kind);
    assert.equal(messageFactOf(tool).toolRelation.synthetic, kind);
    assert.equal(isSyntheticToolResult(tool), kind !== "none");
    assert.equal(Boolean(latestToolReturn(messages)), kind === "none");
    if (kind === "suspect") assert.throws(() => inspectSidechat(messages), toolConflict);
    else assert.equal(inspectSidechat(messages)?.question, kind === "fork" ? 3 : undefined);
  }
});

const root = "F:/project/demo";
const rootHash = hashDigests([root]);
const scope = "scope";
function branchFixture(sidechat) {
  const messages = sidechat ? [goal, card, forked, question] : [goal, card, question];
  const digests = messageDigestsOf(messages);
  const prefixHash = hashDigests(digests.slice(0, 1));
  const parent = {
    key: scope, jamId: "parent", useHeadless: true, accountKey: "account", orgId: "org", modelId: "model",
    targetKey: "target", lastUsed: 1, heldTool: true, sentCount: 1, prefixHash, replyHash: replyDigest(card),
    sentHistory: sentHistoryOf([goal], digests.slice(0, 1)), generation: 2, revision: 3, ownerHash: "owner",
    toolRecovery: { rootHash, sentCount: 1, prefixHash, count: 1, batchHash: hashDigests(["c"]) },
  };
  const registry = {
    entries: new Map([[scope, parent]]), max: 5, responses: new Map(), now: () => 2, ttlMs: 100,
    sidechatParent: (key, matches) => key === scope && matches(parent) ? parent : undefined,
    matchesDisk(...args) {
      assert.deepEqual(args, ["account", scope, undefined, null]);
      return true;
    },
    acquire: assert.fail,
  };
  const ctx = {
    account: "account", session: { orgId: "org" }, modelId: "model", request: { messages }, run: {},
    bridgeClientRoot: root, options: { conversations: registry }, toolBridgeHub: { settle: assert.fail },
    offersByEntry: new WeakMap(),
    reuse: {
      sidechat: inspectSidechat(messages), inputDigests: () => digests, useHeadless: true, targetKey: "target",
      hasPending: () => false, hasReservation: () => false,
    },
  };
  return { ctx, parent, registry, digests, select: () => selectIsolatedBranch(ctx, scope, false) };
}

test("普通分支与侧聊复用同批首问和追问事实，仍按原始前缀核对", () => {
  for (const sidechat of [false, true]) {
    const { ctx, parent, digests, select } = branchFixture(sidechat);
    Object.assign(parent.toolRecovery, {
      batchId: "batch", state: "offered", generation: 2, ownerRevision: 3, ownerHash: "owner",
    });
    const expected = select();
    const facts = buildTurnInput(ctx.request.messages);
    assert.deepEqual(selectIsolatedBranch(ctx, scope, false, facts.slice(1)), expected);
    // 历史投影仍须读取媒体和来源，重新判定普通用户则会触及 name。
    ctx.request.messages = ctx.request.messages.map(m => m.role === "user"
      ? { ...m, get name() { assert.fail("重复判定用户消息"); } } : m);
    assert.deepEqual(selectIsolatedBranch(ctx, scope, false, facts), expected);
    ctx.reuse.facts = facts;
    assert.deepEqual(select(), expected);
    if (sidechat) {
      assert.equal(verifiedPrefix(parent, ctx.reuse.sidechat, ctx.request.messages, digests, facts), 1);
      assert.equal(sidechatScope(ctx, scope), expected.key);
    }
  }
});

test("带追问回填按原始尾段取回声事实，等长替换后仍须核对实际消息", () => {
  const { ctx, parent } = branchFixture(false);
  Object.assign(parent.toolRecovery, {
    batchId: "batch", state: "offered", generation: 2, ownerRevision: 3, ownerHash: "owner",
  });
  ctx.run.conversationKey = scope;
  ctx.reuse.ownerHash = parent.ownerHash;
  const messages = ctx.request.messages = [goal, card, notice, result, question];
  ctx.reuse.deltaMessages = messages.slice(1);
  const batch = { userTail: true, calls: ["c"], results: [result] };
  const check = () => checkReturnWithQuestion(ctx, parent, batch, { proof: true });
  assert.doesNotThrow(check);
  ctx.run.turnInput = buildTurnInput(messages);
  messages[2] = { ...notice, get content() { assert.fail("重复判定回声中的通知"); } };
  ctx.reuse.deltaMessages = messages.slice(1);
  assert.doesNotThrow(check);
  ctx.reuse.deltaMessages = [card, user("插入的问题"), result, question];
  assert.throws(check, toolConflict);
});

test("旧版侧聊按 VERSION=1 公式取子键，逐项核对原桥且父条目只读", () => {
  const { ctx, parent, registry, digests, select } = branchFixture(true);
  const expected = hashDigests(["sidechat", scope, "account", "org", "model", "target", rootHash,
    hashDigests(["c"]), digests[3]]);
  const before = structuredClone(parent);
  assert.equal(verifiedPrefix(parent, ctx.reuse.sidechat, ctx.request.messages, digests), 1);
  assert.equal(sidechatScope(ctx, scope), expected);
  ctx.reuse.hasReservation = () => true;
  assert.throws(select, toolConflict);
  ctx.reuse.hasReservation = () => false;
  const pending = { jamId: "parent", settled: false };
  const bridge = { clientRoot: root, offeredCallIds: new Set(["c"]), pending: new Map([["c", pending]]) };
  ctx.toolBridgeHub.findByCallId = id => id === "c" ? pending : undefined;
  assert.throws(select, toolConflict);
  ctx.toolBridgeHub.contextOf = () => bridge;
  assert.equal(select().key, expected);
  assert.deepEqual(parent, before);
  for (const patch of [
    { closed: true }, { clientRoot: "other" }, { offeredCallIds: new Set(["other"]) },
    { pending: new Map([["c", { ...pending }]]) },
  ]) {
    ctx.toolBridgeHub.contextOf = () => ({ ...bridge, ...patch });
    assert.throws(select, toolConflict);
  }
  ctx.toolBridgeHub.contextOf = () => bridge;
  registry.matchesDisk = () => false;
  assert.throws(select, toolConflict);
  assert.deepEqual(parent, before);
});

test("普通分支保持原哈希公式且不能借用无 batchId 的侧聊路径，两轨均拒绝过期的交付版本", () => {
  for (const sidechat of [false, true]) {
    const { parent, select, digests } = branchFixture(sidechat);
    if (!sidechat) assert.throws(select, toolConflict);
    Object.assign(parent.toolRecovery, {
      batchId: "batch", state: "offered", generation: 2, ownerRevision: 3, ownerHash: "owner",
    });
    const branch = select();
    if (!sidechat) assert.equal(branch.key, hashDigests(["branch", scope, rootHash, hashDigests(digests)]));
    parent.revision++;
    assert.throws(select, toolConflict);
  }
});

test("每次核对都重新采集六种本机活动，任意组合都阻止宿主重启恢复", () => {
  const entry = { jamId: "jam", heldTool: true, toolRecovery: {} };
  const flags = ["hasPending", "hasReservation", "timeoutInterrupting", "hasOffer", "hasContext", "hasSession"];
  let current;
  const ctx = {
    reuse: { hasPending: () => current.hasPending, hasReservation: () => current.hasReservation },
    timeoutInterrupts: new Set(), offersByEntry: new WeakMap(),
    toolBridgeHub: { contextOf: () => current.hasContext && {}, sessionOf: () => current.hasSession && {} },
    options: { conversations: { isHostRestartedHeld: candidate => candidate === entry } },
  };
  for (let mask = 0; mask < 64; mask++) {
    current = Object.fromEntries(flags.map((flag, index) => [flag, Boolean(mask & (1 << index))]));
    if (current.timeoutInterrupting) ctx.timeoutInterrupts.add(entry.jamId);
    else ctx.timeoutInterrupts.clear();
    if (current.hasOffer) ctx.offersByEntry.set(entry, {});
    else ctx.offersByEntry.delete(entry);
    assert.deepEqual(activitySnapshot(ctx, entry), {
      heldTool: true, ...current, recoveryAttempt: false, interrupted: false, timedOut: false, restarted: !mask,
    });
  }
  current = {};
  ctx.timeoutInterrupts.clear();
  ctx.offersByEntry.delete(entry);
  assert.equal(activitySnapshot(ctx, entry).restarted, true);
  for (const [object, key] of [
    [entry, "recoveryAttempt"], [entry.toolRecovery, "interrupted"], [entry.toolRecovery, "timedOut"], [entry.toolRecovery, "invalid"],
  ]) {
    object[key] = true;
    const state = activitySnapshot(ctx, entry);
    assert.equal(state.restarted, false);
    if (key !== "invalid") assert.equal(state[key], true);
    delete object[key];
  }
  ctx.options.conversations.isHostRestartedHeld = () => false;
  assert.equal(activitySnapshot(ctx, entry).restarted, false);
});

test("R+Q 多条本地记录共享历史前缀时先细查，不因候选多直接拒绝", () => {
  const card2 = { role: "assistant", content: "", toolCalls: [
    { id: "a", name: "read", arguments: "{}" }, { id: "b", name: "read", arguments: "{}" }] };
  const ra = { role: "tool", toolCallId: "a", content: "ok-a" };
  const rb = { role: "tool", toolCallId: "b", content: "ok-b" };
  const messages = [goal, card2, ra, rb, question];
  const digests = messageDigestsOf(messages);
  const prefixHash = hashDigests(digests.slice(0, 1));
  const base = (key, jamId) => ({
    key, jamId, useHeadless: true, accountKey: "account", orgId: "org", modelId: "model",
    targetKey: "target", lastUsed: 1, sentCount: 1, prefixHash, ownerHash: "owner",
    sentHistory: sentHistoryOf([goal], digests.slice(0, 1), root), generation: 2, revision: 3,
    recoveryRootHash: rootHash, lastBatchRoot: rootHash,
  });
  const parent = { ...base(scope, "parent-jam"), heldTool: true, replyHash: replyDigest(card2),
    toolRecovery: { batchId: "batch", state: "offered", generation: 2, ownerRevision: 3, ownerHash: "owner",
      rootHash, sentCount: 1, prefixHash, count: 2, batchHash: hashDigests(["a", "b"]) } };
  // 同目录旧分支：历史前缀对得上，但没有工具批次证据，细查应筛掉而不是整单拒绝。
  const stale = { ...base("stale-key", "stale-jam"), forkOf: digest(scope), heldTool: false };
  // 已完成候选：历史正好到新问题为止，但同样没有批次证据，不能与继承候选并列成歧义。
  const completed = { ...base("done-key", "done-jam"), forkOf: digest(scope), heldTool: false,
    sentCount: 4, prefixHash: hashDigests(digests.slice(0, 4)),
    sentHistory: sentHistoryOf(messages.slice(0, 4), digests.slice(0, 4), root) };
  const select = entries => {
    const registry = { entries: new Map(entries.map(e => [e.key, e])), max: 50, responses: new Map(),
      now: () => 2, ttlMs: 100000, matchesDisk: () => true };
    const ctx = { account: "account", session: { orgId: "org" }, modelId: "model",
      request: { messages }, run: {}, bridgeClientRoot: root,
      options: { conversations: registry }, toolBridgeHub: { contextOf: () => undefined },
      offersByEntry: new WeakMap(),
      incoming: { results: [ra, rb], calls: ["a", "b"], userTail: true },
      reuse: { inputDigests: () => digests, useHeadless: true, targetKey: "target", ownerHash: "owner",
        hasPending: () => false, hasReservation: () => false } };
    return selectIsolatedBranch(ctx, scope, false);
  };
  assert.equal(select([parent, stale]).kind, "inherited");
  assert.equal(select([parent, completed]).kind, "inherited");
  // 两条都带同一批次证据才是真歧义，照旧拒绝。
  const twin = { ...parent, key: "twin-key", jamId: "twin-jam", forkOf: digest(scope) };
  assert.throws(() => select([parent, twin]), toolConflict);
});
