import { textOfContent } from "../domain/chat.mjs";
import { isToolImageEcho } from "./attachments.mjs";
import {
  classifyReminder, classifySyntheticToolResult, isBackgroundNoticeMessage, isClientSnapshotText,
  isCompactionSummaryHead, isImagePlaceholderText, isRuntimeMemoryMessage, isSnapshotText,
  isStandaloneClockText, isToolImageEchoText,
} from "../adapters/compat/client-messages.mjs";
import { isSystemRole } from "./history-digest.mjs";

export { isRuntimeMemoryMessage as isRuntimeMemory, isSystemRole, isToolImageEcho };

function plainUser({ role, toolCalls, toolCallId, name }) {
  return role === "user" && !toolCallId && !name
    && (toolCalls == null || (Array.isArray(toolCalls) && !toolCalls.length));
}

function isSingleUserText(message) {
  if (!plainUser(message)) return false;
  const { content } = message;
  return typeof content === "string" || (Array.isArray(content) && content.length === 1
    && ["text", "input_text"].includes(content[0]?.type));
}

export function standaloneClock(message) {
  return isSingleUserText(message) && isStandaloneClockText(textOfContent(message.content));
}

export function isSnapshotOnly(message) {
  return isToolImageEcho(message) || isRuntimeMemoryMessage(message) || isSnapshotText(textOfContent(message.content ?? "").trim());
}

export function isBackgroundNotice(message) { return isBackgroundNoticeMessage(message); }

export function isSyntheticToolResult(message) {
  return classifySyntheticToolResult(message) !== "none";
}

const attachmentLabel = text => typeof text === "string" && /^\[(?:图片|附件): .*?\]$/u.test(text);

// 附件预处理产生的文字标签既不是指令，也不能随继承历史再次投递。
export function messageTextWithoutAttachments({ content }) {
  const raw = textOfContent(Array.isArray(content)
    ? content.filter(part => ["text", "input_text", "output_text"].includes(part?.type)) : content);
  return raw.split("\n").filter(line => {
    const value = line.trim();
    return !isImagePlaceholderText(value) && !attachmentLabel(value);
  }).join("\n");
}

const imagePart = part => ["image_url", "input_image", "image"].includes(part?.type);

function imageEcho(message, previous) {
  if (isToolImageEcho(message)) return true;
  const { content } = message;
  if (!plainUser(message) || !Array.isArray(content) || !content.length) return false;
  // 与附件收集一致，纯图片只有紧邻工具结果才作为回声，单独的用户图片仍是输入。
  if (previous?.role === "tool" && content.every(imagePart)) return true;
  // 降采样或卸载后可能只保留原标记和占位文本。
  return content.length > 1 && isToolImageEchoText(content[0]?.text)
    && content.every(part => isImagePlaceholderText(part?.text));
}

function hasUserAttachment(content) {
  if (!Array.isArray(content) || content.some(part => isToolImageEchoText(part?.text))) return false;
  return content.some(part => {
    if (part?.attachmentDigest) return true;
    if (!imagePart(part) && !["file", "input_file"].includes(part?.type)) return false;
    const source = part.url ?? part.data ?? part.image_url?.url ?? part.image_url;
    return typeof source === "string" && source.trim().length > 0;
  });
}

export function inspectMessage(message, previous) {
  if (isBackgroundNotice(message) || (message.role === "user" && !message.toolCalls?.length && !message.toolCallId
    && ["ptc-mode", "memory-snapshot-retired"].includes(message.source?.kind))) {
    return { kind: "turn_update", memory: false, reminder: message.source?.kind ?? "tool-jobs",
      snapshotOnly: true, turnUpdate: true };
  }
  const content = message.content;
  const image = imageEcho(message, previous);
  const memory = isRuntimeMemoryMessage(message);
  if (image || memory) return { kind: image ? "tool_image_echo" : "snapshot", memory, snapshotOnly: true, turnUpdate: true };
  const raw = textOfContent(content ?? "");
  const text = raw.trim();
  const single = isSingleUserText(message);
  const reminder = single ? classifyReminder(raw) : undefined;
  const snapshotOnly = isSnapshotText(text);
  const mixed = Array.isArray(content) && content.length > 1;
  const turnUpdate = Boolean(reminder) || (!mixed && snapshotOnly && !text.includes("</system-reminder>"));
  const kind = isSystemRole(message.role) ? "system"
    : message.role !== "user" ? "core"
    : reminder === "time" || (single && isStandaloneClockText(raw)) ? "clock_reminder"
    : reminder ? "turn_update"
    : turnUpdate || (single && isClientSnapshotText(raw)) ? "snapshot" : "core";
  return { kind, memory, reminder, snapshotOnly, turnUpdate };
}

export function isTurnUpdate(message) { return inspectMessage(message).turnUpdate; }

export function classifyMessage(message, previous) {
  if (isSystemRole(message.role)) return "system";
  if (message.role !== "user") return "core";
  return inspectMessage(message, previous).kind;
}

