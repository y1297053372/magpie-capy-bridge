import test from "node:test";
import assert from "node:assert/strict";
import {
  canResumeOffer, hasCompleteToolHistory, insertedClockIndex, interruptedInput, interruptedQuestions,
  isHistoryImageEcho, latestToolReturn, matchesSettledBatch, recoverStaleHeldTool, recoveryInput, recoveryQuestions, rememberOffer,
  repeatedToolReturn, settledHistory, standaloneClock, stripHeldToolBatch, subscriptionFailureReason,
  verifyRecoveryRoot, verifyToolReturn,
} from "../src/capy/application/tool-recovery.mjs";
import { buildTurnInput, isUserPrompt, latestWorkDirFromFacts } from "../src/capy/application/turn-projection.mjs";
import {
  hashDigests, messageDigestsOf, replyDigest, sentHistoryOf,
} from "../src/capy/application/conversation.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

const user = content => ({ role: "user", content });
const answer = content => ({ role: "assistant", content });
const calls = (...ids) => ({ ...answer(""), toolCalls: ids.map(id => ({ id, name: "demo", arguments: "{}" })) });
const result = toolCallId => ({ role: "tool", toolCallId, content: "sample" });
const system = { role: "system", content: "context" };
const clock = step => user("<system-reminder>Time sampled while preparing turn 1, step " + step + "</system-reminder>");
const image = user([
  { type: "text", text: "Attached image(s) from tool result:" },
  { type: "image_url", url: "data:image/png;base64,AA==" },
]);
const clientRoot = "F:/project/demo";
function reject(reason, counts) {
  throw Object.assign(new Error(reason), { counts });
}

test("latestToolReturn 只取末批，跨过系统项、合成图片和时钟，保留原始结果对象与顺序", () => {
  const a = result("a"), b = result("b");
  const messages = [
    calls("old"), result("old"), user("goal"), system, calls("a"), clock(1), calls("b"),
    a, image, { role: "developer", content: "update" }, b, clock(2), user("next"),
  ];
  const batch = latestToolReturn(messages);
  assert.deepEqual(batch, { results: [a, b], calls: ["b", "a"], userTail: true, historyOnly: false, start: 3 });
  assert.equal(batch.results[1], b);
});

test("latestToolReturn 复用事实并保留拆分回声核对，剥离批次后按新数组分类", () => {
  const body = answer("正在查询");
  const call = calls("a");
  const entry = { replyHash: replyDigest({ ...call, content: body.content }) };
  let reads = 0;
  const follow = { role: "user", get content() { reads++; return "追问"; } };
  const pure = user(image.content.slice(1));
  const messages = [user("目标"), body, call, result("a"), pure, clock(1), follow];
  const facts = buildTurnInput(messages);
  const plain = latestToolReturn(messages);
  const verified = latestToolReturn(messages, entry);
  assert.equal(plain.start, 2);
  assert.equal(verified.echoStart, 1);
  reads = 0;
  assert.deepEqual(latestToolReturn(messages, facts), plain);
  assert.deepEqual(latestToolReturn(messages, entry, facts), verified);
  assert.equal(reads, 0);
  assert.equal(isHistoryImageEcho(pure, messages[3], facts[4]), true);
  const point = { batchHash: hashDigests(["a"]), count: 1 };
  const stripped = stripHeldToolBatch(messages, point, facts);
  assert.deepEqual(stripped, stripHeldToolBatch(messages, point));
  assert.deepEqual(stripped.messages, [messages[0], body, messages[5], follow]);
  const delta = messages.slice(2);
  assert.deepEqual(latestToolReturn(delta, facts), latestToolReturn(delta));
  assert.deepEqual(latestToolReturn(delta, facts.slice(2)), latestToolReturn(delta));
});

test("按持久批次摘要隔离旧工具调用，保留其他模型完成的工具轮次", () => {
  const old = [calls("a", "b"), result("a"), result("b")];
  const otherCall = { role: "assistant", content: "", toolCalls: [{ id: "later", name: "demo", arguments: "{}" }] };
  const otherResult = { role: "tool", toolCallId: "later", content: "kept" };
  const messages = [user("goal"), ...old, answer("other-model"), otherCall, otherResult, user("继续")];
  const point = { batchHash: hashDigests(["a", "b"]), count: 2 };
  const stripped = stripHeldToolBatch(messages, point);
  assert.ok(stripped);
  assert.equal(stripped.count, 2);
  assert.ok(!stripped.messages.some(m => m === old[0] || m === old[1] || m === old[2]));
  assert.ok(stripped.messages.includes(otherCall));
  assert.ok(stripped.messages.includes(otherResult));
  assert.ok(stripped.messages.includes(messages.at(-1)));
  assert.equal(stripHeldToolBatch([user("goal"), calls("a", "b"), result("a")], point), null);
  assert.equal(stripHeldToolBatch([user("goal"), calls("a"), result("a"), calls("a"), result("a")],
    { batchHash: hashDigests(["a"]), count: 1 }), null);
  assert.equal(stripHeldToolBatch(messages, { batchHash: "0".repeat(32), count: 2 }), null);
  assert.equal(hasCompleteToolHistory([user("goal"), calls("later"), result("later")]), true);
  assert.equal(hasCompleteToolHistory([user("goal"), calls("later")]), false);
  assert.equal(hasCompleteToolHistory([user("goal"), result("later")]), false);
  assert.equal(hasCompleteToolHistory([user("goal"), calls("later"), result("later"), result("later")]), false);
});

