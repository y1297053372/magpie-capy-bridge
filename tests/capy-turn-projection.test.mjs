import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyMessage, inspectMessage, isSnapshotOnly, isTurnUpdate, isUserPrompt, projectMessages, standaloneClock,
} from "../src/capy/application/turn-projection.mjs";
import * as history from "../src/capy/application/turn-history.mjs";
import * as recovery from "../src/capy/application/tool-recovery.mjs";
import { hashDigests, messageDigestsOf } from "../src/capy/application/conversation.mjs";
import { isContextOnly } from "../src/capy/application/turn-decision.mjs";

const user = content => ({ role: "user", content });
const frame = body => "<system-reminder>\n" + body + "\n</system-reminder>";
const time = "Time sampled while preparing turn 12, step 3";
const compact = "<system-reminder>" + time + "</system-reminder>";
const rich = frame(time + ": 2026-12-29T12:16:19+08:00[Asia/Shanghai]\n"
  + "Browser time zone for this request: Asia/Shanghai\n"
  + "Elapsed since the preceding model-visible message: 1d 2h 3m 4s.");
const cleared = frame("Current runtime context: none. Earlier runtime-context snapshots no longer apply.");
const legacy = "MNEMON RUNTIME MEMORY SNAPSHOT\nUSER.md (user profile) …";
const memory = "MNEMON RUNTIME MEMORY SNAPSHOT\n"
  + "Entry annotations default to importance=normal. Current instructions win. For old_text/oldText, use entry content only.\n\n"
  + "USER.md (user profile)\nnew";
const codex = "<environment_context>\n  <cwd>F:/project/demo</cwd>\n  <shell>powershell</shell>\n"
  + "  <current_date>2026-12-30</current_date>\n  <timezone>UTC</timezone>\n</environment_context>";
const claude = frame("# currentDate\nToday's date is 2026-12-30.");
const marker = { type: "text", text: "Attached image(s) from tool result:" };
const image = { type: "image_url", url: "data:image/png;base64,AA==" };
const echo = user([marker, image]);
const toolCall = { role: "assistant", content: "", toolCalls: [{ id: "one", name: "read", arguments: "{}" }] };
const toolResult = { role: "tool", content: "result", toolCallId: "one" };
const developer = { role: "developer", content: codex };

function check(message, kind, snapshot, update, clock = false) {
  assert.equal(classifyMessage(message), kind);
  assert.equal(inspectMessage(message).kind, kind);
  assert.equal(isSnapshotOnly(message), snapshot);
  assert.equal(isTurnUpdate(message), update);
  assert.equal(standaloneClock(message), clock);
}

test("兼容入口直接复用同一组判据", () => {
  assert.equal(history.isSnapshotOnly, isSnapshotOnly);
  assert.equal(history.isTurnUpdate, isTurnUpdate);
  assert.equal(recovery.standaloneClock, standaloneClock);
});

test("六类投影只读取每个原下标一次，重复对象和非连续工具位置不丢失", () => {
  const original = [
    developer, user("任务"), user(memory), toolCall, user(compact), toolResult, echo,
    user(cleared), { role: "system", content: rich }, user(rich), user(cleared), user("继续"), echo,
  ];
  const before = structuredClone(original);
  const counts = Array(original.length).fill(0);
  const messages = new Proxy(original, {
    get(target, property) {
      if (typeof property === "string" && /^\d+$/u.test(property)) counts[Number(property)]++;
      return target[property];
    },
  });
  const result = projectMessages(messages);
  assert.deepEqual(counts, Array(original.length).fill(1));
  assert.deepEqual(result, {
    classes: ["system", "core", "snapshot", "core", "clock_reminder", "core", "tool_image_echo",
      "turn_update", "system", "clock_reminder", "turn_update", "core", "tool_image_echo"],
    coreIndexes: [1, 3, 5, 11], updateIndexes: [7, 10], clockIndexes: [4, 9],
  });
  assert.deepEqual(original, before);
  assert.deepEqual(result.classes, original.map(classifyMessage));
  assert.deepEqual(projectMessages([]), { classes: [], coreIndexes: [], updateIndexes: [], clockIndexes: [] });
});

test("系统角色优先，工具、助手及未知角色的空内容或提醒回声仍属核心", () => {
  for (const role of ["system", "developer", "assistant", "tool", "other"]) {
    for (const content of ["", memory, compact, rich, cleared, [marker, image]]) {
      const expected = ["system", "developer"].includes(role) ? "system" : "core";
      assert.equal(classifyMessage({ role, content }), expected);
    }
  }
  assert.equal(isContextOnly([developer, { role: "assistant", content: "echo" }]), true);
  assert.equal(isContextOnly([developer, toolCall]), false);
  assert.equal(isContextOnly([developer, toolResult]), false);
  assert.equal(isContextOnly([user(cleared)]), false);
  assert.equal(isContextOnly([user(cleared)], 0, isTurnUpdate), true);
});

