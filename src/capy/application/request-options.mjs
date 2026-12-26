import { CapyError } from "../domain/errors.mjs";
import { estimateTokens } from "../adapters/platform/token-estimate.mjs";

const MAX_STOP_SEQUENCES = 16;
const MAX_STOP_LENGTH = 256;

function invalid(message) {
  return new CapyError("invalid_request", message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Capy Agent 接口没有采样参数；与其静默丢弃，不如把默认值视为无需处理、把非默认请求明确拒绝。
function rejectNonDefault(record, name, defaultValue) {
  if (record[name] === undefined || record[name] === null)
    return;
  const value = Number(record[name]);
  if (!Number.isFinite(value) || value !== defaultValue) {
    throw invalid(`Capy Agent 接口不支持自定义 ${name}（收到 ${String(record[name])}）；请去掉该参数或使用默认值 ${defaultValue}`);
  }
}

function normalizeMaxTokens(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 1)
    throw invalid(`${label} 必须是正整数`);
  return number;
}

// 把请求体里原本会被丢弃的参数转成可执行/可拒绝的选项：
// - max_tokens / max_completion_tokens（Responses 为 max_output_tokens）：本地近似输出上限
// - stop：本地文本停止序列
// - response_format（Responses 为 text.format）：转成提示词约束（json_object / json_schema）
// - n / logprobs / top_logprobs / logit_bias / seed / 非默认采样参数：明确 400 拒绝
// - temperature/top_p/penalties 默认值、user：接受为无操作
export function parseResponseOptions(body, options = {}) {
  const responses = options.responses === true;
  const record = isRecord(body) ? body : {};
  const result = { maxOutputTokens: undefined, stopSequences: [], responseFormat: undefined };

  if (!responses && record.n !== undefined && record.n !== null) {
    const n = Number(record.n);
    if (!Number.isInteger(n) || n < 1)
      throw invalid("n 必须是正整数");
    if (n !== 1)
      throw invalid(`本插件只支持 n=1（收到 n=${n}）；Capy Agent 一次只返回一个回复`);
  }
  if (!responses && record.logprobs !== undefined && record.logprobs !== null && record.logprobs !== false)
    throw invalid("Capy Agent 接口不支持 logprobs/top_logprobs");
  if (!responses && record.top_logprobs !== undefined && record.top_logprobs !== null)
    throw invalid("Capy Agent 接口不支持 logprobs/top_logprobs");
  if (!responses && isRecord(record.logit_bias) && Object.keys(record.logit_bias).length > 0)
    throw invalid("Capy Agent 接口不支持 logit_bias");
  if (!responses && record.seed !== undefined && record.seed !== null)
    throw invalid("Capy Agent 接口不支持 seed");

  rejectNonDefault(record, "temperature", 1);
  rejectNonDefault(record, "top_p", 1);
  if (!responses) {
    rejectNonDefault(record, "presence_penalty", 0);
    rejectNonDefault(record, "frequency_penalty", 0);
  }

  const rawMax = responses ? record.max_output_tokens : (record.max_completion_tokens ?? record.max_tokens);
  if (rawMax !== undefined && rawMax !== null)
    result.maxOutputTokens = normalizeMaxTokens(rawMax, responses ? "max_output_tokens" : "max_tokens");

  if (!responses && record.stop !== undefined && record.stop !== null) {
    const list = Array.isArray(record.stop) ? record.stop : [record.stop];
    if (list.length > MAX_STOP_SEQUENCES)
      throw invalid(`stop 最多支持 ${MAX_STOP_SEQUENCES} 个序列`);
    for (const item of list) {
      if (typeof item !== "string")
        throw invalid("stop 必须是字符串或字符串数组");
      if (item.length > MAX_STOP_LENGTH)
        throw invalid(`单个 stop 序列长度不能超过 ${MAX_STOP_LENGTH}`);
    }
    result.stopSequences = list.filter((item) => item.length > 0);
  }

  const rawFormat = responses
    ? (isRecord(record.text) ? record.text.format : undefined)
    : record.response_format;
  if (rawFormat !== undefined && rawFormat !== null) {
    if (!isRecord(rawFormat))
      throw invalid("response_format 必须是对象");
    const type = String(rawFormat.type ?? "");
    if (type === "text") {
      // 默认文本输出，无需额外处理
    } else if (type === "json_object") {
      result.responseFormat = { type: "json_object" };
    } else if (type === "json_schema") {
      const schema = rawFormat.json_schema?.schema ?? rawFormat.json_schema;
      if (!isRecord(schema))
        throw invalid("response_format.json_schema.schema 必须是 JSON Schema 对象");
      result.responseFormat = { type: "json_schema", schema };
    } else {
      throw invalid(`不支持的 response_format.type: ${type || "(空)"}`);
    }
  }
  return result;
}

export function responseFormatDirective(responseFormat) {
  if (!responseFormat || responseFormat.type === "text")
    return "";
  if (responseFormat.type === "json_object")
    return "本轮 response_format 要求只输出一个合法 JSON 对象；不要输出任何解释文字，也不要包在代码块里。";
  if (responseFormat.type === "json_schema")
    return `本轮 response_format 要求只输出一个符合以下 JSON Schema 的 JSON；不要输出任何解释文字，也不要包在代码块里：\n${JSON.stringify(responseFormat.schema)}`;
  return "";
}

function earliestStopIndex(text, sequences) {
  let best = -1;
  for (const sequence of sequences) {
    const index = text.indexOf(sequence);
    if (index >= 0 && (best < 0 || index < best))
      best = index;
  }
  return best;
}

function maxStopLength(sequences) {
  let max = 0;
  for (const sequence of sequences)
    max = Math.max(max, sequence.length);
  return max;
}

// 按 estimateTokens 的同一口径截取不超过 budget 个 token 的前缀。
function clampTextToTokens(text, budget) {
  if (budget <= 0 || !text)
    return "";
  let cjk = 0;
  let other = 0;
  let end = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isCjk = code >= 11904 && code <= 40959 || code >= 63744 && code <= 64255 || code >= 131072 && code <= 195103 || code >= 12352 && code <= 12543 || code >= 44032 && code <= 55215;
    if (isCjk)
      cjk += 1;
    else
      other += 1;
    if (cjk + Math.ceil(other / 4) > budget)
      break;
    end += ch.length;
  }
  return text.slice(0, end);
}