test("剥离与缺批判断都拒绝乱序、串轮、重复、非法编号、合成结果和孤立结果", () => {
  const point = { batchHash: hashDigests(["a"]), count: 1 };
  const malformed = [
    [result("a"), calls("a")], [calls("a"), user("next"), result("a")],
    [calls("a"), answer("done"), result("a")], [calls("a"), result("a"), result("a")],
    [calls("a"), result("a"), result("other")], [calls("a"), result("a"), calls("a"), result("a")],
    [calls("a", 1), result("a")], [calls(" "), result(" ")], [calls("a\nb"), result("a\nb")],
    [calls("a"), { ...result("a"), code: "TOOL_OUTCOME_UNKNOWN" }],
    [calls("a"), { ...result("a"), content: null }], [{ ...calls("a"), role: "user" }, result("a")],
    [{ ...user("bad"), toolCallId: "a" }], [{ ...answer("bad"), toolCalls: {} }],
    [{ ...answer(""), toolCalls: [{ id: "a", name: "", arguments: "{}" }] }, result("a")],
    [{ ...answer(""), toolCalls: [{ id: "a", name: "demo", arguments: {} }] }, result("a")],
  ];
  for (const messages of malformed) {
    assert.equal(hasCompleteToolHistory(messages), false);
    assert.equal(stripHeldToolBatch(messages, point, { allowAbsent: true }), null);
  }
});

test("并行回声跨系统、时钟和分离结果整组剥离，保留独立答复并过滤图片与调用正文", () => {
  const point = { batchHash: hashDigests(["a", "b"]), count: 2 };
  const body = answer("ordinary answer");
  const pure = user(image.content.slice(1));
  const marker = user("[From the result of read (tool call a):]");
  const m = [body, { ...calls("b"), content: "old body" }, system, clock(1), calls("a"),
    result("b"), pure, system, result("a"), image, marker, calls("x"), result("x")];
  assert.equal(hasCompleteToolHistory(m), true);
  const stripped = stripHeldToolBatch(m, point);
  assert.deepEqual(stripped.messages, [body, system, clock(1), system, calls("x"), result("x")]);
  assert.equal(stripped.count, 2);
  assert.equal(stripHeldToolBatch([calls("b"), result("b")], point, { allowAbsent: true }), null);
  assert.deepEqual(stripHeldToolBatch([body, marker], point, { allowAbsent: true }), { messages: [body], count: 0 });
  const single = { batchHash: hashDigests(["a"]), count: 1 };
  assert.equal(stripHeldToolBatch(m, single, { allowAbsent: true }), null);
  assert.deepEqual(stripHeldToolBatch([calls("x"), result("x"), marker], single, { allowAbsent: true }),
    { messages: [calls("x"), result("x")], count: 0 });
});

test("剥离旧工具批次保留图片标记后的真实追问，仍过滤纯标记和图片回声", () => {
  const point = { batchHash: hashDigests(["a"]), count: 1 };
  const previous = result("a");
  const question = { type: "input_text", text: "这一步为什么失败？" };
  const omitted = { type: "text", text: "[image omitted to fit request image limits; budget]" };
  for (const text of ["Attached media from tool result:", "[From the result of read (tool call a):]"]) {
    const marker = { type: "text", text };
    for (const parts of [[marker], [marker, image.content[1]], [marker, omitted]]) {
      const echo = user(parts);
      const mixed = user([...parts, question]);
      assert.equal(isHistoryImageEcho(echo, previous), true);
      assert.equal(isUserPrompt(mixed), true);
      assert.equal(isHistoryImageEcho(mixed, previous), false);
      const stripped = stripHeldToolBatch([calls("a"), previous, echo, mixed], point);
      assert.deepEqual(stripped.messages, [mixed]);
    }
  }
});

test("latestToolReturn 区分纯历史重放、正常追问和无调用回声的增量", () => {
  const history = [calls("a"), result("a"), answer("done"), clock(1)];
  assert.equal(latestToolReturn(history).historyOnly, true);
  assert.equal(latestToolReturn([...history, user("next")]), null);
  assert.equal(latestToolReturn([user("goal"), calls("a")]), null);
  assert.equal(latestToolReturn([]), null);
  assert.deepEqual(latestToolReturn([result("a"), image]), {
    results: [result("a")], calls: [], userTail: false, historyOnly: false, start: 0,
  });
});

