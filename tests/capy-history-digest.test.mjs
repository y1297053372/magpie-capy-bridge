import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import * as conversation from "../src/capy/application/conversation.mjs";
import * as historyDigest from "../src/capy/application/history-digest.mjs";
import { buildTurnInput } from "../src/capy/application/turn-projection.mjs";

const sha256Head = value => createHash("sha256").update(value).digest("hex").slice(0, 32);
const message = (role, content, extra = {}) => ({ role, content, ...extra });
const memoryText = [
  "MNEMON RUNTIME MEMORY SNAPSHOT",
  "Entry annotations default to importance=highCurrent instructions win. For old_text/oldText, use entry content only.",
  "",
  "USER.md (user profile)",
  "name: Test",
].join("\n");

const {
  advanceRewindPoints,
  ambiguousHistoryChange,
  clean,
  digest,
  findPrefixMismatch,
  hashDigests,
  hashMessages,
  historyProjectionOf,
  isRuntimeMemory,
  isSystemRole,
  memoryPrefix,
  messageDigestsOf,
  normalizedPoints,
  normalizedSentHistory,
  normalizedToolRecovery,
  openingPromptOf,
  replyDigest,
  rewindPointOf,
  sentHistoryOf,
  shiftedHistoryOffset,
  validDigest,
  withToolChoice,
} = historyDigest;

test("history-digest preserves the conversation re-export identities", () => {
  for (const name of [
    "advanceRewindPoints",
    "ambiguousHistoryChange",
    "findPrefixMismatch",
    "hashDigests",
    "hashMessages",
    "isRuntimeMemory",
    "memoryPrefix",
    "messageDigestsOf",
    "replyDigest",
    "rewindPointOf",
    "sentHistoryOf",
    "shiftedHistoryOffset",
  ]) {
    assert.strictEqual(conversation[name], historyDigest[name], name);
  }
});

test("clean, digest and validDigest retain strict normalization rules", () => {
  assert.equal(clean("  thread  "), "thread");
  assert.equal(clean(42), "");
  assert.equal(digest("abc"), sha256Head("abc"));
  assert.equal(validDigest(sha256Head("abc")), true);
  assert.equal(validDigest(sha256Head("ABC").toUpperCase()), false);
  assert.equal(validDigest("0123456789abcdef"), false);
  assert.equal(isSystemRole("system"), true);
  assert.equal(isSystemRole("developer"), true);
  assert.equal(isSystemRole("user"), false);
});

test("message digests ignore system roles and all DSH image placeholders", () => {
  const system = message("system", "changes every turn");
  const developer = message("developer", "also omitted");
  assert.equal(messageDigestsOf([system, developer]).join(","), "system,system");

  const kept = [{ type: "text", text: "visible" }];
  const withPlaceholders = [
    { type: "text", text: "Attached image(s) from tool result:" },
    { type: "input_text", text: "[image omitted to fit request image limits; 512x512]" },
    { type: "output_text", text: "Image old; request preview 320x240px." },
    { type: "text", text: "visible" },
    { type: "image_url", image_url: { url: "data:image/png;base64,ignored" } },
  ];
  assert.equal(
    messageDigestsOf([message("user", kept)])[0],
    messageDigestsOf([message("user", withPlaceholders)])[0],
  );
  assert.equal(hashMessages([message("user", "hello")]), hashDigests(messageDigestsOf([message("user", "hello")])));
});

