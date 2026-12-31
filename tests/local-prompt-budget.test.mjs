// tests/local-prompt-budget.test.mjs —— 提示词超限不再 400：分块裁剪旧内容 + 派生会话键抗 system 变动
//
// 背景：DSH 长会话历史超过 PROMPT_CHAR_LIMIT 后，一旦线程复用键失配（system 每轮追加/改写）就会整段重建
// 提示词并在这里被 400 拒绝，导致聊天、/compact、Timeline 摘要全部死锁。这里把两条回归锁死。

import test from "node:test";
import assert from "node:assert/strict";

import { buildPrompt, fitPromptText, PROMPT_CHAR_LIMIT } from "../src/capy/domain/chat.mjs";
import { conversationKeyOf, derivedSeed } from "../src/capy/application/conversation.mjs";

function charsOf(message) {
  return typeof message.content === "string" ? message.content.length : 0;
}

function bigHistory() {
  const messages = [{ role: "system", content: `系统提示词 ${"s".repeat(2000)}` }];
  for (let index = 0; index < 45; index += 1) {
    messages.push({
      role: "assistant",
      content: `第 ${index} 步`,
      toolCalls: [{ id: `call_${index}`, name: "read", arguments: "{\"path\":\"big.log\"}" }],
    });
    messages.push({ role: "tool", name: "read", toolCallId: `call_${index}`, content: `步骤${index}:` + "x".repeat(30000) });
    if (index % 9 === 8)
      messages.push({ role: "user", content: `阶段 ${index} 的追问` });
  }
  messages.push({ role: "user", content: "最终问题：请基于最新状态继续" });
  return messages;
}

test("derivedSeed：system/developer 变动不改变种子，首条 user 决定种子", () => {
  const base = [
    { role: "system", content: "旧 system 指令" },
    { role: "developer", content: "旧 developer 上下文" },
    { role: "user", content: "同一个开场问题" },
    { role: "assistant", content: "回答" },
    { role: "user", content: "继续" },
  ];
  const changedSystem = [
    { role: "system", content: "旧 system 指令\n\nThe following replaces the earlier instructions...\n新增 search 指南" },
    { role: "developer", content: "新的 memory 快照" },
    { role: "user", content: "同一个开场问题" },
    { role: "assistant", content: "回答" },
    { role: "user", content: "继续" },
  ];
  assert.equal(derivedSeed(base), derivedSeed(changedSystem), "system/developer 变了，派生种子必须不变");
  assert.notEqual(derivedSeed(base), derivedSeed([{ role: "user", content: "另一个开场问题" }]));
  assert.equal(derivedSeed([{ role: "system", content: "只有 system" }]), "");
});

test("conversationKeyOf：无声明会话头时 system 每轮变化不换会话键", () => {
  const base = {
    accountKey: "user_1@org_1",
    orgId: "org_1",
    modelId: "m",
    targetKey: "",
    conversation: { clientFingerprint: "/chat/completions||dsh-ua" },
  };
  const first = conversationKeyOf({
    ...base,
    messages: [
      { role: "system", content: "system v1" },
      { role: "user", content: "同一个开场问题" },
      { role: "assistant", content: "回答" },
      { role: "user", content: "继续" },
    ],
  });
  const second = conversationKeyOf({
    ...base,
    messages: [
      { role: "system", content: "system v2 + 新增 system 段" },
      { role: "developer", content: "新增 developer 段" },
      { role: "user", content: "同一个开场问题" },
      { role: "assistant", content: "回答" },
      { role: "user", content: "继续" },
    ],
  });
  assert.ok(first);
  assert.equal(first, second, "派生键不能随 system/developer 文本变化");
});

test("buildPrompt：历史超过 1e6 字符时裁剪旧工具结果而不是抛错", () => {
  const messages = bigHistory();
  const rawChars = messages.reduce((sum, message) => sum + charsOf(message), 0);
  assert.ok(rawChars > PROMPT_CHAR_LIMIT, `构造的历史应超过上限，实际 ${rawChars}`);
  let prompt = "";
  assert.doesNotThrow(() => {
    prompt = buildPrompt(messages, {
      toolInstruction: "调用客户端工具请输出 JSON 信封。",
      nonce: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    });
  });
  assert.ok(prompt.length <= PROMPT_CHAR_LIMIT, `裁剪后长度 ${prompt.length} 应不超过 ${PROMPT_CHAR_LIMIT}`);
  assert.ok(prompt.startsWith("[CAPY SYSTEM#aaaaaaaa]"), "system 块必须保留在最前");
  assert.ok(prompt.includes("调用客户端工具请输出 JSON 信封。"), "工具指令必须保留");
  assert.ok(prompt.includes("最终问题：请基于最新状态继续"), "最新 user 消息必须保留");
  assert.match(prompt, /已省略/, "被裁内容应有省略标记");
  assert.match(prompt, /\[CAPY ASSISTANT#[0-9a-f]{8}\]/, "标签格式保持不变");
  assert.doesNotMatch(prompt, /\[CAPY-ESCAPED ASSISTANT#/, "不得回归成错误的转义标签");
});

test("buildPrompt：未超限时行为与原来一致，不插入省略标记", () => {
  const prompt = buildPrompt([
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ], { nonce: "n1" });
  assert.equal(prompt, "[CAPY SYSTEM#n1]\nsys\n\n[CAPY USER#n1]\nhi");
  assert.doesNotMatch(prompt, /已省略/);
});

for (const kind of ["system", "instruction"]) {
  test("超长历史：" + kind + " 占满窗口时保留新问题、末尾快照和格式指令", () => {
    const huge = "s".repeat(PROMPT_CHAR_LIMIT + 2000);
    const messages = [
      { role: "system", content: kind === "system" ? huge : "policy" },
      { role: "user", content: "old" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "first-new-question" },
      ...Array.from({ length: 5 }, (_, i) => ({ role: "user", content: "snapshot-" + i + " " + "x".repeat(500) })),
    ];
    const options = { nonce: "demo", toolInstruction: "format-head " + (kind === "instruction" ? huge : "") + " format-tail" };
    const prompt = buildPrompt(messages, options);
    assert.ok(prompt.length <= PROMPT_CHAR_LIMIT);
    for (const marker of ["first-new-question", "snapshot-4", "format-head", "format-tail", "已省略"])
      assert.ok(prompt.includes(marker), marker);
    assert.equal(buildPrompt(messages, { ...options, allowTruncation: false }), null);
  });
}

test("buildPrompt：单条超长 user 消息也只裁剪、不抛 400", () => {
  const huge = `开头${"z".repeat(PROMPT_CHAR_LIMIT + 5000)}结尾`;
  let prompt = "";
  assert.doesNotThrow(() => { prompt = buildPrompt([{ role: "user", content: huge }]); });
  assert.ok(prompt.length <= PROMPT_CHAR_LIMIT);
  assert.ok(prompt.startsWith("开头"));
  assert.ok(prompt.endsWith("结尾"));
});

test("fitPromptText：任意超长增量提示裁到上限以内并保留头尾", () => {
  const raw = `HEAD-${"y".repeat(1500)}-TAIL`;
  const out = fitPromptText(raw, 600);
  assert.ok(out.length <= 600, `长度 ${out.length} 应不超过 600`);
  assert.ok(out.startsWith("HEAD-"));
  assert.ok(out.endsWith("-TAIL"));
  assert.match(out, /已省略中间/);
  assert.equal(fitPromptText("short", 600), "short");
});
