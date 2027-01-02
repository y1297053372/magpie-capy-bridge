import { parseToolCalls } from "./tools.mjs";
import { missingFinalReply } from "../domain/errors.mjs";
export const SNIFF_LIMIT_BYTES = 64 * 1024;
const utf8 = new TextEncoder;
function byteLength(text) {
  return utf8.encode(text).length;
}
function sniffLimit(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, number) : SNIFF_LIMIT_BYTES;
}

class ObjectScanner {
  depth = 0;
  started = false;
  inString = false;
  escaped = false;
  closed = false;
  feed(text) {
    for (const ch of text) {
      if (this.closed)
        return;
      if (this.inString) {
        if (this.escaped)
          this.escaped = false;
        else if (ch === "\\")
          this.escaped = true;
        else if (ch === '"')
          this.inString = false;
        continue;
      }
      if (ch === '"')
        this.inString = true;
      else if (ch === "{") {
        this.depth += 1;
        this.started = true;
      } else if (ch === "}") {
        this.depth -= 1;
        if (this.started && this.depth === 0)
          this.closed = true;
      }
    }
  }
  get isClosed() {
    return this.closed;
  }
}

function couldBeToolEnvelope(text) {
  const candidate = stripOpeningFence(text);
  if (candidate === null)
    return true;
  if (!candidate.startsWith("{"))
    return false;
  let pos = 1;
  while (pos < candidate.length && /\s/u.test(candidate[pos]))
    pos += 1;
  if (pos >= candidate.length)
    return true;
  if (candidate[pos] !== '"')
    return false;
  pos += 1;
  const key = "tool_calls";
  let index = 0;
  while (pos < candidate.length) {
    const ch = candidate[pos];
    if (ch === '"')
      return index === key.length;
    if (ch === "\\" || index >= key.length || ch !== key[index])
      return false;
    index += 1;
    pos += 1;
  }
  return true;
}

export async function sniffToolPrefix(events, allowedNames, limitBytes = SNIFF_LIMIT_BYTES, onTool) {
  const maxBytes = sniffLimit(limitBytes);
  const iterator = events[Symbol.asyncIterator]();
  const buffered = [];
  const scanner = new ObjectScanner;
  let buffer = "";
  let bufferBytes = 0;
  const asText = () => ({ kind: "text", events: replay(buffered, iterator) });
  for (;; ) {
    let step;
    try {
      step = await iterator.next();
    } catch {
      return asText();
    }
    if (step.done)
      return asText();
    const event = step.value;
    buffered.push(event);
    if (event.type === "delta" && event.fallback === true)
      return asText();
    if (event.type === "reasoning" || event.type === "keepalive")
      continue;
    if (event.type === "delta") {
      buffer += event.text;
      bufferBytes += byteLength(event.text);
      const leading = buffer.trimStart();
      if (leading === "")
        continue;
      if (!couldBeToolEnvelope(leading))
        return asText();
      scanner.feed(event.text);
      if (bufferBytes > maxBytes)
        return asText();
      if (scanner.isClosed) {
        const candidate = buffer.trim();
        const parsed = parseToolCalls(candidate, allowedNames);
        if (!parsed)
          return asText();
        try {
          onTool?.({ text: candidate, calls: parsed.calls });
        } catch {}
        await closeQuietly(iterator);
        return { kind: "tool", text: candidate, calls: parsed.calls };
      }
      continue;
    }
    if (event.type === "tool") {
      const calls = Array.isArray(event.calls) ? event.calls : [];
      if (calls.length > 0) {
        try {
          onTool?.({ text: "", calls });
        } catch {}
        await closeQuietly(iterator);
        return { kind: "tool", text: "", calls };
      }
    }
    return asText();
  }
}

export async function* sniffToolStream(events, allowedNames, limitBytes = SNIFF_LIMIT_BYTES, onTool) {
  const maxBytes = sniffLimit(limitBytes);
  const iterator = events[Symbol.asyncIterator]();
  const buffered = [];
  const scanner = new ObjectScanner;
  let buffer = "";
  let bufferBytes = 0;
  let decided = false;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await closeQuietly(iterator);
  };
  const flush = function* () {
    for (const event of buffered)
      yield event;
    buffered.length = 0;
  };
  try {
    for (;; ) {
      let step;
      try {
        step = await iterator.next();
      } catch (error) {
        if (!decided)
          yield* flush();
        yield { type: "error", error };
        return;
      }
      if (step.done) {
        if (!decided)
          yield* flush();
        return;
      }
      const event = step.value;
      if (decided) {
        yield event;
        continue;
      }
      if (event.type === "reasoning" || event.type === "keepalive") {
        yield event;
        continue;
      }
      if (event.type === "delta" && event.fallback === true) {
        decided = true;
        yield* flush();
        yield event;
        continue;
      }
      if (event.type === "delta") {
        buffered.push(event);
        buffer += event.text;
        bufferBytes += byteLength(event.text);
        const leading = buffer.trimStart();
        if (leading === "")
          continue;
        if (!couldBeToolEnvelope(leading)) {
          decided = true;
          yield* flush();
          continue;
        }
        scanner.feed(event.text);
        if (bufferBytes > maxBytes) {
          decided = true;
          yield* flush();
          continue;
        }
        if (scanner.isClosed) {
          const candidate = buffer.trim();
          const parsed = parseToolCalls(candidate, allowedNames);
          if (parsed) {
            try {
              onTool?.({ text: candidate, calls: parsed.calls });
            } catch {}
            await close();
            yield { type: "tool", text: candidate, calls: parsed.calls };
            return;
          }
          decided = true;
          yield* flush();
          continue;
        }
        continue;
      }
      if (event.type === "tool") {
        const calls = Array.isArray(event.calls) ? event.calls.filter((call) => call && typeof call.name === "string") : [];
        if (calls.length > 0) {
          try {
            onTool?.({ text: "", calls });
          } catch {}
          await close();
          yield { ...event, calls };
          return;
        }
      }
      decided = true;
      yield* flush();
      yield event;
    }
  } finally {
    await close();
  }
}

