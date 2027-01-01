import { textOfContent } from "../domain/chat.mjs";
import { isToolImageEcho } from "./attachments.mjs";
import { isRuntimeMemory, isSystemRole } from "./history-digest.mjs";

export { isRuntimeMemory, isSystemRole, isToolImageEcho };

function isSingleUserText({ role, content, toolCalls, toolCallId, name }) {
  if (role !== "user" || toolCalls?.length || toolCallId || name) return false;
  return typeof content === "string" || (Array.isArray(content) && content.length === 1
    && ["text", "input_text"].includes(content[0]?.type));
}

// 工具回填和增量沿用旧的前缀识别，不能用全历史的提醒范围扩展工具批次。
function snapshotText(text) {
  return !text || /^<system-reminder>\s*Time sampled while preparing turn \d+, step \d+\b/u.test(text)
    || /^MNEMON RUNTIME MEMORY SNAPSHOT\r?\nUSER\.md \(user profile\)/u.test(text);
}

const SESSION_INTRO = "The following information describes your current session:";
const SESSION_REPLACEMENT = "The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.";
const SESSION_CLEARED = "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";
const SKILLS_INTRO = "The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:";
const SKILLS_PARTIAL = "Skill discovery is incomplete. This catalog of currently available skills replaces every earlier available-skills list in this session:";

