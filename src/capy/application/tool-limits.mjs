// 从客户端回传的工具参数错误中学习数值上限，并在下一次发给客户端前夹紧重复超限的参数。
// 完全由错误文本驱动，不硬编码任何客户端或工具的具体上限。

const LIMIT_PATTERNS = [
  /\b([A-Za-z_][A-Za-z0-9_.-]*)\s+must be less than or equal to\s+(\d+)/i,
  /\b([A-Za-z_][A-Za-z0-9_.-]*)\s+(?:must be\s+)?at most\s+(\d+)/i,
  /\b([A-Za-z_][A-Za-z0-9_.-]*)\s+exceeds?\s+(?:the\s+)?maximum\s+of\s+(\d+)/i,
];

export function parseArgLimit(text) {
  const s = String(text ?? "");
  // 只在明确的客户端错误文本中学上限；成功工具输出里的普通描述（如源码注释
  // "limit must be less than or equal to 50"）绝不能被当成客户端约束。
  if (!/^\s*(?:error\b|invalid arguments\b|tool args error\b|tool arguments error\b|bad request\b)/i.test(s))
    return null;
  for (const re of LIMIT_PATTERNS) {
    const m = re.exec(s);
    if (!m)
      continue;
    const param = m[1];
    const max = Number(m[2]);
    if (Number.isFinite(max) && max >= 0 && max <= 1e9)
      return { param, max };
  }
  return null;
}

export function learnToolLimits(messages) {
  const limits = new Map();
  const callTool = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object")
      continue;
    const calls = Array.isArray(message.toolCalls) ? message.toolCalls : Array.isArray(message.tool_calls) ? message.tool_calls : null;
    if (message.role === "assistant" && calls) {
      for (const call of calls) {
        const id = call?.id;
        const name = call?.name ?? call?.function?.name;
        if (typeof id === "string" && typeof name === "string")
          callTool.set(id, name);
      }
      continue;
    }
    if (message.role !== "tool" || message.isError === false)
      continue;
    const callId = message.toolCallId ?? message.tool_call_id;
    // Responses API 的 function_call_output 没有 name，插件会填入合成名 "tool"；
    // 必须以 tool_call_id 关联到的真实工具名为准，忽略合成名。
    const toolName = String(callTool.get(callId) ?? (message.name && message.name !== "tool" ? message.name : "")).trim();
    if (!toolName)
      continue;
    const text = typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content.filter((p) => p?.type === "text").map((p) => p.text ?? "").join("\n")
        : "";
    const found = parseArgLimit(text);
    if (!found)
      continue;
    const key = `${toolName}.${found.param}`;
    const prev = limits.get(key);
    if (prev === undefined || found.max < prev)
      limits.set(key, found.max);
  }
  return limits;
}

function parseJsonObject(text) {
  if (typeof text !== "string")
    return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function clampToolCalls(calls, limits) {
  if (!limits || limits.size === 0 || !Array.isArray(calls))
    return calls;
  return calls.map((call) => {
    if (!call || typeof call !== "object")
      return call;
    const args = parseJsonObject(call.arguments) ?? (call.arguments && typeof call.arguments === "object" ? { ...call.arguments } : null);
    if (!args || typeof args !== "object")
      return call;
    let changed = false;
    for (const [key, max] of limits) {
      const dot = key.lastIndexOf(".");
      const toolName = dot > 0 ? key.slice(0, dot) : "";
      const param = dot > 0 ? key.slice(dot + 1) : key;
      if (toolName && toolName !== call.name)
        continue;
      const value = args[param];
      const num = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
      if (typeof num === "number" && Number.isFinite(num) && num > max) {
        args[param] = max;
        changed = true;
      }
    }
    return changed ? { ...call, arguments: JSON.stringify(args) } : call;
  });
}

export async function* clampToolCallStream(events, limits) {
  if (!limits || limits.size === 0) {
    yield* events;
    return;
  }
  const iterator = events?.[Symbol.asyncIterator]?.();
  if (!iterator) {
    yield* events;
    return;
  }
  try {
    for (;; ) {
      const step = await iterator.next();
      if (step.done)
        return;
      const ev = step.value;
      if (ev?.type === "tool" && Array.isArray(ev.calls)) {
        yield { ...ev, calls: clampToolCalls(ev.calls, limits) };
        continue;
      }
      yield ev;
    }
  } finally {
    try { await iterator.return?.(undefined); } catch {}
  }
}