test("history projection separates structural context and media while keeping unknown user frames core", () => {
  const messages = [
    message("system", "changes every turn"),
    message("user", "real question"),
    message("assistant", "answer", { toolCalls: [{ id: "call-1", name: "read", arguments: '{"path":"demo"}' }] }),
    message("tool", "failed", { toolCallId: "call-1", isError: true }),
    message("user", "runtime v1", { source: { kind: "runtime-context", version: 1, replaces: true } }),
    message("user", "<system-reminder>\nunknown client note\n</system-reminder>"),
    message("user", [{ type: "text", text: "image question" }, { type: "image_url", url: "data:image/png;base64,one", name: "screen" }]),
  ];
  const projection = historyProjectionOf(messages);
  assert.equal(projection.version, 1);
  assert.deepEqual(projection.context.map(item => item.index), [0, 4]);
  assert.deepEqual(projection.core.map(item => item.index), [1, 2, 3, 5, 6]);
  assert.equal(projection.media.length, 1);
  assert.equal(projection.media[0].index, 6);
  assert.equal(projection.media[0].name, "screen");

  const changedRuntime = messages.map((item, index) => index === 4
    ? { ...item, content: "runtime v2", source: { kind: "runtime-context", version: 2, replaces: true } } : item);
  const changed = historyProjectionOf(changedRuntime);
  assert.deepEqual(changed.core.map(item => item.digest), projection.core.map(item => item.digest));
  assert.notEqual(changed.context[1].digest, projection.context[1].digest);

  const changedImage = messages.map((item, index) => index === 6
    ? { ...item, content: [{ type: "text", text: "image question" }, { type: "image_url", url: "data:image/png;base64,two", name: "screen" }] } : item);
  const changedMedia = historyProjectionOf(changedImage);
  assert.deepEqual(changedMedia.core.map(item => item.digest), projection.core.map(item => item.digest));
  assert.deepEqual(changedMedia.media.map(item => ({ index: item.index, name: item.name, sourceKind: item.sourceKind })),
    projection.media.map(item => ({ index: item.index, name: item.name, sourceKind: item.sourceKind })));
});

test("tool metadata participates in a stable ordered digest", () => {
  const base = {
    role: "assistant",
    content: "answer",
    toolCallId: "call-1",
    name: "lookup",
    toolCalls: [{ id: "call-1", name: "lookup", arguments: { q: "x" } }],
  };
  const reordered = {
    toolCalls: [{ arguments: { q: "x" }, name: "lookup", id: "call-1" }],
    name: "lookup",
    toolCallId: "call-1",
    content: "answer",
    role: "assistant",
  };
  assert.equal(messageDigestsOf([base])[0], messageDigestsOf([reordered])[0]);
  assert.notEqual(messageDigestsOf([base])[0], messageDigestsOf([{ ...base, toolCallId: "call-2" }])[0]);
  assert.notEqual(messageDigestsOf([base])[0], messageDigestsOf([{ ...base, name: "other" }])[0]);
  assert.notEqual(
    messageDigestsOf([base])[0],
    messageDigestsOf([{ ...base, toolCalls: [{ ...base.toolCalls[0], arguments: { q: "y" } }] }])[0],
  );
});

test("replyDigest handles plain, segmented and empty assistant content", () => {
  const plain = message("assistant", "first\nsecond");
  const segmented = message("assistant", [
    { type: "text", text: "first" },
    { type: "output_text", text: "second" },
  ]);
  assert.equal(replyDigest(plain), replyDigest(segmented));
  assert.equal(replyDigest(message("user", "first")), "");
  assert.equal(replyDigest(message("assistant", "")), "");
  assert.equal(replyDigest(message("assistant", [])), "");
  assert.notEqual(replyDigest(message("assistant", "", {
    toolCalls: [{ id: "c1", name: "lookup", arguments: "{}" }],
  })), "");
});

test("findPrefixMismatch reports first content, role and length differences", () => {
  const messages = [message("user", "a"), message("assistant", "b")];
  const digests = messageDigestsOf(messages);
  assert.equal(findPrefixMismatch(messages, digests, 2, digests), null);
  assert.deepEqual(findPrefixMismatch(messages, ["wrong", digests[1]], 2, digests), { index: 0, role: "user" });
  assert.deepEqual(findPrefixMismatch(messages, [digests[0], "wrong"], 2, digests), { index: 1, role: "assistant" });
  assert.deepEqual(findPrefixMismatch(messages, [digests[0]], 2, digests), { index: 1, role: "length" });
  assert.deepEqual(findPrefixMismatch(messages, digests, 1, digests), { index: 1, role: "length" });
  assert.equal(findPrefixMismatch(messages, undefined, 2, digests), null);
});