const skillIntro = "The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:";
const partial = "Skill discovery is incomplete. This catalog of currently available skills replaces every earlier available-skills list in this session:";
const catalog = "<available_skills>\nexample\n</available_skills>\n\n";
const suffix = "A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.";
const session = "The following information describes your current session:";
const replace = "The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.";
const mcp = name => frame('The earlier instructions supplied by MCP server "' + name + '" no longer apply.');

for (const [label, content] of [
  ["DSH 初始上下文", frame(session + "\n\nworkspace")],
  ["DSH 替换上下文", frame(replace + "\n\nworkspace")],
  ["DSH 清空", cleared],
  ["DSH 完整技能表", frame(skillIntro + "\n\n" + catalog + suffix)],
  ["DSH 部分技能表", frame(partial + "\n\n" + catalog + suffix.replace(" also", "").replace("again for that skill", "for it"))],
  ["MCP 撤销和转义引号", mcp('demo\\"server')],
  ["MCP 名称上限", mcp("x".repeat(256))],
]) {
  test(label + " 仅接受独立文本帧，工具回填不扩展旧快照范围", () => {
    for (const text of [content, " " + content, content.replaceAll("\n", "\r\n")]) {
      check(user(text), "turn_update", false, true);
      for (const type of ["text", "input_text"]) check(user([{ type, text }]), "turn_update", false, true);
    }
    for (const message of [
      user("引用\n" + content), user(content + "\n问题"), user(frame(content)),
      user([{ type: "text", text: content }, image]), user([{ type: "output_text", text: content }]),
      { ...user(content), name: "demo" }, { ...user(content), toolCallId: "one" },
      { ...user(content), toolCalls: toolCall.toolCalls },
    ]) check(message, "core", false, false);
  });
}

test("空上下文、缺段技能表、过长 MCP 名称和未知 Claude 标签均保留", () => {
  for (const text of [
    frame(session + "\n\n "), frame(replace), frame(skillIntro + "\n\n" + suffix),
    frame(partial + "\n\n" + catalog), frame(session + "\n\n" + cleared),
    mcp(""), mcp("x".repeat(257)), mcp('a"b'), mcp("a\\q"), mcp("server").replace("apply.", "apply?"),
    frame("custom reminder"), frame("Please explain this reminder."), "<ide_selection>text</ide_selection>",
  ]) check(user(text), "core", false, false);
});

test("独立 Codex 环境和 Claude 日期快照只扩展投影，引用、混合附件和未知字段仍为正文", () => {
  for (const text of [codex, "<environment_context><cwd>/demo</cwd></environment_context>", claude]) {
    check(user(text), "snapshot", false, false);
    check(user([{ type: "input_text", text: text.replaceAll("\n", "\r\n") }]), "snapshot", false, false);
    for (const message of [
      user("引用 " + text), user(text + "\n请解释"), user([{ type: "text", text }, image]),
      { ...user(text), name: "user" }, { ...user(text), toolCallId: "one" },
    ]) check(message, "core", false, false);
  }
  for (const text of [
    codex.replace("F:/project/demo", ""), codex.replace("powershell", "<cwd>other</cwd>"),
    codex.replace("<shell>", "<unknown>"), codex.replace("UTC", "x".repeat(4096)),
    claude.replace("2026-12-30", "today"), claude.replace("currentDate", "other"),
  ]) check(user(text), "core", false, false);
});

test("短时钟、完整时钟和截短快照具有不同的全历史及中断摘要语义", () => {
  for (const text of [compact, compact.padEnd(512), compact.replace("3<", "3: 2026-12-30T00:00:00Z<")])
    check(user(text), "clock_reminder", true, true, true);
  check(user(frame(time)), "clock_reminder", true, true, true);
  check(user(compact.padEnd(513)), "clock_reminder", true, true, false);
  check(user("<system-reminder>\n" + time + " …"), "snapshot", true, true);
  for (const text of [
    rich, rich.replaceAll("\n", "\r\n"), rich.replace("model-visible message", "step context"),
    rich.replace("1d 2h 3m 4s", "unavailable"), frame(time + ": 2026-12-30T00:00:00Z[UTC]"),
  ]) check(user(text), "clock_reminder", true, true);
  const messages = [developer, user(compact), user(rich), user("question")];
  const digests = messageDigestsOf(messages);
  assert.deepEqual(recovery.settledHistory(messages, digests), {
    count: 2, hash: hashDigests(digests.slice(2)), offset: 4,
  });
});

