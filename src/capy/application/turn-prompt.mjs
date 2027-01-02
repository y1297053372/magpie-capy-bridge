import { buildDeltaPrompt, buildPrompt, fitPromptText, textOfContent } from "../domain/chat.mjs";
import { CapyError } from "../domain/errors.mjs";
import { sidechatMessages } from "./sidechat-fork.mjs";
import { classifyMessage, promptMessages } from "./turn-projection.mjs";

const SIDECHAT_INSTRUCTION = "这是独立的对话分支。历史只供参考，旧工具操作可能已执行，结果未知。请只用文字回答新问题，不要调用工具、重放旧操作或断言操作已经完成。";

export const HISTORY_RECOVERY_INSTRUCTION = "先前的工具操作可能已经生效，结果未确认。不要重复执行，也不要声称已完成。历史只供参考。本轮禁止使用工具，请用文字说明已知进度和不确定之处，回答新增问题。目标不清楚时只询问必要信息。";
export const HISTORY_RECOVERY_NOTICE = "\n\n（对话已恢复。上次工具操作可能已生效，请先核实结果，避免重复执行。）";

// 复用线程已持有上次答复。只略过开头的普通 assistant 回声，工具调用仍需配对。
export function stripLeadingAssistantEcho(messages) {
  let start = 0;
  while (start < messages.length) {
    const message = messages[start];
    if (message?.role !== "assistant" || (Array.isArray(message.toolCalls) && message.toolCalls.length > 0)) break;
    start++;
  }
  return messages.slice(start);
}

export function extractUserFollowupText(messages) {
  if (messages.length === 0 || !messages.every((message) => message?.role === "user"))
    return "";
  return messages.map((message) => textOfContent(message.content).trim()).filter(Boolean).join("\n\n");
}

// 只有复用降级为整段重建时才清空 entry。轮换、回退及历史恢复仍需原条目提交切换。
export function buildTurnPrompt({
  request, run, reused, entry, deltaMessages, continuation, historyKind, transition,
  interruptedRecovery, timedOutRecovery, compactionNotice, nativeBridgePrimary,
  toolHash, toolInstruction, promptInstruction, turnInstruction, ids, sidechat, toolBridgeHub,
}) {
  let prompt = "";
  if (reused && !continuation) {
    const visible = promptMessages(deltaMessages, Boolean(toolBridgeHub), {
      includeUpdates: historyKind === "memory_shift" && !sidechat,
    });
    const followup = run.deltaInput && !sidechat ? visible : stripLeadingAssistantEcho(visible);
    const deltaText = () => extractUserFollowupText(followup) || buildDeltaPrompt(followup, 0);
    if (interruptedRecovery) {
      prompt = [HISTORY_RECOVERY_INSTRUCTION, extractUserFollowupText(followup)].join("\n\n");
    } else if (!nativeBridgePrimary && entry.toolHash && !toolHash) {
      if (run.reuseEntry || run.deltaInput || historyKind === "memory_shift" || entry.filteredToolHistory) {
        prompt = deltaText();
        prompt += "\n\n（本轮未提供客户端工具，请直接回答。）";
      } else {
        reused = false;
        entry = null;
      }
    } else if (deltaMessages.length === 0) {
      if (run.reuseEntry)
        throw new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
      if (run.deltaInput && run.conversation?.conversationId)
        throw new CapyError("invalid_request", "conversation 对应的线程当前不可复用，请重发完整对话历史");
      reused = false;
      entry = null;
    } else {
      prompt = deltaText();
      if ((request.tools ?? []).length > 0 && toolInstruction) {
        prompt += toolHash !== entry.toolHash
          ? `\n\n${toolInstruction}`
          : `\n\n提醒：Capy 原生工具已禁用；请只用 JSON 信封 {"tool_calls":[...]} 调用客户端工具。`;
      }
    }
  }
  if (!reused) {
    if (sidechat) {
      if (!sidechat.opening) throw new CapyError("invalid_request", "无法确认侧边对话的原线程，已停止重建");
      prompt = buildPrompt(sidechatMessages(request.messages, sidechat), {
        toolInstruction: [turnInstruction, SIDECHAT_INSTRUCTION].filter(Boolean).join("\n"), nonce: ids.uuid(), allowTruncation: false,
      });
      if (prompt === null) throw new CapyError("invalid_request", "侧边对话文字历史过长，请另开会话并补充必要背景");
    } else {
      prompt = transition?.prompt ?? buildPrompt(promptMessages(request.messages, Boolean(toolBridgeHub)), { toolInstruction: promptInstruction, nonce: ids.uuid() });
    }
  }
  if (compactionNotice && reused)
    prompt = `${compactionNotice}${prompt ? `\n\n${prompt}` : ""}`;
  if (timedOutRecovery)
    prompt = `上一次工具调用已达到本地等待上限。操作可能已执行，结果无法确认。请先核实文件或进程状态，不要重复执行旧操作。以下是本轮新增问题。\n\n${prompt}`;
  if (reused && !continuation && turnInstruction)
    prompt = [prompt, turnInstruction].filter(Boolean).join("\n\n");
  // 完整历史由 buildPrompt 分块裁剪，增量及追加指令在此统一兜底。
  return { prompt: fitPromptText(prompt), reused, entry };
}

// 附件按原始下标选取，不能用剥离回声后的长度。恢复和记忆换位可以选择不连续的消息。
export function selectAttachmentScope({
  messages, deltaMessages, reused, interruptedRecovery, timedOutRecovery, historyRecovery, memoryTurn, sidechat, branchIndexes,
}) {
  if (branchIndexes) return { selectedIndexes: branchIndexes, deltaStart: 0 };
  if (sidechat?.opening) return { selectedIndexes: new Set([sidechat.question]), deltaStart: sidechat.question };
  if (sidechat) {
    const deltaStart = memoryTurn?.indexes[0] ?? messages.length - deltaMessages.length;
    const selectedIndexes = new Set();
    for (let i = deltaStart; i < messages.length; i++) {
      if (messages[i].role === "user" && classifyMessage(messages[i]) === "core") selectedIndexes.add(i);
    }
    return { selectedIndexes, deltaStart };
  }
  const selectedIndexes = interruptedRecovery?.indexes ?? timedOutRecovery?.indexes ?? historyRecovery?.indexes
    ?? (memoryTurn && new Set(memoryTurn.indexes));
  const deltaStart = selectedIndexes ? selectedIndexes.values().next().value
    : reused ? messages.length - deltaMessages.length : 0;
  return { selectedIndexes, deltaStart };
}

export function filterSuppliedFiles(run, start, selectedIndexes) {
  if (!Array.isArray(run.fileEntries))
    return !selectedIndexes && Array.isArray(run.files) ? run.files : [];
  return run.fileEntries.filter(e => e?.file && (selectedIndexes ? selectedIndexes.has(e.messageIndex)
    : !start || e.messageIndex < 0 || e.messageIndex >= start)).map(e => e.file);
}