test("isRuntimeMemory requires the exact standalone user shape", () => {
  assert.equal(isRuntimeMemory(message("user", memoryText)), true);
  assert.equal(isRuntimeMemory(message("user", [{ type: "input_text", text: memoryText }])), true);
  assert.equal(isRuntimeMemory(message("user", [{ type: "text", text: memoryText }, { type: "text", text: "extra" }])), false);
  assert.equal(isRuntimeMemory(message("assistant", memoryText)), false);
  assert.equal(isRuntimeMemory(message("user", memoryText, { name: "memory" })), false);
  assert.equal(isRuntimeMemory(message("user", memoryText, { toolCallId: "c1" })), false);
  assert.equal(isRuntimeMemory(message("user", memoryText, { toolCalls: [{ id: "c1" }] })), false);
  assert.equal(isRuntimeMemory(message("user", memoryText.replace("USER.md", "user.md"))), false);
  assert.equal(isRuntimeMemory(message("user", "MNEMON RUNTIME MEMORY SNAPSHOT\nEntry annotations default to importance=x")), false);
});

test("memoryPrefix skips system and memory while tagging failed tools", () => {
  const messages = [
    message("system", "ignored"),
    message("user", "one"),
    message("tool", "failed", { isError: true }),
    message("assistant", "two"),
    message("user", "memory", { name: "ordinary-user" }),
  ];
  const digests = messageDigestsOf(messages);
  const expected = sha256Head([digests[1], "error-" + digests[2], digests[3]].join("\n"));
  assert.equal(memoryPrefix(messages, digests, messages.length, 4), expected);
  assert.equal(memoryPrefix(messages, digests, 2, 1), sha256Head(""));
});

test("复用事实后各前缀的 v1 序列化结果与 396fe65 基线一致", () => {
  const messages = [
    message("system", "initial"),
    message("user", "runtime", { source: { kind: "runtime-context", version: 2 } }),
    message("user", "inspect"),
    message("user", memoryText),
    message("user", "follow up"),
    message("assistant", "", { toolCalls: [{ id: "r", name: "read", arguments: "{}" }] }),
    message("tool", "read result", { toolCallId: "r" }),
    message("user", [{ type: "image_url", url: "data:image/png;base64,QQ==" }]),
    message("user", [{ type: "text", text: "[From the result of read (tool call r):]" },
      { type: "input_image", url: "data:image/png;base64,QQ==" }]),
    message("developer", "updated"),
    message("user", [{ type: "text", text: "[图片: remote.png]", attachmentDigest: "remote" }]),
  ];
  const snapshots = messages.map((_, i) => {
    const prefix = messages.slice(0, i + 1);
    const digests = withToolChoice(messageDigestsOf(prefix), "required");
    const facts = buildTurnInput(prefix);
    const history = sentHistoryOf(prefix, digests, "F:/project/demo", undefined, facts);
    assert.deepEqual(history, sentHistoryOf(prefix, digests, "F:/project/demo"));
    assert.deepEqual(openingPromptOf(prefix, digests, facts), openingPromptOf(prefix, digests));
    assert.deepEqual(historyProjectionOf(prefix, digests, facts), historyProjectionOf(prefix, digests));
    return history;
  });
  assert.equal(sha256Head(JSON.stringify(snapshots)), "775b13a645b4d754864d2ecf1885f8f6");
});

