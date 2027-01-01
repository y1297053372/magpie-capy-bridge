import { CapyError } from "../domain/errors.mjs";
import { isCjk } from "../adapters/platform/token-estimate.mjs";

const MAX_STOP_SEQUENCES = 16;
const MAX_STOP_LENGTH = 256;
const TRAILING_HIGH_SURROGATE = /[\uD800-\uDBFF]$/u;

function invalid(message) {
  return new CapyError("invalid_request", message);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const SAMPLING_PARAMETERS = [
  { name: "temperature", min: 0, max: 2, defaultValue: 1 },
  { name: "top_p", min: 0, max: 1, defaultValue: 1 },
  { name: "presence_penalty", min: -2, max: 2, defaultValue: 0, chatOnly: true },
  { name: "frequency_penalty", min: -2, max: 2, defaultValue: 0, chatOnly: true },
];
const IGNORED_EVENT_INTERVAL_MS = 60_000;
const lastIgnoredEvent = new WeakMap();

// 上游无法调整采样。只对类型、范围均合法的非默认值应用兼容策略。
function samplingOverrides(record, responses, strict) {
  const overrides = [];
  for (const spec of SAMPLING_PARAMETERS) {
    const { name, min, max, defaultValue, chatOnly } = spec;
    const value = record[name];
    if ((responses && chatOnly) || value === undefined) continue;
    if (!Number.isFinite(value) || value < min || value > max)
      throw invalid(`${name} 必须是 [${min}, ${max}] 范围内的有限数字`);
    if (value !== defaultValue) overrides.push(spec);
  }
  if (strict && overrides.length) {
    const { name, defaultValue } = overrides[0];
    throw invalid(`Capy Agent 接口不支持自定义 ${name}（收到 ${record[name]}）；请去掉该参数或使用默认值 ${defaultValue}`);
  }
  return overrides.map(spec => spec.name);
}

function reportIgnoredParameters(logger, route, parameters) {
  if (!parameters.length || typeof logger?.event !== "function") return;
  const last = lastIgnoredEvent.get(logger) ?? new Map();
  lastIgnoredEvent.set(logger, last);
  const now = Date.now();
  for (const parameter of parameters) {
    const key = route + "/" + parameter;
    if (last.get(key) > now - IGNORED_EVENT_INTERVAL_MS) continue;
    last.set(key, now);
    try {
      logger.event("unsupported_parameter_ignored", { route, parameter, policy: "compat" });
    } catch {} // 诊断失败不能影响已通过校验的请求。
  }
}

function normalizeMaxTokens(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1)
    throw invalid(`${label} 必须是正整数且不超过 ${Number.MAX_SAFE_INTEGER}`);
  return number;
}