function liveBridge() {
  const entry = { heldTool: true, jamId: "jam" };
  const pending = new Map(["a", "b", "later"].map(id => [id, { callId: id }]));
  const context = { offeredCallIds: new Set(["a", "b"]), pending };
  const hub = {
    contextOf: id => id === entry.jamId ? context : undefined,
    findByCallId: id => pending.get(id),
  };
  return { hub, entry, context };
}

test("verifyToolReturn 返回交付回声，不结算或丢弃待办，只有增量可省略回声", () => {
  const { hub, entry, context } = liveBridge();
  const batch = latestToolReturn([calls("a", "b"), result("b")]);
  assert.deepEqual(verifyToolReturn(hub, entry, batch, false), new Set(["a", "b"]));
  const delta = latestToolReturn([result("a")]);
  assert.deepEqual(verifyToolReturn(hub, entry, delta, true), new Set());
  assert.throws(() => verifyToolReturn(hub, entry, delta, false), /缺少与结果对应/);
  assert.deepEqual([...context.pending.keys()], ["a", "b", "later"]);
});

test("verifyToolReturn 拒绝跨轮、缺号、重号、未交付及未回声的调用", () => {
  const { hub, entry } = liveBridge();
  for (const [messages, reason] of [
    [[user("old"), calls("a"), result("a")], /其他轮次/],
    [[calls("a"), result("a"), answer("done")], /其他轮次/],
    [[calls("a", "a"), result("a")], /助手消息中的工具调用编号重复/],
    [[calls("a"), result("")], /缺少对应/],
    [[calls("a"), result("a"), result("a")], /工具结果中的调用编号重复/],
    [[calls("later"), result("later")], /本轮交付/],
    [[calls("a"), result("b")], /本轮工具调用不匹配/],
    [[result("later")], /本轮工具调用不匹配/],
  ]) assert.throws(() => verifyToolReturn(hub, entry, latestToolReturn(messages), true), reason);
});

test("verifyToolReturn 必须仍是原桥同一待办，已结算记录仅供拒绝后诊断", () => {
  const { hub, entry, context } = liveBridge();
  const batch = latestToolReturn([calls("a", "b"), result("a"), result("b")]);
  const queries = [];
  hub.invocations = { timedOutWaitMs: (jam, ids) => { queries.push([jam, ids]); return 3000; } };
  verifyToolReturn(hub, entry, batch, false);
  assert.deepEqual(queries, []);
  hub.findByCallId = id => id === "b" ? { callId: id } : context.pending.get(id);
  assert.throws(() => verifyToolReturn(hub, entry, batch, false), /3000 毫秒/);
  assert.deepEqual(queries, [["jam", new Set(["a", "b"])]]);
  delete hub.invocations;
  context.pending.delete("b");
  assert.throws(() => verifyToolReturn(hub, entry, batch, false), /待处理调用/);
  entry.heldTool = false;
  assert.throws(() => verifyToolReturn(hub, entry, batch, false), /无法匹配/);
});

test("verifyToolReturn 挂起标记仍在但原桥上下文已失效时只查询本批超时诊断", () => {
  const { hub, entry } = liveBridge();
  const batch = latestToolReturn([calls("a", "b"), result("b"), result("a")]);
  const queries = [];
  hub.contextOf = () => undefined;
  hub.findByCallId = assert.fail;
  hub.invocations = { timedOutWaitMs(jamId, ids) {
    queries.push([jamId, ids]);
    return 2500;
  } };
  assert.strictEqual(entry.heldTool, true);
  assert.throws(() => verifyToolReturn(hub, entry, batch, false), { kind: "invalid_request", message: /2500 毫秒/ });
  assert.deepEqual(queries, [[entry.jamId, new Set(["a", "b"])]]);
});

test("repeatedToolReturn 仅在下一批已交付且仍挂起时提示重复提交", () => {
  const { hub, entry, context } = liveBridge();
  const old = latestToolReturn([result("old")]);
  const diagnostic = batch => repeatedToolReturn(hub, entry, batch).message;
  assert.match(diagnostic(old), /等待下一批/);
  for (const batch of [{ ...old, userTail: true }, { ...old, historyOnly: true }, latestToolReturn([result("a")])])
    assert.doesNotMatch(diagnostic(batch), /等待下一批/);
  context.pending.delete("a");
  context.pending.delete("b");
  assert.doesNotMatch(diagnostic(old), /等待下一批/);
});

test("recoveryQuestions 只返回结果之后的新问题原下标，增量可省略整组调用", () => {
  const offer = { ids: new Set(["a", "b"]) };
  const messages = [user("goal"), calls("a", "b"), result("b"), image, result("a"), clock(1), user("one"), system, user("two")];
  const batch = latestToolReturn(messages.slice(1));
  assert.deepEqual(recoveryQuestions(offer, batch, messages, false), new Set([6, 8]));
  const full = latestToolReturn(messages);
  assert.equal(recoveryQuestions(offer, full, messages, false), undefined);
  assert.deepEqual(recoveryQuestions(offer, full, messages, false, true), new Set([6, 8]));
  const delta = latestToolReturn(messages.slice(2));
  assert.deepEqual(recoveryQuestions(offer, delta, messages, true), new Set([6, 8]));
  assert.equal(recoveryQuestions(offer, delta, messages, false), undefined);
});