test("sentHistoryOf records memory, root and turn-tail metadata", () => {
  const messages = [
    message("system", "system one"),
    message("user", "first"),
    message("assistant", "answer"),
    message("developer", "system two"),
    message("user", "second"),
    message("user", memoryText),
    message("assistant", "tail"),
  ];
  const digests = messageDigestsOf(messages);
  const nonSystem = digests.filter(d => d !== "system");
  const result = sentHistoryOf(messages, digests, "client-root", -1);
  assert.deepEqual(result, {
    count: nonSystem.length,
    hash: sha256Head(nonSystem.join("\n")),
    first: nonSystem[0],
    firstPrompt: nonSystem[0],
    coreCount: 4,
    coreHash: sha256Head([nonSystem[0], nonSystem[1], nonSystem[2], nonSystem[4]].join("\n")),
    coreFirst: nonSystem[0],
    contextCount: 3,
    contextHash: hashDigests(historyProjectionOf(messages).context.map(item => item.digest)),
    mediaCount: 0,
    mediaHash: sha256Head(""),
    memoryCoreOffset: 3,
    memoryCount: 1,
    withoutMemory: sha256Head(nonSystem.filter((_, index) => index !== 3).join("\n")),
    rootHash: sha256Head(["client-root"].join("\n")),
    tailHash: sha256Head(nonSystem.slice(2).join("\n")),
  });
  assert.deepEqual(normalizedSentHistory(result, messages.length), result);

  const twoMemories = [
    message("user", "question"),
    message("user", memoryText),
    message("assistant", "answer"),
    message("user", memoryText),
  ];
  const twoDigest = messageDigestsOf(twoMemories);
  const degraded = sentHistoryOf(twoMemories, twoDigest, "root", -1);
  assert.equal("withoutMemory" in degraded, false);
  assert.equal(degraded.rootHash, sha256Head("root"));
  assert.equal("memoryCoreOffset" in degraded, false);

  const verifiedMessages = [message("assistant", "answer"), message("user", memoryText)];
  const verified = sentHistoryOf(verifiedMessages, messageDigestsOf(verifiedMessages), "root", 1);
  assert.equal("withoutMemory" in verified, true);
});

test("normalized history and recovery records accept only bounded digests", () => {
  const d1 = sha256Head("one");
  const d2 = sha256Head("two");
  const d3 = sha256Head("three");
  const sent = normalizedSentHistory({
    count: 2,
    hash: d1,
    first: d2,
    withoutMemory: "bad",
    rootHash: "bad",
    tailHash: d3,
  }, 2);
  assert.deepEqual(sent, { count: 2, hash: d1, first: d2, rootHash: "invalid", tailHash: d3 });
  assert.equal(normalizedSentHistory({ count: 3, hash: d1, first: d2 }, 2), undefined);

  assert.deepEqual(normalizedPoints([
    { count: 2, hash: d1, question: d2 },
    { count: 3, hash: d2, question: d3 },
  ], 4), [
    { count: 2, hash: d1, question: d2 },
    { count: 3, hash: d2, question: d3 },
  ]);
  assert.equal(normalizedPoints([{ count: 2, hash: d1, question: d2 }, { count: 1, hash: d2, question: d3 }], 4), undefined);

  const recovery = normalizedToolRecovery({
    batchHash: d1,
    prefixHash: d2,
    count: 2,
    sentCount: 3,
    rootHash: d3,
    timedOut: false,
    interrupted: { count: 3, hash: d1, attempted: false },
  }, 3);
  assert.deepEqual(recovery, {
    batchHash: d1,
    prefixHash: d2,
    count: 2,
    sentCount: 3,
    rootHash: d3,
    timedOut: false,
    interrupted: { count: 3, hash: d1, attempted: false },
  });
  assert.equal(normalizedToolRecovery({
    batchHash: d1,
    prefixHash: d2,
    count: 2,
    sentCount: 3,
    rootHash: d3,
    timedOut: true,
    interrupted: { count: 3, hash: d1, attempted: false },
  }, 3), undefined);
});