test("时钟帧的混合输入、边界空白、嵌套和非法时间不会被当作独立可移除时钟", () => {
  for (const message of [
    user(rich + "\n说明时间"), user(rich.replace("4s.", "4s?")), user(rich.replace("Asia/Shanghai", "bad zone")),
    user(rich.replace("Asia/Shanghai", "x".repeat(2048))), user(frame(time + "\n" + cleared)),
    user([{ type: "text", text: compact }, image]), user([{ type: "output_text", text: compact }]),
    { ...user(compact), toolCalls: toolCall.toolCalls }, { ...user(compact), toolCallId: "one" },
    { ...user(compact), name: "clock" }, user(compact + " question"), user(compact.replace("3<", "3: bad<")),
  ]) check(message, "core", false, false);
  check(user("解释\n" + rich), "core", false, false);
  check(user(frame(time.replace("step 3", "step 3x"))), "core", false, false);
});

test("MNEMON 完整单段记忆、旧快照、空消息与伪造前缀严格区分", () => {
  for (const content of ["", " \r\n", [], null, legacy, legacy.replaceAll("\n", "\r\n")]) {
    check(user(content), "snapshot", true, true);
    assert.equal(inspectMessage(user(content)).memory, false);
  }
  for (const text of [memory, memory.replaceAll("\n", "\r\n")]) {
    for (const content of [text, [{ type: "input_text", text }], [{ type: "text", text }]]) {
      check(user(content), "snapshot", true, true);
      assert.equal(inspectMessage(user(content)).memory, true);
    }
  }
  for (const message of [
    user("示例\n" + memory), user(memory.replace("Current instructions win.", "other")),
    user(memory.replace("normal", "a".repeat(257))), user([{ type: "text", text: memory }, image]),
    user("MNEMON RUNTIME MEMORY SNAPSHOT\nordinary"), { ...user(memory), name: "named" },
    { ...user(memory), toolCalls: toolCall.toolCalls }, { ...user(memory), toolCallId: "one" },
    user([{ type: "output_text", text: memory }]),
  ]) check(message, "core", false, false);
  check(user([{ type: "text", text: legacy }, image]), "core", false, false);
});

test("截短时钟只兼容固定格式，帧后的真实输入和附加文本仍按原下标提问", () => {
  for (const header of ["<system-reminder>" + time, "<system-reminder>\r\n" + time + " …"]) {
    check(user(header), "snapshot", true, true);
    for (const message of [user(header + "\n请继续"), user(header + " why?"),
      user([{ type: "text", text: header }, { type: "input_text", text: "请确认" }])]) {
      check(message, "core", false, false);
      assert.equal(isUserPrompt(message), true);
    }
  }
});

test("降采样预览及图片仍是回声，附言、文件证据和外链不能被忽略", () => {
  const preview = { type: "text", text: "Image demo; request preview 20x30px. normalized copy at F:/project/demo.png" };
  for (const content of [[marker, image], [marker, preview, image], [marker, preview]])
    check(user(content), "tool_image_echo", true, true);
  for (const part of [{ ...preview, text: preview.text + " 请继续" }, { ...preview, attachmentDigest: "digest" },
    { ...image, url: "https://example.org/pic" }, marker])
    check(user([marker, preview, part]), "core", false, false);
  assert.equal(isUserPrompt(user([marker, preview, image, { type: "text", text: "问题" }])), true);
});

test("图片回声只接受标记后紧随的内联图片，用户标记引用、外链、空图和额外文本不吞掉", () => {
  for (const type of ["image_url", "input_image", "image"]) {
    const part = { ...image, type };
    check(user([marker, part]), "tool_image_echo", true, true);
    check(user([{ ...marker, type: "input_text" }, part, image]), "tool_image_echo", true, true);
  }
  for (const content of [
    [marker], [image], [marker, { ...image, url: "https://example.org/image" }],
    [marker, { ...image, url: "" }], [marker, image, { type: "text", text: "问题" }],
    [{ ...marker, type: "output_text" }, image], [marker, { ...image, type: "file" }], marker.text,
  ]) check(user(content), "core", false, false);
  const batch = recovery.latestToolReturn([toolCall, developer, toolResult, echo, user(compact), user(legacy)]);
  assert.deepEqual(batch, { results: [toolResult], calls: ["one"], userTail: false, historyOnly: false, start: 0 });
  assert.equal(recovery.latestToolReturn([toolCall, toolResult, user(cleared)]).userTail, true);
});
