import { CapyError, isAdsNotLoadedMessage, mapUpstream, adsNotLoadedError } from "../../domain/errors.mjs";
import { tokenCount } from "../../domain/context-usage.mjs";

export function jwtExpMs(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length < 2)
    return 0;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const exp = Number(payload?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function providerClassification(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "";
  return typeof record.classification === "string" ? record.classification.trim().toLowerCase() : "";
}

export function mapProviderError(event) {
  const record = event && typeof event === "object" ? event : {};
  const classification = providerClassification(record) || providerClassification(record.error);
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.message === "string" && record.message.trim()
    ? record.message.trim()
    : "Capy 实时流返回错误";
  if (classification === "ad-required" || isAdsNotLoadedMessage(message))
    return adsNotLoadedError();
  let status;
  try {
    status = Number(record.status);
  } catch {
    // 畸形对象可能无法转成数字，按缺失状态码处理。
    status = NaN;
  }
  const body = { _tag: code, code, message };
  let mapped;
  if (Number.isFinite(status) && status >= 400 && status <= 599)
    mapped = mapUpstream(status, body, message);
  else if (/rate/iu.test(code))
    mapped = mapUpstream(429, body, message);
  else if (/auth|unauthor/iu.test(code))
    mapped = mapUpstream(401, body, message);
  else if (/forbidden/iu.test(code))
    mapped = mapUpstream(403, body, message);
  else if (/quota|credit/iu.test(code))
    mapped = mapUpstream(402, body, message);
  else if (/model/iu.test(code))
    mapped = mapUpstream(404, body, message);
  else
    mapped = new CapyError("upstream_error", message, { status: 502, detail: code });
  if (record.retryable === true && !mapped.retryable)
    return new CapyError(mapped.kind, mapped.message, { status: mapped.status, retryable: true, detail: mapped.detail });
  return mapped;
}

export function decodeMessage(data) {
  if (typeof data === "string")
    return data;
  if (data instanceof ArrayBuffer)
    return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data))
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return "";
}

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseRealtimeFrame(data) {
  return parseJsonObject(decodeMessage(data));
}

// 事件列表与实时流共用白名单。压缩摘要可能包含完整对话，不能透传原始对象。
export function compactMetadata(record) {
  const payload = record?.payload;
  const throughEventId = payload?.throughEventId ?? record?.throughEventId;
  const triggeredBy = payload?.triggeredBy ?? record?.triggeredBy;
  const tokensBefore = tokenCount(payload?.tokensBefore ?? record?.tokensBefore);
  return {
    ...typeof throughEventId === "string" && throughEventId ? { throughEventId } : {},
    ...["auto", "manual", "user", "system"].includes(triggeredBy) ? { triggeredBy } : {},
    ...tokensBefore !== undefined ? { tokensBefore } : {},
  };
}

export function realtimeCompaction(frame, jamId) {
  const compact = value => value === "compact" || value === "compaction";
  const delta = frame.type === "delta" ? frame.delta : undefined;
  for (const record of [frame, frame.event, frame.payload, delta, delta?.event, delta?.payload]) {
    if (!record || typeof record !== "object") continue;
    if (!compact(record.kind) && !compact(record.type) && !compact(record.event)) continue;
    // 区分非压缩帧与应丢弃的未提交压缩帧，后者也不能再送进文本解析。
    const state = record.state ?? record.payload?.state ?? delta?.state ?? frame.state;
    if ((record.jamId != null && record.jamId !== jamId) || (delta?.jamId != null && delta.jamId !== jamId)
      || (state != null && state !== "committed"))
      return null;
    return { type: "compact", ...compactMetadata(record) };
  }
}

export function messageUserInput(value) {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value;
  if (typeof value !== "string" || !value.trim())
    return null;
  return parseJsonObject(value);
}

// 只提取文本。交付方还需先解析完整参数，再核对 files 和结果。
export function finalMessageText(input) {
  return input?.state === "final" && typeof input.text === "string" ? input.text : "";
}