function stripOpeningFence(text) {
  const match = /^```(?:json)?(?:\s|\r?\n)+/iu.exec(text);
  if (match)
    return text.slice(match[0].length);
  if (/^```(?:json)?$/iu.test(text))
    return null;
  return text;
}

const ENVELOPE_START = /\{\s*"tool_calls"\s*:/u;

function objectEnd(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped)
        escaped = false;
      else if (ch === "\\")
        escaped = true;
      else if (ch === '"')
        inString = false;
      continue;
    }
    if (ch === '"')
      inString = true;
    else if (ch === "{")
      depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0)
        return i + 1;
    }
  }
  return -1;
}

function partialEnvelopeStart(text) {
  const brace = text.lastIndexOf("{");
  if (brace < 0)
    return -1;
  const tail = text.slice(brace);
  let pos = 1;
  while (pos < tail.length && /\s/u.test(tail[pos]))
    pos += 1;
  if (pos >= tail.length)
    return brace;
  if (tail[pos] !== '"')
    return -1;
  pos += 1;
  const key = "tool_calls";
  let index = 0;
  while (pos < tail.length) {
    const ch = tail[pos];
    if (ch === '"') {
      if (index !== key.length)
        return -1;
      return /^\s*$/u.test(tail.slice(pos + 1)) ? brace : -1;
    }
    if (ch === "\\" || index >= key.length || ch !== key[index])
      return -1;
    index += 1;
    pos += 1;
  }
  return brace;
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function messageUserText(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const calls = value.tool_calls;
  if (!Array.isArray(calls) || calls.length === 0)
    return null;
  let text = "";
  for (const call of calls) {
    if (!call || typeof call !== "object" || Array.isArray(call))
      return null;
    const name = typeof call.name === "string" ? call.name.trim() : "";
    if (name !== "message_user")
      return null;
    let args = call.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = null;
      }
    }
    if (args && typeof args === "object" && !Array.isArray(args) && args.state === "final" && typeof args.text === "string" && args.text)
      text = args.text;
  }
  return text;
}

function finalSuffix(emitted, finalText) {
  if (!finalText)
    return "";
  if (!emitted)
    return finalText;
  if (finalText.startsWith(emitted))
    return finalText.slice(emitted.length);
  return "";
}

export async function* sanitizeMessageUserStream(events) {
  const iterator = events[Symbol.asyncIterator]();
  let pending = "";
  let buffering = false;
  let emittedText = "";
  let messageUserSeen = false;
  const processPending = function* (flushAll) {
    for (;; ) {
      if (!pending)
        return;
      if (buffering) {
        const end = objectEnd(pending);
        if (end < 0) {
          if (!flushAll)
            return;
          emittedText += pending;
          yield { type: "delta", text: pending };
          pending = "";
          buffering = false;
          return;
        }
        const objectText = pending.slice(0, end);
        pending = pending.slice(end);
        buffering = false;
        const extracted = messageUserText(tryJson(objectText));
        if (extracted !== null) {
          if (!messageUserSeen && extracted) {
            messageUserSeen = true;
            const suffix = finalSuffix(emittedText, extracted);
            if (suffix) {
              emittedText += suffix;
              yield { type: "delta", text: suffix };
            }
          }
        } else {
          emittedText += objectText;
          yield { type: "delta", text: objectText };
        }
        continue;
      }
      const match = ENVELOPE_START.exec(pending);
      if (match) {
        if (match.index > 0) {
          const text = pending.slice(0, match.index);
          emittedText += text;
          yield { type: "delta", text };
        }
        pending = pending.slice(match.index);
        buffering = true;
        continue;
      }
      const hold = partialEnvelopeStart(pending);
      if (hold > 0) {
        const text = pending.slice(0, hold);
        emittedText += text;
        yield { type: "delta", text };
        pending = pending.slice(hold);
        return;
      }
      if (hold === 0) {
        if (!flushAll)
          return;
        emittedText += pending;
        yield { type: "delta", text: pending };
        pending = "";
        return;
      }
      emittedText += pending;
      yield { type: "delta", text: pending };
      pending = "";
      return;
    }
  };
  try {
    for (;; ) {
      const step = await iterator.next();
      if (step.done) {
        yield* processPending(true);
        return;
      }
      const event = step.value;
      if (event.type === "reasoning" || event.type === "keepalive") {
        yield event;
        continue;
      }
      if (event.type === "delta" && event.fallback === true) {
        yield* processPending(true);
        // 旧版推理副本不得进入正文、工具嗅探或停止序列匹配。
        yield { type: "error", error: missingFinalReply() };
        return;
      }
      if (event.type === "delta") {
        pending += event.text;
        yield* processPending(false);
        continue;
      }
      if (event.type === "final") {
        const suffix = finalSuffix(emittedText + pending, event.text);
        if (suffix) {
          pending += suffix;
          yield* processPending(false);
        }
        continue;
      }
      if (event.type === "done" || event.type === "error" || event.type === "failed" || event.type === "tool") {
        yield* processPending(true);
        if (event.type === "done" && !emittedText.trim()) {
          yield { type: "error", error: missingFinalReply() };
          return;
        }
        yield event;
        continue;
      }
      yield event;
    }
  } finally {
    await closeQuietly(iterator);
  }
}

