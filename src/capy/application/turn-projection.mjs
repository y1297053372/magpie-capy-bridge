import { textOfContent } from "../domain/chat.mjs";
import {
  classifyContextMessage, classifySyntheticToolResult, hasValidContextSource, imagePartOf,
  isBackgroundNoticeMessage, isImagePlaceholderText, isInlineToolImagePart, isModelSwitchNotice,
  isRuntimeMemoryMessage, isStandaloneClockText, isToolImageEcho, isToolImageEchoText,
  isTruncatedMemorySnapshot, workDirFromSnapshot,
} from "../adapters/compat/client-messages.mjs";

export function isSystemRole(role) {
  return role === "system" || role === "developer";
}

export { isRuntimeMemoryMessage as isRuntimeMemory, isToolImageEcho };

function plainUser({ role, toolCalls, toolCallId, tool_call_id, name }) {
  return role === "user" && toolCallId == null && tool_call_id == null && !name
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
  return inspectMessage(message).snapshotOnly || isModelSwitchNotice(message);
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

function imageEcho(message, previous) {
  if (isToolImageEcho(message)) return true;
  const { content } = message;
  if (!Array.isArray(content) || !content.length) return false;
  // 与附件收集一致，纯图片只有紧邻工具结果才作为回声，单独的用户图片仍是输入。
  if (previous?.role === "tool" && content.every(isInlineToolImagePart)) return true;
  // DSH 可能在标记和内联图片之间插入预览说明，或将图片全部换成占位。
  const marker = content[0];
  if (content.length < 2 || !["text", "input_text"].includes(marker?.type)
    || marker.attachmentDigest || !isToolImageEchoText(marker.text)) return false;
  for (let i = 1; i < content.length; i++) {
    const part = content[i];
    if (part?.attachmentDigest) return false;
    if (isInlineToolImagePart(part)) continue;
    if (!["text", "input_text"].includes(part?.type) || isToolImageEchoText(part.text)
      || !isImagePlaceholderText(part.text)) return false;
  }
  return true;
}

function hasUserAttachment(content) {
  if (!Array.isArray(content) || content.some(part => isToolImageEchoText(part?.text))) return false;
  return content.some(part => {
    if (part?.attachmentDigest) return true;
    if (!imagePartOf(part) && !["file", "input_file"].includes(part?.type)) return false;
    const source = part.url ?? part.data ?? part.image_url?.url ?? part.image_url;
    return typeof source === "string" && source.trim().length > 0;
  });
}

export function inspectMessage(message, previous) {
  const core = { kind: isSystemRole(message.role) ? "system" : "core", memory: false, snapshotOnly: false, turnUpdate: false };
  if (!plainUser(message)) return core;
  if (imageEcho(message, previous))
    return { kind: "tool_image_echo", memory: false, snapshotOnly: true, turnUpdate: true };
  const reminder = classifyContextMessage(message);
  if (reminder) {
    const snapshot = ["memory", "snapshot", "environment", "compaction"].includes(reminder);
    const clock = reminder === "clock";
    return { kind: clock ? "clock_reminder" : snapshot ? "snapshot" : "turn_update",
      memory: reminder === "memory", reminder,
      snapshotOnly: clock || ["memory", "snapshot", "tool-jobs", "ptc-mode", "memory-snapshot-retired"].includes(reminder),
      turnUpdate: reminder !== "environment" };
  }
  const raw = textOfContent(message.content ?? "");
  const single = isSingleUserText(message);
  const empty = message.content == null || (Array.isArray(message.content) && !message.content.length)
    || (single && raw.length <= 512 && !raw.trim());
  const placeholder = single && !message.source && !message.content?.[0]?.attachmentDigest
    && isImagePlaceholderText(raw) && !isToolImageEchoText(raw);
  if (empty || placeholder || (!message.source && single && isTruncatedMemorySnapshot(raw)))
    return { kind: "snapshot", memory: false, snapshotOnly: true, turnUpdate: true };
  return core;
}

export function isTurnUpdate(message) { return inspectMessage(message).turnUpdate || isModelSwitchNotice(message); }

export function classifyMessage(message, previous) {
  if (isSystemRole(message.role)) return "system";
  if (message.role !== "user") return "core";
  return inspectMessage(message, previous).kind;
}

export function isToolContext(message, previous) {
  if (message.role !== "user" || message.toolCalls?.length || message.toolCallId) return false;
  const view = inspectMessage(message, previous);
  return view.kind !== "core" && (view.snapshotOnly || view.kind === "snapshot" || view.reminder === "ptc-mode");
}

export function promptMessages(messages, native = true, { includeUpdates = false, facts } = {}) {
  const input = turnFactsOf(messages, facts);
  return messages.filter((_, index) => {
    const { role, kind, reminder, memory } = input[index];
    if (role !== "user") return true;
    if (["tool-jobs", "memory-snapshot-retired", "ptc-mode"].includes(reminder)) return false;
    if (["compaction", "instructions", "skills-initial"].includes(reminder)) return true;
    if (includeUpdates && (memory || reminder)) return true;
    return !native || kind === "core";
  });
}

export function projectMessages(messages, facts) {
  const classes = [], coreIndexes = [], updateIndexes = [], clockIndexes = [];
  const input = turnFactsOf(messages, facts);
  for (let i = 0; i < input.length; i++) {
    const { kind } = input[i];
    classes.push(kind);
    if (kind === "core") coreIndexes.push(i);
    else if (kind === "turn_update") updateIndexes.push(i);
    else if (kind === "clock_reminder") clockIndexes.push(i);
  }
  return { classes, coreIndexes, updateIndexes, clockIndexes };
}

function contextKindOf(view, raw, modelSwitch) {
  // 保留原始前缀、核心投影和提示词中的切换通知，但不能靠通知授权新问题。
  if (modelSwitch) return "runtime";
  if (view.kind === "tool_image_echo" || isToolImageEchoText(raw)) return "tool_image";
  if (view.memory || view.reminder === "memory-snapshot-retired") return "memory";
  if (view.reminder === "tool-jobs") return "background";
  if (view.reminder === "compaction") return "compaction";
  if (view.reminder === "environment") return "environment";
  if (view.reminder === "skills" || view.reminder === "skills-initial") return "skills";
  if (view.reminder === "instructions") return "runtime";
  if (view.kind === "clock_reminder") return "time";
  if (view.reminder === "ptc-mode") return "ptc";
  if (view.reminder === "mcp") return "mcp";
  // snapshotOnly 也用于旧版回填摘要，单凭时钟前缀不能抹去同一条消息中的用户正文。
  if (view.reminder === "runtime" || (view.kind === "snapshot" && view.snapshotOnly)) return "runtime";
  return null;
}

function questionText(text) {
  const value = text.trim();
  return /[?？]\s*$/u.test(value)
    || /^(?:what|why|how|when|where|who|which|whether|can you|could you|would you|is there|请问|什么|为何|为什么|如何|怎么|何时|哪里|谁|是否|能否)/iu.test(value);
}

function factWithPrevious(message, index, previous) {
  const safe = message && typeof message === "object" ? message : {};
  const role = typeof safe.role === "string" ? safe.role : "";
  const raw = textOfContent(safe.content ?? "");
  const view = inspectMessage(safe, previous);
  const modelSwitch = isModelSwitchNotice(safe);
  const contextKind = contextKindOf(view, raw.trim(), modelSwitch);
  let toolRelation = null;
  if (role === "tool") {
    toolRelation = { kind: "result", callId: typeof safe.toolCallId === "string" ? safe.toolCallId : "", synthetic: classifySyntheticToolResult(safe) };
  } else if (view.kind === "tool_image_echo") {
    toolRelation = { kind: "image_echo" };
  } else if (Array.isArray(safe.toolCalls) && safe.toolCalls.length) {
    const ids = safe.toolCalls.map(call => call?.id).filter(id => typeof id === "string");
    toolRelation = { kind: "call", ids: Object.freeze(ids) };
  }
  const candidate = plainUser(safe) && view.kind === "core" && !contextKind;
  const text = candidate ? messageTextWithoutAttachments(safe).trim() : "";
  const active = candidate && (text.length > 0 || hasUserAttachment(safe.content));
  const intent = toolRelation?.kind === "call" || toolRelation?.kind === "result" ? "tool"
    : active ? (questionText(text) ? "question" : "instruction")
    : role === "assistant" && !contextKind ? "reply" : "context";
  const provenance = hasValidContextSource(safe.source) ? "explicit" : contextKind ? "compat" : "protocol";
  // 网关按此标记过滤上传。内联图片预处理后可能只剩标签，单凭标签不能授权分支或恢复。
  const passive = role === "user" && !safe.toolCallId && !safe.toolCalls?.length && !active
    && (contextKind !== null || !Array.isArray(safe.content) || !safe.content.some(part => attachmentLabel(part?.text)));
  return Object.freeze({
    index, role, intent, contextKind, toolRelation: toolRelation && Object.freeze(toolRelation), provenance,
    kind: view.kind, reminder: view.reminder, memory: view.memory,
    snapshotOnly: view.snapshotOnly || modelSwitch, turnUpdate: view.turnUpdate || modelSwitch,
    modelSwitch, active, passive, workDir: workDirFromSnapshot(safe),
  });
}

export function messageFactOf(message, index = 0, messages) {
  return factWithPrevious(message, index, messages?.[index - 1]);
}

export function isActiveUserFact(fact) {
  return fact?.role === "user" && !fact.toolRelation && (fact.intent === "question" || fact.intent === "instruction");
}

function userFactAt(message, index, messages, facts) {
  if (Array.isArray(facts) && facts.length === messages?.length && facts[index]) return facts[index];
  return message?.role === "user" ? messageFactOf(message, index, messages) : undefined;
}

export function isUserPrompt(message, index, messages, facts) {
  return userFactAt(message, index, messages, facts)?.active === true;
}

export function isPassiveUser(message, index, messages, facts) {
  return userFactAt(message, index, messages, facts)?.passive === true;
}

export function buildTurnInput(messages) {
  if (!Array.isArray(messages)) return [];
  let previous;
  return messages.map((message, index) => {
    const fact = factWithPrevious(message, index, previous);
    previous = message;
    return fact;
  });
}

// 调用者须传入同一批、同一下标的事实。切片或重排后应重新构建。
export function turnFactsOf(messages, existingFacts) {
  return Array.isArray(existingFacts) && existingFacts.length === messages?.length
    ? existingFacts : buildTurnInput(messages);
}

export function latestWorkDirFromFacts(facts) {
  return facts.findLast(fact => fact.workDir)?.workDir ?? "";
}

export function hasSyntheticToolResultInFacts(facts) {
  return facts.some(({ toolRelation }) => toolRelation?.kind === "result" && toolRelation.synthetic !== "none");
}

export function hasModelSwitchInFacts(facts, windowSize = 16) {
  for (let i = facts.length - 1; i >= 0 && i >= facts.length - windowSize; i--) {
    if (facts[i].modelSwitch) return true;
  }
  return false;
}