// 关联只接受不冲突的非空编号。缺号的纯文字仍可解析，但不能用缺号结果确认附件。
export function messageCallId(event) {
  const ids = [event?.id, event?.toolCallId, event?.callId].filter(id => id !== undefined);
  return ids.length && ids.every(id => typeof id === "string" && id.trim() && id === ids[0]) ? ids[0] : "";
}

const SUCCESS = /^(?:ok|success|succeeded|delivered|sent|done|completed)$/iu;
const FAILURE = /^(?:failed|failure|error(?:-text|-json)?|refused|rejected|denied|cancelled|canceled|aborted)(?:$|[\s:])/iu;

// 官方 ToolResult 用联合类型表示成功。json 允许任意 JSON 值，包括 null。
function isSuccessResult({ type, value }) {
  return (type === "text" && typeof value === "string")
    || (type === "json" && value !== undefined)
    || (type === "content" && Array.isArray(value));
}

// 不从任意非空输出推断成功。外层和嵌套结果有冲突时，显式失败优先。
function resultState(value, depth = 0) {
  if (depth > 6) return;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "false" || FAILURE.test(text)) return false;
    if (SUCCESS.test(text)) return true;
    if (text.startsWith("{")) return resultState(parseJsonObject(text), depth + 1);
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const flags = [value.success, value.ok, value.delivered];
  const states = [value.status, value.state, value.type, value.kind].filter(s => typeof s === "string");
  if (value.isError === true || value.error || flags.includes(false) || states.some(s => FAILURE.test(s.trim())))
    return false;
  let success = isSuccessResult(value) || value.isError === false || flags.includes(true) || states.some(s => SUCCESS.test(s.trim()));
  for (const key of ["result", "output", "structured", "content", "value"]) {
    const nested = value[key];
    if (nested == null) continue;
    // content 中任一项可报告失败，空列表或普通内容本身不提供交付证明。
    if (Array.isArray(nested)) {
      if (nested.some(item => resultState(item, depth + 1) === false)) return false;
      continue;
    }
    const state = resultState(nested, depth + 1);
    if (state === false) return false;
    // 未知或畸形的联合类型不能仅凭 value 中的 "ok" 等字样变成成功。
    if (state === true && key !== "content" && !(key === "value" && value.type !== undefined)) success = true;
  }
  if (success) return true;
}

export function messageUserResult(event) {
  if (event?.type !== "tool-result" && event?.type !== "tool-error") return null;
  const id = messageCallId(event);
  if (!id || (event.name ?? event.toolName) !== "message_user"
    || (event.toolName !== undefined && event.toolName !== "message_user")) return null;
  const success = event.type === "tool-error" ? false : resultState(event);
  return { id, success };
}