test("recoveryQuestions 需要整批唯一编号、实际交付记录和新问题", () => {
  const offer = { ids: new Set(["a", "b"]) };
  const messages = [calls("a", "b"), result("a"), result("b"), user("next")];
  const batch = latestToolReturn(messages);
  for (const patch of [
    { calls: ["a"] }, { calls: ["a", "a"] }, { calls: ["a", "other"] },
    { results: [messages[1]] }, { results: [messages[1], messages[1]] },
    { results: [messages[1], result("other")] }, { userTail: false }, { historyOnly: true },
  ]) assert.equal(recoveryQuestions(offer, { ...batch, ...patch }, messages, true), undefined);
  assert.equal(recoveryQuestions(undefined, batch, messages, true), undefined);
  assert.equal(recoveryQuestions(offer, batch, [...messages.slice(0, -1), image], true), undefined);
});

test("超时恢复不能把完整环境提醒或后台消息当问题，也不把它们选为附件来源", () => {
  const offer = { ids: new Set(["a"]) };
  const update = user("<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>");
  const notice = { ...user("done"), source: { kind: "tool-jobs" } };
  const input = [calls("a"), result("a"), update, notice];
  assert.equal(recoveryQuestions(offer, latestToolReturn(input), input, false), undefined);
  const next = [...input, user("next"), update];
  assert.deepEqual(recoveryQuestions(offer, latestToolReturn(next), next, false), new Set([4]));
});

test("原地超时恢复必须复核同一实例、交付、目录、引用和整批终态", () => {
  const entry = { heldTool: true, jamId: "jam", generation: 1, sentCount: 2, prefixHash: "p", toolRecovery: {} };
  const offersByEntry = new WeakMap();
  const context = { clientRoot };
  const hub = {
    contextOf: () => context,
    invocations: { allTimedOut: (jam, ids) => jam === "jam" && ids.size === 2 && ids.has("a") && ids.has("b") },
  };
  rememberOffer(offersByEntry, hub, entry, calls("a", "b").toolCalls, "reply");
  const offer = offersByEntry.get(entry);
  assert.equal(context.recoveryOffer.entry, entry);
  assert.equal(context.recoveryOffer.checkpoint, entry.toolRecovery);
  assert.equal(context.recoveryOffer.ids, offer.ids);
  const options = { hub, offersByEntry, clientRoot, previousResponseId: "reply", hasPending: () => false };
  const resume = patch => canResumeOffer(entry, offer, { ...options, ...patch });
  assert.ok(!resume());
  hub.contextOf = () => undefined;
  assert.equal(resume(), true);
  assert.equal(resume({ previousResponseId: undefined }), true);
  assert.ok(!canResumeOffer(entry, { ...offer }, options));
  for (const patch of [
    { hub: { ...hub } }, { clientRoot: "other" }, { previousResponseId: "other" }, { hasPending: () => true },
  ]) assert.ok(!resume(patch));
  for (const [key, changed] of Object.entries({
    heldTool: false, jamId: "other", generation: 2, sentCount: 3, prefixHash: "other", recoveryAttempt: "used",
  })) {
    const saved = entry[key];
    entry[key] = changed;
    assert.ok(!resume(), key);
    entry[key] = saved;
  }
  hub.sessionOf = () => ({});
  assert.ok(!resume());
  delete hub.sessionOf;
  hub.invocations.allTimedOut = () => false;
  assert.ok(!resume());
  hub.invocations.allTimedOut = () => true;
  offersByEntry.delete(entry);
  assert.ok(!resume());
});

test("rememberOffer 在缺少上下文或核对点时仍登记交付，canResumeOffer 缺少依据时严格返回 false", () => {
  const entry = { heldTool: true, jamId: "jam", generation: 1, sentCount: 2, prefixHash: "p" };
  const offersByEntry = new WeakMap();
  const context = { clientRoot };
  const hub = { contextOf: () => context };
  const options = { offersByEntry, hub, clientRoot, hasPending: () => false };
  rememberOffer(offersByEntry, hub, entry, calls("a").toolCalls, "reply");
  const offer = offersByEntry.get(entry);
  assert.deepEqual(offer.ids, new Set(["a"]));
  assert.equal(offer.clientRoot, clientRoot);
  assert.equal(context.recoveryOffer, undefined);

  hub.contextOf = () => undefined;
  assert.strictEqual(canResumeOffer(entry, offer, options), false);
  hub.invocations = { allTimedOut: () => true };
  assert.strictEqual(canResumeOffer(entry, offer, options), true);
  assert.strictEqual(canResumeOffer(entry, undefined, options), false);
  delete entry.heldTool;
  assert.strictEqual(canResumeOffer(entry, offer, options), false);

  const other = { jamId: "other", toolRecovery: {} };
  rememberOffer(offersByEntry, hub, other, calls("b").toolCalls, "next");
  assert.deepEqual(offersByEntry.get(other).ids, new Set(["b"]));
  assert.equal(offersByEntry.get(other).clientRoot, undefined);
  assert.equal(offersByEntry.get(entry), offer);
});