export function stripMessageUserEnvelopes(text) {
  let pending = String(text ?? "");
  let output = "";
  let emittedText = "";
  let messageUserSeen = false;
  let buffering = false;
  for (;; ) {
    if (!pending)
      break;
    if (buffering) {
      const end = objectEnd(pending);
      if (end < 0) {
        output += pending;
        emittedText += pending;
        pending = "";
        break;
      }
      const objectText = pending.slice(0, end);
      pending = pending.slice(end);
      buffering = false;
      const extracted = messageUserText(tryJson(objectText));
      if (extracted !== null) {
        if (!messageUserSeen && extracted) {
          messageUserSeen = true;
          const suffix = finalSuffix(emittedText, extracted);
          if (suffix) {
            output += suffix;
            emittedText += suffix;
          }
        }
      } else {
        output += objectText;
        emittedText += objectText;
      }
      continue;
    }
    const match = ENVELOPE_START.exec(pending);
    if (match) {
      if (match.index > 0) {
        const before = pending.slice(0, match.index);
        output += before;
        emittedText += before;
      }
      pending = pending.slice(match.index);
      buffering = true;
      continue;
    }
    output += pending;
    emittedText += pending;
    pending = "";
  }
  return output;
}

export const HISTORY_TRUNCATION_PREFIX = "（提示：对话历史较长，已省略较早的部分上下文；如需引用早期细节，请补充说明。）\n\n";

// 只去掉 assistant 开头的一次展示前缀。纯工具回复回传时，客户端可能已去掉末尾空行。
function stripHistoryNotice(text) {
  if (text.startsWith(HISTORY_TRUNCATION_PREFIX)) return text.slice(HISTORY_TRUNCATION_PREFIX.length);
  return text === HISTORY_TRUNCATION_PREFIX.trimEnd() ? "" : text;
}

export function sanitizeMessageUserMessages(messages) {
  if (!Array.isArray(messages))
    return messages;
  let changed = false;
  const out = messages.map((message) => {
    if (!message || typeof message !== "object" || Array.isArray(message) || message.role !== "assistant")
      return message;
    const content = message.content;
    if (typeof content === "string") {
      const cleaned = stripMessageUserEnvelopes(stripHistoryNotice(content));
      if (cleaned === content)
        return message;
      changed = true;
      return { ...message, content: cleaned };
    }
    if (Array.isArray(content)) {
      let partChanged = false;
      const parts = content.map((part, index) => {
        if (!part || typeof part !== "object" || Array.isArray(part))
          return part;
        if (part.type !== "text" && part.type !== "input_text" && part.type !== "output_text")
          return part;
        if (typeof part.text !== "string")
          return part;
        const cleaned = stripMessageUserEnvelopes(index === 0 ? stripHistoryNotice(part.text) : part.text);
        if (cleaned === part.text)
          return part;
        partChanged = true;
        return { ...part, text: cleaned };
      });
      if (!partChanged)
        return message;
      changed = true;
      // 客户端可把提示单独分段。保留空段会让 textOfContent 多拼一个换行。
      const separate = parts.length > 1 && parts[0]?.text === "" && content[0]?.text
        && stripHistoryNotice(content[0].text) === "";
      return { ...message, content: separate ? parts.slice(1) : parts };
    }
    return message;
  });
  return changed ? out : messages;
}

async function closeQuietly(iterator) {
  try {
    await iterator.return?.(undefined);
  } catch {}
}
async function* replay(buffered, iterator) {
  try {
    for (const event of buffered)
      yield event;
    for (;; ) {
      const step = await iterator.next();
      if (step.done)
        return;
      yield step.value;
    }
  } finally {
    try {
      await iterator.return?.(undefined);
    } catch {}
  }
}