// 每条订阅单独持有参数和候选。只有交给 emit 的文字才参与空答复、压缩与回合快照。
export function createMessageDelivery(emit, logger) {
  const inputs = new Map();
  const pending = new Map();
  // 已结算的编号只保留结论，不能被迟到、缺失 files 的回声重新激活。
  const resolved = new Map();
  let closed = false;
  let emittedText = "";
  let segmentStart = 0;
  let finalMessageSeen = false;

  function observe(action, reason, candidate, resultType) {
    try {
      logger?.event?.("message_user_delivery", {
        action, reason, fileCount: candidate.fileCount, textLength: candidate.text.length,
        ...resultType ? { resultType } : {},
      });
    } catch {} // 观测失败不影响交付。
  }
  function resolve(id, status) {
    inputs.delete(id);
    pending.delete(id);
    if (id) resolved.set(id, status);
  }
  function discard(reason) {
    for (const [id, candidate] of pending) {
      resolve(id, "discarded");
      observe("discard", reason, candidate);
    }
    // 尚未闭合的参数没有形成候选，下一次生成可以重新使用其编号。
    inputs.clear();
  }
  function emitDelta(text) {
    if (closed || !text || finalMessageSeen) return;
    emittedText += text;
    emit(text);
  }
  function commit(candidate, reason, resultType) {
    // 同一段普通正文已流出时只补后缀。工具之前的进度不属于新答复的前缀。
    let segment = candidate.text.startsWith(emittedText) ? emittedText : emittedText.slice(segmentStart);
    // 确认成功后，调用前独立的进度不应挡住正文。调用后流出的答复仍只补后缀。
    if (reason === "confirmed" && !candidate.text.startsWith(segment))
      segment = emittedText.slice(Math.max(segmentStart, candidate.start));
    if (closed || finalMessageSeen || (segment.trim() && !candidate.text.startsWith(segment))) {
      observe("discard", "alternative_text", candidate, resultType);
      return;
    }
    emitDelta(candidate.text.startsWith(segment) ? candidate.text.slice(segment.length) : candidate.text);
    finalMessageSeen = true;
    observe(reason === "unconfirmed_text" ? "fallback" : "commit", reason, candidate, resultType);
    discard("superseded");
    return true;
  }
  function accept(id, input) {
    if (closed || finalMessageSeen || resolved.has(id)) return;
    const text = finalMessageText(input);
    const prior = pending.get(id);
    if (!text.trim() || (input.files !== undefined && !Array.isArray(input.files))) {
      // 完整调用撤销了流式候选，例如最终状态变为 working。
      if (input && prior) {
        resolve(id, "discarded");
        observe("discard", "invalidated", prior);
      }
      return;
    }
    const candidate = { text, fileCount: input.files?.length ?? 0, start: prior?.start ?? emittedText.length };
    if (candidate.fileCount) {
      if (!prior) observe("pending", "files", candidate);
      pending.set(id, candidate);
    } else if (!prior) {
      // 已见 files 的调用不能被省略 files 的回声降级为快速路径。
      resolve(id, "text_only");
      commit(candidate, "text_only");
    }
  }
  return {
    get hasText() { return Boolean(emittedText.trim()); },
    get final() { return finalMessageSeen; },
    get awaiting() { return pending.size > 0; },
    emitDelta,
    discard,
    status(id) { return pending.has(id) ? "pending" : resolved.get(id); },
    close() {
      closed = true;
      discard("closed");
    },
    boundary(reason) {
      discard(reason);
      segmentStart = emittedText.length;
      finalMessageSeen = false;
    },
    input(event) {
      const id = messageCallId(event);
      if (event.name !== "message_user" && !(event.name === undefined && (inputs.has(id) || resolved.has(id)))) return;
      if (closed || finalMessageSeen || resolved.has(id)) return "ignored";
      if (event.type === "tool-input-start") {
        inputs.set(id, "");
      } else if (event.type === "tool-input-delta") {
        if (typeof event.text !== "string") return "ignored";
        const raw = (inputs.get(id) ?? "") + event.text;
        inputs.set(id, raw);
        // text 后仍可追加 files，必须等整个 JSON 对象闭合。
        if (event.text.trimEnd().endsWith("}")) accept(id, messageUserInput(raw));
      } else {
        inputs.delete(id);
        accept(id, messageUserInput(event.input));
      }
      return "accepted";
    },
    result(event) {
      const result = messageUserResult(event);
      if (closed || !result || resolved.has(result.id)) return;
      const { id, success } = result;
      const candidate = pending.get(id);
      if (!candidate && !inputs.has(id)) return;
      if (success === undefined || (!candidate && success)) return;
      resolve(id, success ? "confirmed" : "discarded");
      if (success) return commit(candidate, "confirmed", event.type);
      if (candidate) {
        // 失败调用前的进度不遮挡改答，调用后已流出的文字仍参与后缀核对。
        segmentStart = Math.max(segmentStart, candidate.start);
        observe("discard", "failed", candidate, event.type);
      }
    },
    finish(hasTool) {
      // 仅保留孤立候选的文字，不能据此确认附件送达。
      if (pending.size === 1 && !this.hasText && !hasTool) {
        const [[id, candidate]] = pending;
        resolve(id, "discarded");
        commit(candidate, "unconfirmed_text");
      } else {
        discard(hasTool ? "alternative_tool" : this.hasText ? "alternative_text" : "ambiguous");
      }
    },
  };
}

export function partialStringField(raw, key) {
  return partialStringFields(raw)[key];
}

