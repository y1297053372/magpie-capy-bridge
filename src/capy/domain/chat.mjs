import { CapyError } from "./errors.mjs";
export const PROMPT_CHAR_LIMIT = 1e6;
// 历史超过上限时不再直接 400（会让聊天、Timeline、/compact 全部死锁），而是按块裁剪旧内容：
// 最近几条消息尽量原样保留，更早的工具结果/工具参数/文本按上限收缩并插入省略标记。
const PROMPT_TRIM_MIN = 400;
const PROMPT_TRIM_RECENT = 6;
const PROMPT_TRIM_CAP = { tool: 4000, toolCalls: 2000, assistant: 4000, user: 4000 };
const PROMPT_OMIT_RESERVE = 240;
export function textOfContent(content) {
  if (typeof content === "string")
    return content;
  if (!Array.isArray(content))
    return "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part.type !== "string")
      continue;
    if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
      if (typeof part.text === "string") parts.push(part.text);
    } else if (part.type === "image_url" || part.type === "input_image" || part.type === "image") {
      parts.push(`[图片: ${typeof part.name === "string" ? part.name : "image"}]`);
    } else {
      const name = "name" in part && typeof part.name === "string" ? part.name : "file";
      parts.push(`[附件: ${name}]`);
    }
  }
  return parts.join(`
`);
}
const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/u;
function toolCallsOf(message) {
  return Array.isArray(message.toolCalls)
    ? message.toolCalls.filter(call => typeof call?.name === "string" && SAFE_TOOL_NAME.test(call.name))
    : [];
}

// 预算以 UTF-16 码元计。切点落在代理对内部时向保留区收一位，省略数也按实际切点计算。
function splitPair(text, index) {
  return index > 0 && index < text.length && text.charCodeAt(index - 1) >= 0xd800
    && text.charCodeAt(index - 1) <= 0xdbff && text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff;
}
function trimBlockText(text, keep, preferTail = false) {
  if (keep >= text.length) return text;
  if (keep <= 0) return "";
  const marker = n => `\n…[CapyBridge 已省略中间 ${n} 字符以适配提示词上限]…\n`;
  let markerLen = marker(text.length - keep).length;
  for (let i = 0; i < 3; i += 1) {
    const body = keep - markerLen;
    if (body <= (preferTail ? 16 : 0)) break;
    const nextLen = marker(text.length - body).length;
    if (nextLen <= markerLen) break;
    markerLen = nextLen;
  }
  const body = keep - markerLen;
  if (body <= (preferTail ? 16 : 0)) {
    const start = text.length - keep;
    const part = preferTail
      ? text.slice(start + Number(splitPair(text, start)))
      : text.slice(0, keep - Number(splitPair(text, keep)));
    return part || "…";
  }
  let head = Math.floor(body * (preferTail ? 0.3 : 0.6));
  let start = text.length - (body - head);
  if (splitPair(text, head)) head--;
  if (splitPair(text, start)) start++;
  return text.slice(0, head) + marker(start - head) + text.slice(start);
}
// 兜底：任何拼好的提示词（含复用线程的增量提示）超过上限时保留头尾并插入省略标记，绝不因长度直接 400。
export function fitPromptText(prompt, limit = PROMPT_CHAR_LIMIT) {
  const max = Math.floor(Number(limit));
  return trimBlockText(String(prompt ?? ""), Number.isFinite(max) && max > 0 ? max : PROMPT_CHAR_LIMIT, true);
}

