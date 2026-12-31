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

// 流式片段和完整 tool-call 只交付 final 状态下的非空文本。
export function finalMessageText(input) {
  return input?.state === "final" && typeof input.text === "string" ? input.text : "";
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