test("standaloneClock 只接受完整单段用户时间提醒，限制 512 字符", () => {
  const { content } = clock(3);
  assert.ok(standaloneClock(user(content.padEnd(512))));
  assert.ok(standaloneClock(user([{ type: "input_text", text: content.replace("3<", "3: 2026-01-01T00:00:00Z<") }])));
  for (const message of [
    answer(content), user(content.padEnd(513)), user(content + " next"), user(content.slice(0, -1)),
    { ...clock(3), name: "demo" }, { ...clock(3), toolCallId: "a" }, { ...calls("a"), role: "user", content },
    user([{ type: "text", text: content }, { type: "text", text: "" }]), user([{ type: "output_text", text: content }]),
  ]) assert.equal(standaloneClock(message), false);
});

test("insertedClockIndex 只移除准确还原前缀的一条提醒，最多逆查 16 个候选", () => {
  const goal = user("goal");
  function locate(extra, count) {
    const prior = [goal, ...Array.from({ length: count }, (_, i) => clock(i + 1))];
    const messages = [system, extra, ...prior, calls("a")];
    return insertedClockIndex(messages, messageDigestsOf(messages), messages.length - 1,
      sentHistoryOf(prior, messageDigestsOf(prior)));
  }
  assert.equal(locate(clock(0), 15), 1);
  assert.equal(locate(clock(0), 16), -1);
  assert.equal(locate(user("text"), 0), -1);
  assert.equal(locate(user(clock(0).content + " text"), 1), -1);
});

function checkpoint(prefix, ids) {
  return {
    sentCount: prefix.length, prefixHash: hashDigests(messageDigestsOf(prefix)),
    count: ids.length, batchHash: hashDigests([...ids].sort()), rootHash: hashDigests([clientRoot]),
    timedOut: false,
  };
}

test("matchesSettledBatch 仅允许本轮整批结算形成中断核对点", () => {
  const point = checkpoint([user("goal")], ["a", "b"]);
  const entry = { sentCount: point.sentCount, prefixHash: point.prefixHash, toolRecovery: point };
  const ids = new Set(["b", "a"]);
  const matches = (settled = ids, echoed = ids, root = clientRoot) =>
    matchesSettledBatch(entry, settled, echoed, () => root);
  assert.ok(matches());
  assert.ok(!matches(new Set(["a"])));
  assert.ok(!matches(new Set(["a", "c"])));
  assert.ok(!matches(ids, new Set(["b"])));
  assert.ok(!matches(ids, ids, "other"));
  for (const patch of [{ invalid: true }, { timedOut: true }, { sentCount: 0 }, { prefixHash: "other" }]) {
    entry.toolRecovery = { ...point, ...patch };
    assert.ok(!matches());
  }
});

test("settledHistory 跳过系统项与时钟，错误标志参与核对，截断偏移仍指向原输入", () => {
  const failed = { ...result("a"), isError: true };
  const messages = [system, calls("a"), clock(1), failed, clock(2), system, user("next")];
  const digests = messageDigestsOf(messages);
  assert.deepEqual(settledHistory(messages, digests, 2), {
    count: 2, offset: 6, hash: hashDigests([digests[1], "error-" + digests[3]]),
  });
  assert.equal(settledHistory(messages, digests).count, 3);
});

test("interruptedQuestions 容许一个空答复和快照，必须保留整段结算历史及真实追问", () => {
  const prefix = [user("goal"), calls("a"), result("a")];
  const prior = settledHistory(prefix, messageDigestsOf(prefix));
  const select = messages => interruptedQuestions(prior, messages, messageDigestsOf(messages), reject);
  for (const empty of ["", null, []]) {
    assert.deepEqual(select([system, ...prefix, answer(empty), clock(1), user(""), user("next")]), new Set([6, 7]));
  }
  assert.deepEqual(select([...prefix, user("next")]), new Set([3]));
  assert.throws(() => select([...prefix, clock(1), user("")]), /no_question/);
  assert.throws(() => select([...prefix.slice(0, 2), { ...result("a"), isError: true }, user("next")]), /history_mismatch/);
  assert.throws(() => select(prefix.slice(0, 2)), /history_mismatch/);
  for (const tail of [answer("text"), calls("b"), result("b"), image, { ...user("next"), toolCallId: "a" }])
    assert.throws(() => select([...prefix, tail, user("next")]), /unexpected_tail/);
  assert.throws(() => select([...prefix, answer(""), answer(""), user("next")]), /unexpected_tail/);
  const limit = [...prefix, ...Array(16).fill(user("next"))];
  assert.equal(select(limit).size, 16);
  assert.throws(() => select([...limit, user("extra")]), /unexpected_tail/);
});