function allocateTurnBudget(blocks, budget, priorityUserIndex) {
  const n = blocks.length;
  const sizes = blocks.map((block) => block.text.length);
  const separators = 2 * Math.max(0, n - 1);
  const available = Math.max(0, budget - separators);
  const keep = sizes.slice();
  if (sizes.reduce((sum, size) => sum + size, 0) <= available)
    return keep;
  const recentStart = Math.max(0, n - PROMPT_TRIM_RECENT);
  for (let index = 0; index < recentStart; index += 1)
    keep[index] = Math.min(keep[index], PROMPT_TRIM_CAP[blocks[index].kind] ?? PROMPT_TRIM_CAP.user);
  if (keep.reduce((sum, size) => sum + size, 0) <= available)
    return keep;
  // 续聊可指定已核对的问题，避免把切换通知当作提问。默认预留末组 user 的首块。
  let tailQuestion = blocks.findLastIndex(block => block.kind === "user" && block.messageIndex === priorityUserIndex);
  if (tailQuestion < 0) {
    tailQuestion = blocks.findLastIndex(block => block.kind === "user");
    while (tailQuestion > 0 && blocks[tailQuestion - 1].kind === "user") tailQuestion--;
  }
  const reserved = tailQuestion >= 0 ? Math.min(sizes[tailQuestion], PROMPT_TRIM_MIN, budget) : 0;
  let remaining = budget - reserved;
  let kept = reserved > 0;
  for (let index = n - 1; index >= 0; index -= 1) {
    const minimum = index === tailQuestion ? reserved : 0;
    const separator = kept && !minimum ? 2 : 0;
    const room = remaining - separator;
    if (room <= 0) {
      keep[index] = minimum;
      continue;
    }
    const original = sizes[index];
    const floor = Math.min(original, PROMPT_TRIM_MIN);
    const share = index >= recentStart
      ? Math.max(floor, room - floor * index)
      : Math.floor(room / (index + 1));
    const want = Math.min(keep[index], Math.max(floor, share));
    keep[index] = Math.min(want, room + minimum);
    remaining -= keep[index] - minimum + separator;
    kept = true;
  }
  return keep;
}
// 裁剪只动参数和结果正文。按调用 ID 汇总本组已分配的预算，装不下完整头部时整组省略。
function fitToolGroups(blocks, keep) {
  const owners = new Map();
  const groups = [];
  blocks.forEach((block, i) => {
    if (block.calls) {
      const group = [i];
      groups.push(group);
      // 同一 ID 可能在一批内或跨批重复，按声明顺序逐次消费，不覆盖更早的调用。
      for (const call of block.calls) {
        if (!call.id) continue;
        const queue = owners.get(call.id) ?? { groups: [], next: 0 };
        queue.groups.push(group);
        owners.set(call.id, queue);
      }
    } else if (block.callId) {
      const queue = owners.get(block.callId);
      if (!queue) return;
      queue.groups[queue.next++].push(i);
      if (queue.next === queue.groups.length) owners.delete(block.callId);
    }
  });
  for (const group of groups) {
    const [index, ...results] = group;
    const block = blocks[index];
    let budget = group.reduce((n, i) => n + (keep[i] ? keep[i] + 2 : 0), 0) - 2 * group.length;
    const minimum = i => Math.min(blocks[i].text.length, blocks[i].header.length + 40);
    const reserve = results.reduce((n, i) => n + minimum(i), 0);
    if (block.text.length > budget - reserve && budget > reserve) {
      const compact = block.calls.map(({ id, name }) => ({ id, name, arguments: "[已省略参数]" }));
      block.text = block.header + escapeForPrompt(JSON.stringify(compact));
    }
    if (budget < block.text.length + reserve) {
      for (const i of group) keep[i] = 0;
      continue;
    }
    keep[index] = block.text.length;
    budget -= block.text.length + reserve;
    for (const i of results.reverse()) {
      const extra = Math.min(budget, Math.max(0, keep[i] - minimum(i)));
      keep[i] = minimum(i) + extra;
      budget -= extra;
    }
  }
}

