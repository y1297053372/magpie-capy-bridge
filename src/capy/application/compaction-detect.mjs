import { textOfContent } from "../domain/chat.mjs";
import { isSystemRole, turnFactsOf } from "./turn-projection.mjs";
import { classifyContextMessage, isCompactionSummaryHead } from "../adapters/compat/client-messages.mjs";

export function resolveCompactionSwitchMode(value) {
  const mode = String(value ?? "").trim().toLowerCase();
  if (mode === "always") return "always";
  if (mode === "off" || mode === "false" || mode === "0") return "off";
  return "auto";
}


function plainUser(message) {
  return message?.role === "user" && !message.toolCallId
    && (message.toolCalls == null || (Array.isArray(message.toolCalls) && !message.toolCalls.length));
}

export function isCompactionSummaryMessage(message) {
  if (!plainUser(message) || message.name || message.toolCallId != null || message.tool_call_id != null) return false;
  const { content } = message;
  if (typeof content !== "string" && !(Array.isArray(content) && content.every(part =>
    ["text", "input_text", "output_text"].includes(part?.type) && typeof part.text === "string" && !part.attachmentDigest))) return false;
  // 保留结构化来源和完整摘要帧的判定。其他显式来源不能凭正文改判为摘要。
  const context = classifyContextMessage(message);
  if (context || message.source) return context === "compaction";
  // Claude 的固定引导句前可能还有一小段客户端提示。其他标记只认开头。
  const head = textOfContent(content).trimStart().slice(0, 400);
  return isCompactionSummaryHead(head);
}

// start > 0 表示检查点外有追加，追加段只能含用户输入和系统消息。
// start === 0 时只要求最后一段用户输入含新问题，工具配对始终覆盖整份历史。
export function hasValidCompactionTail(messages, start = 0, facts) {
  if (!Array.isArray(messages) || !Number.isSafeInteger(start) || start < 0 || start >= messages.length) return false;
  const input = turnFactsOf(messages, facts);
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
      if (pending.size && !input[i].turnUpdate) return false;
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
  // 仅检查末段。摘要、独立快照和预处理后的附件标签都不能替代新问题。
  for (let i = messages.length - 1; i >= tail; i--) {
    const fact = input[i];
    if (fact.passive || !fact.active) continue;
    if (i !== first || !isCompactionSummaryMessage(messages[i])) return true;
  }
  return false;
}