test("interruptedInput 先校验核对点、占位、请求范围和目录，再读取历史", () => {
  const prefix = [user("goal"), calls("a"), result("a")];
  const messages = [...prefix, user("next")];
  const interrupted = settledHistory(prefix, messageDigestsOf(prefix));
  const point = { ...checkpoint(prefix.slice(0, 1), ["a"]), interrupted };
  const entry = { sentCount: 1, prefixHash: point.prefixHash, toolRecovery: point };
  const options = { messages, clientRoot, isCompatible: () => true, inputDigests: () => assert.fail("提前读取历史") };
  const select = patch => interruptedInput(entry, { ...options, ...patch }, reject);
  assert.deepEqual(select({ inputDigests: () => messageDigestsOf(messages) }), { point, indexes: new Set([3]) });
  assert.throws(() => select({ clientRoot: "other" }), /root_mismatch/);
  assert.throws(() => select({ isCompatible: () => false }), /incompatible_request/);
  interrupted.attempted = true;
  assert.throws(() => select(), /already_attempted/);
  entry.sentCount++;
  assert.throws(() => select(), /missing_checkpoint/);
});

test("interruptedInput 缺少 toolRecovery 时直接拒绝，不读取输入摘要", () => {
  const options = { isCompatible: () => true, inputDigests: () => assert.fail("提前读取历史") };
  assert.throws(() => interruptedInput({}, options, reject), { message: "missing_checkpoint" });
});

function conflict() {
  const prefix = [user("goal"), calls("old"), result("old"), image, answer("reply"), user("last")];
  const echo = calls("b", "a");
  const messages = [...prefix, echo, result("a"), image, result("b"), system, clock(1), user("next")];
  const point = { ...checkpoint(prefix, ["b", "a"]), timedOut: true };
  const entry = {
    sentCount: prefix.length, prefixHash: point.prefixHash, replyHash: replyDigest(echo),
    sentHistory: sentHistoryOf(prefix, messageDigestsOf(prefix)), toolRecovery: point,
  };
  const recover = (input = messages, verifyRoot) => recoveryInput(entry, latestToolReturn(input), input,
    messageDigestsOf(input), clientRoot, verifyRoot, reject);
  return { prefix, echo, messages, point, entry, recover };
}

test("recoveryInput 保留早先历史和原附件下标，只隔离故障批次，插入时钟需还原原前缀", () => {
  const { prefix, messages, recover } = conflict();
  assert.deepEqual(recover(), {
    history: [...prefix, system, user("next")], selected: new Set([0, 5, 12]),
  });
  const inserted = [clock(0), ...messages];
  assert.deepEqual(recover(inserted), {
    history: [...prefix, system, user("next")], selected: new Set([1, 6, 13]),
  });
  inserted[1] = user("changed");
  assert.throws(() => recover(inserted), { message: "history_count", counts: { priorCount: 6, prefixCount: 7 } });
});

test("旧快照目录校验只收到与已核实首末用户消息对齐的事实", () => {
  const prefix = [user('Current working directory: "F:/project/demo".'), answer("旧答复"),
    user('Current working directory: "F:/project/other".'), answer("答复"), user("最后一问")];
  const call = calls("a");
  const messages = [...prefix, call, result("a"), image, user("新问题")];
  const facts = buildTurnInput(messages);
  const entry = { sentHistory: sentHistoryOf(prefix, messageDigestsOf(prefix)), replyHash: replyDigest(call) };
  const batch = latestToolReturn(messages, facts);
  const digests = messageDigestsOf(messages);
  const expected = recoveryInput(entry, batch, messages, digests, clientRoot, () => clientRoot, reject);
  const recovered = recoveryInput(entry, batch, messages, digests, clientRoot, (users, verified) => {
    assert.deepEqual(users, [prefix[0], prefix[4]]);
    assert.equal(verified[0], facts[0]);
    assert.equal(verified[1], facts[4]);
    assert.equal(verified.length, 2);
    return latestWorkDirFromFacts(verified);
  }, reject, facts);
  assert.deepEqual(recovered, expected);
});

test("recoveryInput 要求完整故障批次、历史目标及新增问题", () => {
  const { entry, messages, recover } = conflict();
  assert.throws(() => recover(messages.slice(0, -1)), /no_question/);
  assert.throws(() => recover(messages.slice(7)), /missing_calls/);
  assert.throws(() => recover(messages.filter((_, i) => i !== 7)), /incomplete_batch/);
  assert.throws(() => recover(messages.slice(6)), /missing_goal/);
  delete entry.sentHistory;
  assert.throws(() => recover(), /missing_history/);
});