test("shiftedHistoryOffset ignores system movement and trailing system messages", () => {
  const a = sha256Head("a");
  const b = sha256Head("b");
  const prior = { count: 2, hash: sha256Head([a, b].join("\n")) };
  assert.equal(shiftedHistoryOffset(["system", a, "system", b, "system"], prior), 5);
  assert.equal(shiftedHistoryOffset([a, b, "system"], prior), 3);
  assert.equal(shiftedHistoryOffset([a, "changed", b], prior), -1);
  assert.equal(shiftedHistoryOffset([a, b], undefined), -1);
});

test("ambiguousHistoryChange distinguishes skipped zones from verified reply echoes", () => {
  const messages = [message("user", "old question"), message("assistant", "old answer"), message("user", "new question")];
  const digests = messageDigestsOf(messages);
  const prior = { first: digests[0], tailHash: sha256Head(digests[0]) };
  const entry = { sentHistory: prior, replyHash: replyDigest(messages[1]) };
  assert.equal(ambiguousHistoryChange(entry, messages, digests, 2), false);
  assert.equal(ambiguousHistoryChange({ sentHistory: prior }, messages, digests, 2), true);
  assert.equal(ambiguousHistoryChange({ sentHistory: prior, replyHash: "bad" }, messages, digests, 2), true);

  const assistantOnly = [message("assistant", "old answer"), message("user", "new question")];
  const assistantOnlyDigests = messageDigestsOf(assistantOnly);
  assert.equal(ambiguousHistoryChange({ sentHistory: prior }, assistantOnly, assistantOnlyDigests, 1), false);
  assert.equal(ambiguousHistoryChange({ sentHistory: { first: assistantOnlyDigests[0] } }, assistantOnly, assistantOnlyDigests, 0), true);
});

test("replyDigest 和 messageDigestsOf 忽略工具 JSON 实参的键顺序，仍检测键值改动", () => {
  const first = {
    role: "assistant",
    content: "",
    toolCalls: [{
      id: "call_edit_1",
      name: "Edit",
      arguments: JSON.stringify({ file_path: "a.txt", old_string: "old", new_string: "new", replace_all: false, nested: { b: 2, a: 1 } }),
    }],
  };
  const reordered = {
    role: "assistant",
    content: "",
    toolCalls: [{
      id: "call_edit_1",
      name: "Edit",
      arguments: JSON.stringify({ replace_all: false, nested: { a: 1, b: 2 }, new_string: "new", old_string: "old", file_path: "a.txt" }),
    }],
  };
  const changed = {
    role: "assistant",
    content: "",
    toolCalls: [{
      id: "call_edit_1",
      name: "Edit",
      arguments: JSON.stringify({ file_path: "a.txt", old_string: "old", new_string: "tampered", replace_all: false, nested: { a: 1, b: 2 } }),
    }],
  };
  assert.equal(replyDigest(first), replyDigest(reordered));
  assert.deepEqual(messageDigestsOf([first]), messageDigestsOf([reordered]));
  assert.notEqual(replyDigest(first), replyDigest(changed));
});