export function partialStringFields(raw) {
  const text = String(raw ?? "").trimStart();
  const fields = {};
  if (!text.startsWith("{"))
    return fields;
  let pos = 1;
  const skipWs = () => {
    while (pos < text.length && /\s/u.test(text[pos]))
      pos += 1;
  };
  const readString = () => {
    if (text[pos] !== '"')
      return undefined;
    pos += 1;
    let out = "";
    const escapes = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
    while (pos < text.length) {
      const ch = text[pos];
      if (ch === '"') {
        pos += 1;
        return out;
      }
      if (ch === "\\") {
        if (pos + 1 >= text.length)
          return undefined;
        const esc = text[pos + 1];
        if (esc in escapes) {
          out += escapes[esc];
          pos += 2;
          continue;
        }
        if (esc === "u") {
          if (pos + 6 > text.length)
            return undefined;
          const hex = text.slice(pos + 2, pos + 6);
          if (!/^[0-9a-fA-F]{4}$/u.test(hex))
            return undefined;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          pos += 6;
          continue;
        }
        return undefined;
      }
      out += ch;
      pos += 1;
    }
    return undefined;
  };
  for (;; ) {
    skipWs();
    if (pos >= text.length || text[pos] === "}")
      break;
    if (text[pos] !== '"')
      break;
    const key = readString();
    if (key === undefined)
      break;
    skipWs();
    if (text[pos] !== ":")
      break;
    pos += 1;
    skipWs();
    if (text[pos] === '"') {
      const value = readString();
      if (value === undefined)
        break;
      fields[key] = value;
    } else {
      let depth = 0;
      while (pos < text.length) {
        const ch = text[pos];
        if (ch === '"') {
          if (readString() === undefined)
            return fields;
          continue;
        }
        if (ch === "{" || ch === "[")
          depth += 1;
        else if (ch === "}" || ch === "]") {
          if (depth === 0)
            break;
          depth -= 1;
        } else if (ch === "," && depth === 0)
          break;
        pos += 1;
      }
    }
    skipWs();
    if (text[pos] === ",") {
      pos += 1;
      continue;
    }
    break;
  }
  return fields;
}

export function usageFromRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const num = (...keys) => {
    for (const k of keys) {
      const v = tokenCount(raw[k]);
      if (v !== undefined)
        return v;
    }
    return undefined;
  };
  const inputTokens = num("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
  const outputTokens = num("outputTokens", "output_tokens", "completionTokens", "completion_tokens");
  const cacheReadTokens = num("cacheReadTokens", "cacheReadInputTokens", "cache_read_tokens", "cachedTokens");
  const cacheWriteTokens = num("cacheWriteTokens", "cacheWriteInputTokens", "cache_creation_input_tokens", "cacheCreationInputTokens", "cache_write_tokens", "cacheWrite");
  const reasoningTokens = num("reasoningTokens", "reasoning_tokens");
  if (inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined
    && cacheWriteTokens === undefined && reasoningTokens === undefined)
    return null;
  return {
    ...inputTokens !== undefined ? { inputTokens } : {},
    ...outputTokens !== undefined ? { outputTokens } : {},
    ...cacheReadTokens !== undefined ? { cacheReadTokens } : {},
    ...cacheWriteTokens !== undefined ? { cacheWriteTokens } : {},
    ...reasoningTokens !== undefined ? { reasoningTokens } : {}
  };
}

// 步骤计数立即交付，避免工具先返回或缺少 finish 时丢失用量。合计只补本次生成
// 尚未交付的字段或差额。输入和缓存读取是快照，不能拿合计覆盖最近一次有效读数。
export function generationUsage() {
  let steps = 0;
  const seen = {};
  const sums = {};
  return {
    step(usage) {
      steps++;
      for (const [key, value] of Object.entries(usage ?? {})) {
        seen[key] = (seen[key] ?? 0) + 1;
        sums[key] = (sums[key] ?? 0) + value;
      }
      return usage;
    },
    supplement(total) {
      const missing = {};
      for (const [key, value] of Object.entries(total ?? {})) {
        if (!seen[key]) {
          missing[key] = value;
        } else if (key !== "inputTokens" && key !== "cacheReadTokens" && seen[key] < steps && value > sums[key]) {
          missing[key] = value - sums[key];
        }
      }
      return Object.keys(missing).length ? missing : null;
    },
  };
}