test("recoveryInput 新核对点的超时、前缀、目录和批次证据不可降级为旧快照", () => {
  const { entry, point, recover } = conflict();
  for (const [patch, reason] of [
    [{ invalid: true }, "invalid_checkpoint"], [{ sentCount: 0 }, "invalid_checkpoint"],
    [{ prefixHash: "other" }, "invalid_checkpoint"], [{ timedOut: false }, "timeout_unconfirmed"],
    [{ rootHash: "other" }, "root_mismatch"], [{ count: 1 }, "batch_mismatch"], [{ batchHash: "other" }, "batch_mismatch"],
  ]) {
    entry.toolRecovery = { ...point, ...patch };
    assert.throws(() => recover(), { message: reason });
  }
});

test("recoveryInput 旧快照核对助手回声、首末用户回合，目录仅凭已核实的用户消息确认", () => {
  const { entry, messages, prefix, recover } = conflict();
  delete entry.toolRecovery;
  let verified;
  const input = recover(messages, users => { verified = users; return clientRoot; });
  assert.deepEqual(verified, [prefix[0], prefix[5]]);
  assert.deepEqual(input.selected, new Set([0, 5, 12]));
  assert.throws(() => recover(), /legacy_root/);
  entry.target = { workspace: { root: clientRoot } };
  assert.deepEqual(recover(), input);
  assert.throws(() => recover(messages.with(6, calls("a", "b"))), /legacy_reply/);
  assert.throws(() => recover(messages.with(0, user("changed"))), /legacy_first/);
  assert.throws(() => recover(messages.with(5, user("changed"))), /legacy_tail/);
});

test("recoveryInput 旧快照移除独立时间提醒后，用完整前缀中的所有用户消息核实目录", () => {
  const first = user("first"), middle = user("middle"), last = user("last");
  const prefix = [first, answer("one"), middle, answer("two"), last];
  const echo = calls("a");
  const entry = { replyHash: replyDigest(echo), sentHistory: sentHistoryOf(prefix, messageDigestsOf(prefix)) };
  const messages = [...prefix, system, clock(2), echo, result("a"), user("next")];
  let verified;
  const input = recoveryInput(entry, latestToolReturn(messages), messages, messageDigestsOf(messages), clientRoot,
    users => { verified = users; return clientRoot; }, reject);
  assert.deepEqual(verified, [first, middle, last]);
  assert.deepEqual(input.history, [...prefix, system, user("next")]);
  assert.deepEqual(input.selected, new Set([0, 2, 4, 9]));
});

test("verifyRecoveryRoot 恢复后拒绝换目录和增量重播，普通输入无需读取历史", () => {
  const messages = [user("goal"), system];
  const digests = messageDigestsOf(messages);
  const entry = { recoveryRootHash: hashDigests([clientRoot]), sentHistory: sentHistoryOf(messages, digests) };
  const lazy = () => assert.fail("不应读取历史");
  verifyRecoveryRoot({}, clientRoot, true, lazy, 2);
  verifyRecoveryRoot(entry, clientRoot, false, lazy, 2);
  assert.throws(() => verifyRecoveryRoot(entry, "other", true, lazy, 2), /工作目录/);
  assert.throws(() => verifyRecoveryRoot(entry, clientRoot, true, () => digests, 2), /相同的恢复输入/);
  verifyRecoveryRoot(entry, clientRoot, true, () => messageDigestsOf([...messages, user("next")]), 3);
});

test("subscriptionFailureReason 只返回本地枚举，优先区分上游错误、断连及等待阶段", () => {
  const reason = patch => subscriptionFailureReason({ queue: {}, realtime: {}, ...patch });
  assert.equal(reason({ subscriptionError: new CapyError("invalid_request", "sample") }), "upstream_error");
  for (const [code, expected] of [
    ["realtime_auth_failed", "auth_failed"], ["realtime_connect_timeout", "connect_timeout"],
    ["realtime_closed", "connection_closed"], ["unknown", "connection_error"],
  ]) assert.equal(reason({ subscriptionError: { code }, closed: true }), expected);
  assert.equal(reason({ closed: true }), "session_closed");
  assert.equal(reason({ subscribed: true }), "session_closed");
  assert.equal(reason({ queue: { closed: true } }), "stream_ended");
  assert.equal(reason({ realtime: { connectTimeoutMs: 10 } }), "connect_timeout");
  assert.equal(reason({ realtime: { connectTimeoutMs: 10 }, opened: true }), "ack_timeout");
  assert.equal(reason({}), "ack_timeout");
});