export function buildPrompt(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0)
    throw promptError("messages 为空");
  const systems = [];
  const turns = [];
  for (const [messageIndex, message] of messages.entries()) {
    if (!message) continue;
    const text = textOfContent(message.content).trim();
    if (message.role === "system" || message.role === "developer") {
      if (text)
        systems.push(text);
      continue;
    }
    if (message.role === "user") {
      if (text)
        turns.push({ role: "user", text, messageIndex });
      continue;
    }
    if (message.role === "assistant") {
      const calls = toolCallsOf(message);
      if (text || calls.length > 0) {
        turns.push({
          role: "assistant",
          text,
          ...calls.length > 0 ? { toolCalls: calls } : {}
        });
      }
      continue;
    }
    if (message.role === "tool") {
      turns.push({
        role: "tool",
        name: message.name ?? "tool",
        ...message.toolCallId ? { toolCallId: message.toolCallId } : {},
        text: text || "(无输出)"
      });
    }
  }
  if (turns.length === 0)
    throw promptError("messages 里没有 user/assistant 内容");
  const toolInstruction = options.toolInstruction ?? "";
  const trimmedInstruction = toolInstruction.trim();
  if (turns.length === 1 && turns[0]?.role === "user" && systems.length === 0 && !trimmedInstruction) {
    if (turns[0].text.length > PROMPT_CHAR_LIMIT) {
      if (options.allowTruncation === false) return null;
      options.onTruncate?.(new Set([turns[0].messageIndex]));
    }
    return fitPromptText(turns[0].text);
  }
  const rawNonce = typeof options.nonce === "string" ? options.nonce.trim() : "";
  // 紧凑角色标签只带 8 位 nonce。外部内容不能插入标签分隔符。
  const nonce = rawNonce.replaceAll("-", "").slice(0, 8);
  if (!/^[A-Za-z0-9_]+$/u.test(nonce))
    throw promptError("缺少 prompt nonce");
  const tag = (label) => `[CAPY ${label}#${nonce}]`;
  const systemBlocks = [];
  if (systems.length > 0) {
    systemBlocks.push({ kind: "system", text: `${tag("SYSTEM")}
${escapeForPrompt(systems.join(`

`))}` });
  }
  const turnBlocks = [];
  for (const turn of turns) {
    if (turn.role === "tool") {
      const name = typeof turn.name === "string" && SAFE_TOOL_NAME.test(turn.name) ? turn.name : "tool";
      const callId = typeof turn.toolCallId === "string" && SAFE_TOOL_NAME.test(turn.toolCallId) ? turn.toolCallId : "";
      const header = `[tool result: ${name}]${callId ? ` (call_id=${callId})` : ""}\n`;
      turnBlocks.push({ kind: "tool", header, callId, text: header + escapeForPrompt(turn.text) });
      continue;
    }
    if (turn.text) {
      const header = tag(turn.role === "assistant" ? "ASSISTANT" : "USER") + "\n";
      turnBlocks.push({ kind: turn.role, header, text: header + escapeForPrompt(turn.text), messageIndex: turn.messageIndex });
    }
    if (turn.toolCalls?.length) {
      const header = tag("TOOL-CALLS") + "\n";
      const calls = turn.toolCalls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args }));
      turnBlocks.push({ kind: "toolCalls", header, calls, text: header + escapeForPrompt(JSON.stringify(calls)) });
    }
  }
  // 不再附加 END-CONVERSATION 标签与 "Reply to the last user message." 之类的固定指令；
  // Capy 自己的 agent 提示词已经包含这些要求，重复提示只会稀释用户指令。
  const instructionBlocks = trimmedInstruction ? [{ kind: "instruction", text: escapeForPrompt(toolInstruction) }] : [];
  const join = (blocks) => blocks.map((block) => block.text).join(`

`);
  const full = join([...systemBlocks, ...turnBlocks, ...instructionBlocks]);
  if (full.length <= PROMPT_CHAR_LIMIT)
    return full;
  // 可选轮换不能拿裁剪后的提示词替代仍有完整历史的旧线程。
  if (options.allowTruncation === false)
    return null;
  const fixed = [...systemBlocks, ...instructionBlocks];
  const fixedLength = fixed.reduce((sum, block) => sum + block.text.length, 0) + 2 * Math.max(0, fixed.length - 1);
  let budget = PROMPT_CHAR_LIMIT - fixedLength - PROMPT_OMIT_RESERVE;
  if (budget < PROMPT_TRIM_MIN * 2) {
    // system 或当轮指令本身就接近上限。两者都保留头尾，为当前问题和最后一块留出空间。
    const systemBlock = systemBlocks[0];
    const instruction = instructionBlocks[0];
    const fixedBudget = PROMPT_CHAR_LIMIT - PROMPT_OMIT_RESERVE - PROMPT_TRIM_MIN * 2 - 8;
    if (instruction) {
      const systemMinimum = Math.min(systemBlock?.text.length ?? 0, PROMPT_TRIM_MIN);
      instruction.text = trimBlockText(instruction.text, fixedBudget - systemMinimum);
    }
    const systemBudget = fixedBudget - (instruction?.text.length ?? 0);
    if (systemBlock && systemBlock.text.length > systemBudget)
      systemBlock.text = trimBlockText(systemBlock.text, systemBudget);
    const fixedLengthNow = fixed.reduce((sum, block) => sum + block.text.length, 0) + 2 * Math.max(0, fixed.length - 1);
    budget = Math.max(0, PROMPT_CHAR_LIMIT - fixedLengthNow - PROMPT_OMIT_RESERVE);
  }
  const keep = allocateTurnBudget(turnBlocks, budget, options.priorityUserIndex);
  fitToolGroups(turnBlocks, keep);
  const kept = [];
  // 只在裁剪时报告仍有正文的用户块，位置相对于传给 buildPrompt 的消息序列。
  const keptUsers = options.onTruncate && new Set();
  let omitted = 0;
  for (let index = 0; index < turnBlocks.length; index += 1) {
    const block = turnBlocks[index];
    if (keep[index] <= (block.header?.length ?? 0)) {
      omitted += 1;
      continue;
    }
    const header = block.header ?? "";
    if (block.kind === "user") keptUsers?.add(block.messageIndex);
    kept.push({ kind: block.kind, text: header + trimBlockText(block.text.slice(header.length), keep[index] - header.length) });
  }
  const blocks = [...systemBlocks];
  if (omitted > 0) {
    blocks.push({ kind: "omitted", text: `${tag("OMITTED")}
（受提示词长度限制，已省略 ${omitted} 条消息。需要细节时请先核对原始记录或文件，避免重复执行已生效的操作。）` });
  }
  blocks.push(...kept, ...instructionBlocks);
  options.onTruncate?.(keptUsers);
  return fitPromptText(join(blocks));
}
export function buildDeltaPrompt(messages, sentCount = 0) {
  const list = Array.isArray(messages) ? messages : [];
  const start = Number.isInteger(sentCount) && sentCount >= 0 && sentCount <= list.length ? sentCount : 0;
  const lines = [];
  for (const message of list.slice(start)) {
    if (!message) continue;
    const text = textOfContent(message.content).trim();
    if (message.role === "tool") {
      lines.push(`- [tool 结果] tool_call_id=${message.toolCallId ?? ""}：${text || "(无输出)"}`);
      continue;
    }
    if (message.role === "assistant") {
      const calls = toolCallsOf(message).map(call => call.name);
      if (calls.length > 0)
        lines.push(`- [assistant 发起了工具调用] ${calls.join(", ")}`);
      if (text)
        lines.push(`- [assistant] ${truncate(text, 800)}`);
      continue;
    }
    if (message.role === "user") {
      lines.push(`- [user] ${text}`);
      continue;
    }
    if (message.role === "system" || message.role === "developer") {
      if (text)
        lines.push(`- [system] ${truncate(text, 800)}`);
    }
  }
  return lines.join("\n");
}
function truncate(text, limit) {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…（已截断）` : text;
}
export function escapeForPrompt(text) {
  return text.replaceAll("<<<CAPY:", "<<<CAPY-ESCAPED:").replaceAll("[CAPY ", "[CAPY-ESCAPED ")
    .replaceAll("[tool result:", "[tool result-escaped:");
}
function promptError(message) {
  return new CapyError("invalid_request", message);
}
