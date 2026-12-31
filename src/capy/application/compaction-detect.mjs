import { textOfContent } from "../domain/chat.mjs";
import { isSystemRole, isTurnUpdate } from "./turn-projection.mjs";

export function resolveCompactionSwitchMode(value) {
  const mode = String(value ?? "").trim().toLowerCase();
  if (mode === "always") return "always";
  if (mode === "off" || mode === "false" || mode === "0") return "off";
  return "auto";
}

const CLAUDE_INTROS = [
  "This session is being continued from a previous conversation that ran out of context",
  "The conversation is summarized below",
];
const SUMMARY_HEADERS = [
  "Another language model started to solve this problem and produced a summary",
  "The conversation so far was compacted",
  "<compaction_summary>", "<compaction-summary>",
  "<compacted-summary>", // DSH compact-checkpoint 的文本投影
  "<summary>", "<compaction>", "<conversation_summary>",
  "[Compaction Summary]", "[Conversation Summary]",
  "Conversation summary:", "Summary of earlier conversation:",
  "Summary of previous conversation:", "Earlier conversation summary:",
  "前情摘要：", "前情摘要:", "以下是前情摘要",
];

function plainUser(message) {
  return message?.role === "user" && !message.toolCallId
    && (message.toolCalls == null || (Array.isArray(message.toolCalls) && !message.toolCalls.length));
}

export function isCompactionSummaryMessage(message) {
  if (!plainUser(message)) return false;
  const { content } = message;
  if (typeof content !== "string" && !(Array.isArray(content) && content.every(part =>
    ["text", "input_text", "output_text"].includes(part?.type) && typeof part.text === "string"))) return false;
  // Claude 的固定引导句前可能还有一小段客户端提示。其他标记只认开头。
  const head = textOfContent(content).trimStart().slice(0, 400);
  return SUMMARY_HEADERS.some(prefix => head.startsWith(prefix)) || CLAUDE_INTROS.some(intro => head.includes(intro));
}

// start > 0 表示检查点外有追加，追加段只能含用户输入和系统消息。
// start === 0 时只要求最后一段用户输入含新问题，工具配对始终覆盖整份历史。
export function hasValidCompactionTail(messages, start = 0) {
  if (!Array.isArray(messages) || !Number.isSafeInteger(start) || start < 0 || start >= messages.length) return false;
  const pending = new Set();
  let first, tail = start;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message || (message.toolCalls != null && !Array.isArray(message.toolCalls))) return false;
    const { role, toolCalls, toolCallId } = message;
    if ((toolCalls?.length && role !== "assistant") || (toolCallId && role !== "tool")) return false;
    if (isSystemRole(role)) continue;
    first ??= i;
    if (plainUser(message)) {
      if (pending.size && !isTurnUpdate(message)) return false;
      continue;
    }
    if (start > 0 && i >= start) return false;
    tail = Math.max(tail, i + 1);
    if (role === "tool") {
      if (!pending.delete(toolCallId)) return false;
    } else if (role === "assistant") {
      if (pending.size && !toolCalls?.length) return false;
      for (const call of toolCalls ?? []) {
        if (typeof call?.id !== "string" || !call.id.trim() || pending.has(call.id)) return false;
        pending.add(call.id);
      }
    } else return false;
  }
  if (pending.size) return false;
  // 仅检查末段。摘要本身或它后面的独立快照都不能替代新问题。
  for (let i = messages.length - 1; i >= tail; i--) {
    if (isSystemRole(messages[i].role) || isTurnUpdate(messages[i])) continue;
    if (i !== first || !isCompactionSummaryMessage(messages[i])) return true;
  }
  return false;
}