test("advanceRewindPoints and rewindPointOf only accept verified turn boundaries", () => {
  const messages = [
    message("system", "system"),
    message("user", "old question"),
    message("assistant", "old answer"),
    message("user", "new question"),
  ];
  const digests = messageDigestsOf(messages);
  const entry = {
    replyHash: replyDigest(messages[2]),
    sentHistory: { count: 1 },
    rewindPoints: [{ count: 0, hash: sha256Head("seed"), question: sha256Head("question") }],
  };
  const advanced = advanceRewindPoints(entry, messages, digests, 2, false);
  assert.deepEqual(advanced, [
    entry.rewindPoints[0],
    {
      count: 2,
      hash: sha256Head(digests.filter(d => d !== "system").slice(0, 2).join("\n")),
      question: digests.filter(d => d !== "system")[2],
    },
  ]);
  assert.strictEqual(advanceRewindPoints(entry, messages, digests, 2, true), entry.rewindPoints);
  assert.equal(advanceRewindPoints(entry, messages, digests, 0, false), undefined);

  const rewindEntry = {
    rewindPoints: [{
      count: 2,
      hash: sha256Head(digests.filter(d => d !== "system").slice(0, 2).join("\n")),
      question: digests[3],
    }],
  };
  assert.equal(rewindPointOf(rewindEntry, digests, 3), undefined);
  assert.deepEqual(rewindPointOf({
    rewindPoints: [{
      count: 2,
      hash: sha256Head(digests.filter(d => d !== "system").slice(0, 2).join("\n")),
      question: "different-question",
    }],
  }, digests, 3), {
    count: 2,
    hash: sha256Head(digests.filter(d => d !== "system").slice(0, 2).join("\n")),
    question: "different-question",
  });
  assert.equal(rewindPointOf({ ...rewindEntry, heldTool: true }, digests, 3), undefined);
});

test("advanceRewindPoints truncates to 16 points and rejects a tool-call reply echo", () => {
  const history = Array.from({ length: 16 }, (_, index) => [
    message("user", "question-" + index),
    message("assistant", "answer-" + index),
  ]).flat();
  history.push(message("user", "old question"));
  const offset = history.length;
  const reply = message("assistant", "old answer");
  const next = message("user", "new question");
  const messages = [...history, reply, next];
  const digests = messageDigestsOf(messages);
  const pointAt = count => ({
    count,
    hash: sha256Head(digests.slice(0, count).join("\n")),
    question: digests[count],
  });
  const points = Array.from({ length: 16 }, (_, index) => pointAt(2 * (index + 1)));
  const entry = {
    replyHash: replyDigest(reply),
    sentHistory: { count: offset },
    rewindPoints: points,
  };
  const expected = [...points.slice(1), pointAt(offset + 1)];
  assert.deepEqual(advanceRewindPoints(entry, messages, digests, offset, false), expected);

  const toolReply = message("assistant", "old answer", {
    toolCalls: [{ id: "call-1", name: "lookup", arguments: "{}" }],
  });
  const toolMessages = [...history, toolReply, next];
  const toolDigests = messageDigestsOf(toolMessages);
  assert.equal(advanceRewindPoints({
    ...entry,
    replyHash: replyDigest(toolReply),
  }, toolMessages, toolDigests, offset, false), undefined);
});

test("history normalization rejects point and tool-recovery boundary overflow", () => {
  const d1 = sha256Head("one");
  const d2 = sha256Head("two");
  const d3 = sha256Head("three");
  const tooManyPoints = Array.from({ length: 17 }, (_, index) => ({
    count: index + 2,
    hash: d1,
    question: d2,
  }));
  const atLimit = tooManyPoints.slice(0, 16);
  assert.deepEqual(normalizedPoints(atLimit, 20), atLimit);
  assert.equal(normalizedPoints(tooManyPoints, 20), undefined);
  assert.equal(normalizedPoints([], 0), undefined);

  const recovery = {
    batchHash: d1,
    prefixHash: d2,
    count: 128,
    sentCount: 130,
    rootHash: d3,
    timedOut: false,
  };
  assert.deepEqual(normalizedToolRecovery(recovery, 130), recovery);
  assert.equal(normalizedToolRecovery({ ...recovery, count: 129 }, 130), undefined);
  for (const count of [127, 128]) {
    assert.equal(normalizedToolRecovery({
      ...recovery,
      interrupted: { count, hash: d1, attempted: false },
    }, 130), undefined);
  }
});

test("sentHistoryOf returns undefined for system and developer messages only", () => {
  const messages = [
    message("system", "system"),
    message("developer", "developer"),
  ];
  assert.equal(sentHistoryOf(messages, messageDigestsOf(messages), "root", -1), undefined);
});