// 对文本事件应用 stop 序列与近似 max_tokens 上限；命中时产出带 finishReason 的合成 done
// 并关闭上游（触发线程中断）。工具事件与推理事件原样透传，不截断工具调用。
export async function* applyResponseOptions(events, options) {
  const maxTokens = Number.isInteger(options?.maxOutputTokens) && options.maxOutputTokens > 0 ? options.maxOutputTokens : 0;
  const stops = Array.isArray(options?.stopSequences) ? options.stopSequences.filter((item) => typeof item === "string" && item.length > 0) : [];
  if (!maxTokens && stops.length === 0) {
    yield* events;
    return;
  }
  const iterator = events[Symbol.asyncIterator]();
  const maxStop = maxStopLength(stops);
  let held = "";
  let emittedTokens = 0;
  const flushHeld = function* () {
    if (held) {
      const text = held;
      held = "";
      yield { type: "delta", text };
    }
  };
  try {
    for (;;) {
      const step = await iterator.next();
      if (step.done)
        return;
      const event = step.value;
      if (event.type === "delta" || event.type === "final") {
        const pending = held + String(event.text ?? "");
        held = "";
        let out = pending;
        let hitStop = false;
        if (stops.length > 0) {
          const hit = earliestStopIndex(pending, stops);
          if (hit >= 0) {
            out = pending.slice(0, hit);
            hitStop = true;
          } else {
            const keep = Math.max(0, maxStop - 1);
            if (pending.length > keep) {
              out = pending.slice(0, pending.length - keep);
              held = pending.slice(pending.length - keep);
            } else {
              out = "";
              held = pending;
            }
          }
        }
        if (maxTokens) {
          const budget = maxTokens - emittedTokens;
          out = clampTextToTokens(out, budget);
        }
        if (out) {
          emittedTokens += estimateTokens(out);
          yield event.type === "final" ? { type: "delta", text: out } : { ...event, text: out };
        }
        if (hitStop) {
          yield { type: "done", finishReason: "stop" };
          return;
        }
        if (maxTokens && emittedTokens >= maxTokens) {
          yield { type: "done", finishReason: "length" };
          return;
        }
        continue;
      }
      if (event.type === "tool" || event.type === "error" || event.type === "done") {
        yield* flushHeld();
        yield event;
        return;
      }
      yield event;
    }
  } finally {
    try {
      await iterator.return?.(undefined);
    } catch {}
  }
}