// 把请求体里原本会被丢弃的参数转成可执行/可拒绝的选项：
// - max_tokens / max_completion_tokens（Responses 为 max_output_tokens）：本地近似输出上限
// - stop：本地文本停止序列
// - response_format（Responses 为 text.format）：转成提示词约束（json_object / json_schema）
// - n > 1 / logprobs / top_logprobs / logit_bias / seed：明确 400 拒绝
// - temperature/top_p/penalties：兼容模式记录忽略项，严格模式拒绝非默认值
export function parseResponseOptions(body, options = {}) {
  const responses = options.responses === true;
  const record = isRecord(body) ? body : {};
  const result = { maxOutputTokens: undefined, stopSequences: [], responseFormat: undefined };

  if (record.n !== undefined && record.n !== null) {
    const n = Number(record.n);
    if (!Number.isInteger(n) || n < 1)
      throw invalid("n 必须是正整数");
    if (n !== 1)
      throw invalid(`本插件只支持 n=1（收到 n=${n}）；Capy Agent 一次只返回一个回复`);
  }
  if (record.logprobs !== undefined && record.logprobs !== null && record.logprobs !== false)
    throw invalid("Capy Agent 接口不支持 logprobs/top_logprobs");
  if (record.top_logprobs !== undefined && record.top_logprobs !== null)
    throw invalid("Capy Agent 接口不支持 logprobs/top_logprobs");
  if (record.logit_bias != null && (!isRecord(record.logit_bias) || Object.keys(record.logit_bias).length > 0))
    throw invalid("Capy Agent 接口不支持 logit_bias");
  if (record.seed !== undefined && record.seed !== null)
    throw invalid("Capy Agent 接口不支持 seed");

  const strict = options.strictParams === true || process.env.MAGPIE_CAPY_STRICT_PARAMS === "1";
  result.ignoredParameters = samplingOverrides(record, responses, strict);

  const maxKey = responses ? "max_output_tokens" : record.max_completion_tokens != null ? "max_completion_tokens" : "max_tokens";
  if (record[maxKey] != null)
    result.maxOutputTokens = normalizeMaxTokens(record[maxKey], maxKey);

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
      let schema;
      if (responses) {
        // Responses 标准格式直接在 text.format 下声明，兼容旧的 json_schema 包装。
        const format = rawFormat.json_schema === undefined ? rawFormat : rawFormat.json_schema;
        if (!isRecord(format) || typeof format.name !== "string" || !format.name.trim())
          throw invalid("text.format 的 json_schema 必须提供非空 name");
        if (format.strict != null && typeof format.strict !== "boolean")
          throw invalid("text.format 的 strict 必须是布尔值");
        schema = format.schema;
      } else {
        schema = rawFormat.json_schema?.schema ?? rawFormat.json_schema;
      }
      if (!isRecord(schema))
        throw invalid(responses ? "text.format 的 schema 必须是 JSON Schema 对象" : "response_format.json_schema.schema 必须是 JSON Schema 对象");
      result.responseFormat = { type: "json_schema", schema };
    } else {
      throw invalid(`不支持的 response_format.type: ${type || "(空)"}`);
    }
  }
  reportIgnoredParameters(options.logger, responses ? "responses" : "chat", result.ignoredParameters);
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

// 同时保留可能组成 stop 的后缀和片尾高代理项，等码点完整后再扣预算。
function pendingTailLength(text, sequences) {
  let held = TRAILING_HIGH_SURROGATE.test(text) ? 1 : 0;
  for (const sequence of sequences) {
    const start = Math.max(0, text.length - sequence.length + 1);
    for (let i = text.indexOf(sequence[0], start); i >= 0 && text.length - i > held; i = text.indexOf(sequence[0], i + 1)) {
      if (sequence.startsWith(text.slice(i))) {
        held = text.length - i;
        break;
      }
    }
  }
  return held;
}

// 与 estimateTokens 同一估算口径，跨分片积累四分之一 token，避免每片单独向上取整。
// 本地停止时关闭上游。推理、工具参数不计入正文预算，已到达的工具或错误优先交付。
export async function* applyResponseOptions(events, options) {
  const maxTokens = Number.isInteger(options?.maxOutputTokens) && options.maxOutputTokens > 0 ? options.maxOutputTokens : 0;
  const stops = Array.isArray(options?.stopSequences) ? options.stopSequences.filter(item => typeof item === "string" && item.length) : [];
  if (!maxTokens && stops.length === 0) {
    yield* events;
    return;
  }
  let remaining = maxTokens ? maxTokens * 4 : Infinity;
  let held = "";
  const take = (text) => {
    if (!maxTokens) return text;
    let end = 0;
    for (const ch of text) {
      const cost = isCjk(ch) ? 4 : 1;
      if (remaining < cost) {
        remaining = 0;
        break;
      }
      remaining -= cost;
      end += ch.length;
    }
    return text.slice(0, end);
  };
  for await (const event of events) {
    if (event.type === "delta" || event.type === "final") {
      const pending = held + String(event.text ?? "");
      const stop = earliestStopIndex(pending, stops);
      const end = stop >= 0 ? stop : pending.length - pendingTailLength(pending, stops);
      held = stop >= 0 ? "" : pending.slice(end);
      const text = take(pending.slice(0, end));
      if (text) yield { type: "delta", text };
      if (stop >= 0 || !remaining) {
        yield { type: "done", finishReason: stop >= 0 && text.length === end ? "stop" : "length" };
        return;
      }
      continue;
    }
    if (event.type === "tool" || event.type === "error" || event.type === "done") {
      const text = take(held.replace(TRAILING_HIGH_SURROGATE, ""));
      if (text) yield { type: "delta", text };
      yield event.type === "done" && !remaining ? { type: "done", finishReason: "length" } : event;
      return;
    }
    yield event;
  }
}