// 协议层没有 DSH source。只认独立单段的完整帧，不解析其中的目录或工具声明为授权。
function reminderKind(raw) {
  if (!raw.startsWith("<system-reminder>") || !raw.endsWith("</system-reminder>")) return;
  const frame = raw.replaceAll("\r\n", "\n");
  if (!frame.startsWith("<system-reminder>\n") || !frame.endsWith("\n</system-reminder>")) return;
  const body = frame.slice("<system-reminder>\n".length, -"\n</system-reminder>".length);
  if (/<\/?system-reminder\s*>/iu.test(body)) return;
  if (body === SESSION_CLEARED) return "runtime";
  if (/^This session has a fresh persistent PTC environment for `[^`\n]{1,256}`\. Recreate variables and object handles before using them\. Check files and completed external actions before repeating work\.(?: The parent session has its own environment\.)?$/u.test(body))
    return "ptc-mode";
  // pi-ai 会把不支持中途 system 的路由上的独立 MCP 撤销通知包装为 user。
  if (/^The earlier instructions supplied by MCP server "(?:[^"\\\r\n]|\\["\\/bfnrt]|\\u[\da-fA-F]{4}){1,256}" no longer apply\.$/u.test(body))
    return "mcp";
  const split = body.indexOf("\n\n");
  if (split > 0) {
    const intro = body.slice(0, split);
    const rest = body.slice(split + 2);
    if ((intro === SESSION_INTRO || intro === SESSION_REPLACEMENT) && rest.trim()) return "runtime";
    if ((intro === SKILLS_INTRO || intro === SKILLS_PARTIAL)
        && rest.startsWith("<available_skills>\n") && rest.includes("\n</available_skills>\n\n")
        && /(?:^|\n)A user may (?:also )?invoke a skill directly; its <skill_content> block then appears in this conversation\. Follow it, and do not call the `skill` tool (?:again for that skill|for it)\.$/u.test(rest))
      return "skills";
  }
  if (body.length <= 2048 && body.startsWith("Time sampled while preparing turn ")) {
    const lines = body.split("\n");
    if (!/^Time sampled while preparing turn \d+, step \d+(?:: \d[\dT:+.Z /-]*(?:\[[\w+./-]+\])?)?$/u.test(lines[0])) return;
    if (lines.length === 1 || (lines.length === 3 && lines[1].startsWith("Browser time zone for this request: ")
      && /^Elapsed since the preceding (?:model-visible message|step context): (?:unavailable|(?:\d+d )?(?:\d+h )?(?:\d+m )?\d+s)\.$/u.test(lines[2])))
      return "time";
  }
}

// 允许从工具核对历史中移走的时钟只有这一种。带时区和 elapsed 的完整帧仍参与摘要。
function clockText(text) {
  return text.length <= 512
    && /^<system-reminder>\s*Time sampled while preparing turn \d+, step \d+(?:[.,:] ?[0-9][0-9T:+.Z /-]*)?\s*<\/system-reminder>$/u.test(text.trim());
}

export function standaloneClock(message) {
  return isSingleUserText(message) && clockText(textOfContent(message.content));
}

export function isSnapshotOnly(message) {
  return isToolImageEcho(message) || isRuntimeMemory(message) || snapshotText(textOfContent(message.content ?? "").trim());
}

export function isBackgroundNotice(message) {
  if (message?.role !== "user" || message.toolCalls?.length || message.toolCallId) return false;
  if (message.source?.kind === "tool-jobs") return true;
  return isSingleUserText(message)
    && /^(?:<system-reminder>\s*)?(?:<task[-_]notification\b|<background[-_]task\b|background (?:job|task)\b[^\r\n]{0,1024}\b(?:finished|completed|failed|cancelled|canceled)\b|job_list$)/iu
      .test(textOfContent(message.content).trim());
}

function clientSnapshot(raw) {
  if (raw.length > 4096) return false;
  if (raw.startsWith("<environment_context>"))
    return /^<environment_context>\s*<cwd>[^\r\n<>]+<\/cwd>(?:\s*<(shell|current_date|timezone)>[^\r\n<>]+<\/\1>)*\s*<\/environment_context>$/u.test(raw);
  return /^<system-reminder>\r?\n# currentDate\r?\nToday's date is \d{4}-\d{2}-\d{2}\.\r?\n<\/system-reminder>$/u.test(raw);
}

// 同一条消息可同时是工具路径的旧快照、全历史更新和时间提醒。
// 类型只描述内容，历史换位还要区分真正的记忆和完整提醒，不能按类型放宽校验。
export function inspectMessage(message) {
  if (isBackgroundNotice(message) || (message.role === "user" && !message.toolCalls?.length && !message.toolCallId
    && ["ptc-mode", "memory-snapshot-retired"].includes(message.source?.kind))) {
    return { kind: "turn_update", memory: false, reminder: message.source?.kind ?? "tool-jobs",
      snapshotOnly: true, turnUpdate: true };
  }
  const image = isToolImageEcho(message);
  const memory = isRuntimeMemory(message);
  if (image || memory) return {
    kind: image ? "tool_image_echo" : "snapshot", memory, snapshotOnly: true, turnUpdate: true,
  };
  const content = message.content;
  const raw = textOfContent(content ?? "");
  const text = raw.trim();
  const single = isSingleUserText(message);
  const reminder = single ? reminderKind(raw)
    ?? (message.source?.kind === "ptc-mode" ? "ptc-mode" : undefined) : undefined;
  const snapshotOnly = snapshotText(text);
  const mixed = Array.isArray(content) && content.length > 1;
  const turnUpdate = Boolean(reminder) || (!mixed && snapshotOnly && !text.includes("</system-reminder>"));
  const kind = isSystemRole(message.role) ? "system"
    : message.role !== "user" ? "core"
    : reminder === "time" || (single && clockText(raw)) ? "clock_reminder"
    : reminder ? "turn_update"
    : turnUpdate || (single && clientSnapshot(raw)) ? "snapshot" : "core";
  return { kind, memory, reminder, snapshotOnly, turnUpdate };
}

export function isTurnUpdate(message) {
  return inspectMessage(message).turnUpdate;
}

export function classifyMessage(message) {
  if (isSystemRole(message.role)) return "system";
  if (message.role !== "user") return "core";
  return inspectMessage(message).kind;
}

// 投递和问题检测共用正文边界。摘要核对仍保留所有原始消息。
export function isPassiveUser(message) {
  return message.role === "user" && !message.toolCallId && !message.toolCalls?.length
    && classifyMessage(message) !== "core";
}

export function isToolContext(message) {
  if (message.role !== "user" || message.toolCalls?.length || message.toolCallId) return false;
  const view = inspectMessage(message);
  return view.snapshotOnly || view.kind === "snapshot" || view.reminder === "ptc-mode";
}

export function promptMessages(messages, native = true, { includeUpdates = false } = {}) {
  return messages.filter(m => {
    if (m.role !== "user" || m.toolCallId || m.toolCalls?.length) return true;
    const view = inspectMessage(m);
    if (["tool-jobs", "memory-snapshot-retired", "ptc-mode"].includes(view.reminder)) return false;
    // 换位与压缩已核实本轮问题，保留随行的完整记忆和环境更新。通知不能借此进入正文。
    if (includeUpdates && (view.memory || view.reminder)) return true;
    return !native || view.kind === "core";
  });
}

// 下标始终指向原始消息。三组索引分别对应 core、turn_update 和 clock_reminder，
// 系统消息、快照和图片回声仍可从 classes 定位，不改变 sentCount 或附件归属。
export function projectMessages(messages) {
  const classes = [], coreIndexes = [], updateIndexes = [], clockIndexes = [];
  for (let i = 0; i < messages.length; i++) {
    const kind = classifyMessage(messages[i]);
    classes.push(kind);
    if (kind === "core") coreIndexes.push(i);
    else if (kind === "turn_update") updateIndexes.push(i);
    else if (kind === "clock_reminder") clockIndexes.push(i);
  }
  return { classes, coreIndexes, updateIndexes, clockIndexes };
}