export function isPassiveUser(message, index, messages) {
  if (message.role !== "user" || message.toolCallId || message.toolCalls?.length) return false;
  const fact = messageFactOf(message, index, messages);
  if (isActiveUserFact(fact)) return false;
  // 网关按此标记过滤上传。内联图片预处理后可能只剩标签，单凭标签不能授权分支或恢复。
  return fact.contextKind !== null || !Array.isArray(message.content)
    || !message.content.some(part => attachmentLabel(part?.text));
}

export function isToolContext(message, previous) {
  if (message.role !== "user" || message.toolCalls?.length || message.toolCallId) return false;
  const view = inspectMessage(message, previous);
  return view.kind !== "core" && (view.snapshotOnly || view.kind === "snapshot" || view.reminder === "ptc-mode");
}

export function promptMessages(messages, native = true, { includeUpdates = false } = {}) {
  return messages.filter(m => {
    if (m.role !== "user" || m.toolCallId || m.toolCalls?.length) return true;
    const view = inspectMessage(m);
    if (["tool-jobs", "memory-snapshot-retired", "ptc-mode"].includes(view.reminder)) return false;
    if (view.reminder === "instructions" || view.reminder === "skills-initial") return true;
    if (includeUpdates && (view.memory || view.reminder)) return true;
    return !native || view.kind === "core";
  });
}

export function projectMessages(messages) {
  const classes = [], coreIndexes = [], updateIndexes = [], clockIndexes = [];
  let previous;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const kind = classifyMessage(message, previous);
    previous = message;
    classes.push(kind);
    if (kind === "core") coreIndexes.push(i);
    else if (kind === "turn_update") updateIndexes.push(i);
    else if (kind === "clock_reminder") clockIndexes.push(i);
  }
  return { classes, coreIndexes, updateIndexes, clockIndexes };
}

function contextKindOf(message, view, raw) {
  if (view.kind === "tool_image_echo" || isToolImageEchoText(raw)) return "tool_image";
  if (view.memory || view.reminder === "memory-snapshot-retired") return "memory";
  if (view.reminder === "tool-jobs") return "background";
  if (plainUser(message) && isCompactionSummaryHead(raw.slice(0, 400))) return "compaction";
  if (view.reminder === "skills" || view.reminder === "skills-initial") return "skills";
  if (view.reminder === "instructions") return "runtime";
  if (view.kind === "clock_reminder") return "time";
  if (view.reminder === "ptc-mode") return "ptc";
  if (view.reminder === "mcp") return "mcp";
  // snapshotOnly 也用于旧版回填摘要，单凭时钟前缀不能抹去同一条消息中的用户正文。
  if (view.reminder === "runtime" || (view.kind === "snapshot" && view.snapshotOnly)) return "runtime";
  if (isClientSnapshotText(raw)) return "environment";
  return null;
}

function questionText(text) {
  const value = text.trim();
  return /[?？]\s*$/u.test(value)
    || /^(?:what|why|how|when|where|who|which|whether|can you|could you|would you|is there|请问|什么|为何|为什么|如何|怎么|何时|哪里|谁|是否|能否)/iu.test(value);
}

export function messageFactOf(message, index = 0, messages) {
  const safe = message && typeof message === "object" ? message : {};
  const role = typeof safe.role === "string" ? safe.role : "";
  const raw = textOfContent(safe.content ?? "");
  const view = inspectMessage(safe, messages?.[index - 1]);
  const contextKind = contextKindOf(safe, view, raw.trim());
  let toolRelation = null;
  if (role === "tool") {
    toolRelation = { kind: "result", callId: typeof safe.toolCallId === "string" ? safe.toolCallId : "", synthetic: classifySyntheticToolResult(safe) };
  } else if (view.kind === "tool_image_echo") {
    toolRelation = { kind: "image_echo" };
  } else if (Array.isArray(safe.toolCalls) && safe.toolCalls.length) {
    toolRelation = { kind: "call", ids: safe.toolCalls.map(call => call?.id).filter(id => typeof id === "string") };
  }
  const candidate = plainUser(safe) && view.kind === "core" && !contextKind;
  const text = candidate ? messageTextWithoutAttachments(safe).trim() : "";
  const active = candidate && (text.length > 0 || hasUserAttachment(safe.content));
  const intent = toolRelation?.kind === "call" || toolRelation?.kind === "result" ? "tool"
    : active ? (questionText(text) ? "question" : "instruction")
    : role === "assistant" && !contextKind ? "reply" : "context";
  const provenance = typeof safe.source?.kind === "string" && safe.source.kind ? "explicit" : contextKind ? "compat" : "protocol";
  return { index, role, intent, contextKind, toolRelation, provenance };
}

export function isActiveUserFact(fact) {
  return fact?.role === "user" && !fact.toolRelation && (fact.intent === "question" || fact.intent === "instruction");
}

export function isUserPrompt(message, index, messages) {
  return message?.role === "user" && isActiveUserFact(messageFactOf(message, index, messages));
}

export function buildTurnInput(messages) {
  return Array.isArray(messages) ? messages.map(messageFactOf) : [];
}