test("recoverStaleHeldTool 持锁者的 busy 不阻止自愈，先解除当前映射再清理原桥", () => {
  const entry = { jamId: "jam", heldTool: true, busy: true };
  const events = [];
  const options = {
    conversations: { dropIfCurrent(key, current) {
      assert.equal(key, "key");
      assert.equal(current, entry);
      events.push("drop");
      return true;
    } },
    toolBridge: {
      hasPending: () => false,
      failAll: id => events.push("fail " + id),
      closeSession: id => events.push("close " + id),
      unregister: id => events.push("unregister " + id),
    },
    nativeToolGuard: { unblock: id => events.push("unblock " + id) },
  };
  assert.equal(recoverStaleHeldTool(options, "key", entry), true);
  assert.deepEqual(events, ["drop", "fail jam", "close jam", "unregister jam", "unblock jam"]);
  assert.equal(recoverStaleHeldTool({}, "", entry), true);
  assert.equal(entry.dropped, true);
});

test("recoverStaleHeldTool 非挂起、仍有待办或映射已被替换时不清理桥", () => {
  const entry = { jamId: "jam", heldTool: true };
  const options = {
    conversations: { dropIfCurrent: assert.fail },
    toolBridge: { hasPending: id => id === "jam", failAll: assert.fail, closeSession: assert.fail, unregister: assert.fail },
    nativeToolGuard: { unblock: assert.fail },
  };
  assert.equal(recoverStaleHeldTool(options, "key", undefined), false);
  assert.equal(recoverStaleHeldTool(options, "key", { heldTool: false }), false);
  assert.equal(recoverStaleHeldTool(options, "key", entry), false);
  options.toolBridge.hasPending = () => false;
  options.conversations.dropIfCurrent = () => false;
  assert.equal(recoverStaleHeldTool(options, "key", entry), false);
  assert.equal(entry.dropped, undefined);
});

test("recoverStaleHeldTool 发现隧道预留时不拆桥，支持调用方核对和桥内回退", () => {
  const entry = { jamId: "jam", heldTool: true };
  const dropped = [];
  const options = {
    conversations: { dropIfCurrent: () => { dropped.push(true); return true; } },
    toolBridge: {
      hasPending: () => false,
      invocations: { hasPendingForJam: jamId => jamId === "jam" },
      failAll() {}, closeSession() {}, unregister() {},
    },
  };
  assert.equal(recoverStaleHeldTool(options, "key", entry), false);
  assert.equal(recoverStaleHeldTool(options, "key", entry, () => true), false);
  assert.deepEqual(dropped, []);
  assert.equal(recoverStaleHeldTool(options, "key", entry, () => false), true);
  assert.deepEqual(dropped, [true]);
});

test("recoveryInput 宿主换代模式接受未超时核对点与记忆换位，但拒绝纯上下文提醒尾", () => {
  const { prefix, messages, point, entry } = conflict();
  entry.toolRecovery = { ...point, timedOut: false };
  assert.throws(() => recoveryInput(entry, latestToolReturn(messages), messages, messageDigestsOf(messages),
    clientRoot, undefined, reject), { message: "timeout_unconfirmed" });
  const recovered = recoveryInput(entry, latestToolReturn(messages), messages, messageDigestsOf(messages),
    clientRoot, undefined, reject, { allowHostRestart: true });
  assert.deepEqual(recovered, { history: [...prefix, system, user("next")], selected: new Set([0, 5, 12]) });

  const reminderOnly = [...messages.slice(0, -1), user("<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>")];
  assert.throws(() => recoveryInput(entry, latestToolReturn(reminderOnly), reminderOnly, messageDigestsOf(reminderOnly),
    clientRoot, undefined, reject, { allowHostRestart: true }), { message: "no_question" });

  // 记忆快照从前缀移到尾部，且携带具体新问题时可核对 withoutMemory 放行。
  const memory = text => user("MNEMON RUNTIME MEMORY SNAPSHOT\n"
    + "Entry annotations default to importance=normal. Current instructions win. For old_text/oldText, use entry content only.\n\n"
    + "USER.md (user profile)\n" + text);
  const memPrefix = [user("goal"), memory("old")];
  const memDigests = messageDigestsOf(memPrefix);
  const memPoint = checkpoint(memPrefix, ["a"]);
  const memEntry = {
    sentCount: memPrefix.length, prefixHash: memPoint.prefixHash,
    sentHistory: sentHistoryOf(memPrefix, memDigests, clientRoot), toolRecovery: memPoint,
  };
  const shifted = [user("goal"), calls("a"), result("a"), memory("new"), user("continue")];
  const shiftedOut = recoveryInput(memEntry, latestToolReturn(shifted), shifted, messageDigestsOf(shifted),
    clientRoot, undefined, reject, { allowHostRestart: true });
  assert.deepEqual(shiftedOut, { history: [user("goal"), user("continue")], selected: new Set([0, 4]) });

  const shiftedNoQuestion = [user("goal"), calls("a"), result("a"), memory("new")];
  assert.throws(() => recoveryInput(memEntry, latestToolReturn(shiftedNoQuestion), shiftedNoQuestion,
    messageDigestsOf(shiftedNoQuestion), clientRoot, undefined, reject, { allowHostRestart: true }), { message: "no_question" });
});
