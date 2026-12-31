const PATTERNS = [
  [/capydc_[A-Za-z0-9_-]{6,}/gu, "capydc_…"],
  [/capyd_[A-Za-z0-9_-]{6,}/gu, "capyd_…"],
  [/capy_[A-Za-z0-9_-]{6,}/gu, "capy_…"],
  [/(authorization\s*[:=]\s*bearer\s+)[^\s"',}]+/giu, "$1[redacted]"],
  [/\b(bearer\s+)[A-Za-z0-9._~+\/=-]{8,}/giu, "$1[redacted]"],
  [/(authorization\s*[:=]\s*)(?:basic|digest|negotiate|ntlm)\s+[^\s"',}]+/giu, "$1[redacted]"],
  [
    /(["']?(?:sid|sessionId|session_id|session|token|id_token|access_token|refresh_token|api[_-]?key|x-api-key|secret|password|authorization|(?:set-)?cookie)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/giu,
    (_match, key, quoted) => key + quoted[0] + "[redacted]" + quoted[0]
  ],
  [/(authorization\s*[:=]\s*)(?!bearer\b)[^\r\n"',}]+/giu, "$1[redacted]"],
  [/(cookie\s*[:=]\s*)[^"',}\n]+/giu, "$1[redacted]"],
  [/__client=[^;,\s"']+/gu, "__client=[redacted]"],
  [/__session(?:_[A-Za-z0-9]+)?=[^;,\s"']+/gu, "__session=[redacted]"],
  [/\bsess_[A-Za-z0-9_-]{6,}/giu, "sess_…"],
  [/\bsk-[A-Za-z0-9_-]{8,}/gu, "sk-…"],
  [/\bghp_[A-Za-z0-9]{10,}/gu, "ghp_…"],
  [/\bAIza[A-Za-z0-9_-]{10,}/gu, "AIza…"],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}/gu, "gh*_…"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s?#@]+@/giu, "$1[redacted]@"],
  [
    /(^|[?&;,{\[\s"])((?:sid|sessionId|session_id|session|session_token|access_token|refresh_token|id_token|token|api_key|apikey|secret|password)\s*[:=]\s*)[^&;,\s"'}#]+/giu,
    "$1$2[redacted]"
  ],
  [
    /([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|Signature|AWSAccessKeyId)=)[^&\s"']+/giu,
    "$1[redacted]"
  ],
  [/((?:x-api-key|api-key|x-auth-token|x-access-token)\s*[:=]\s*)[^\s"',}]+/giu, "$1[redacted]"],
  [/\b((?:AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|DEEPSEEK_API_KEY|EXA_API_KEY|TAVILY_API_KEY|MAGPIE_[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))\s*[:=]\s*)[^\s"'`;,}]+/gu, "$1[redacted]"],
  [/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"']+/giu, "$1[user]"],
  [/(?<![\w.%+-])[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/giu, "[email]"],
  [/(?<!\d)1[3-9]\d{9}(?!\d)/gu, "[phone]"],
  [/\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/gu, "[private-ip]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, "[jwt]"]
];
const SECRET_KEY = /(?:^|[-_.])(?:password|passphrase|secret|token|credential|credentials|authorization|cookie|session|sid|api[-_]?key|private[-_]?key|signature|bearer|jwt|client-?secret)(?:$|[-_.])/u;
const MAX_LENGTH = 512;
function asText(value) {
  try {
    return String(value);
  } catch {
    return "[unreadable]";
  }
}
export function truncate(value) {
  const text = asText(value ?? "");
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…[len=${text.length}]` : text;
}
export function isSecretKey(key) {
  const normalized = asText(key ?? "").replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase();
  if (!normalized)
    return false;
  return SECRET_KEY.test(normalized);
}
export function redact(value) {
  let text = asText(value);
  if (!text)
    return text;
  for (const [pattern, replacement] of PATTERNS)
    text = text.replace(pattern, replacement);
  return text;
}
const MAX_DEPTH = 4;
// 日志只读取数据属性。通过 fromEntries 保留同名自有键，避免触发原型 setter。
function dataProperty(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : "[unreadable]";
}
function redactEntries(value, depth) {
  const entries = value instanceof Map
    ? Map.prototype.entries.call(value)
    : Object.keys(value).map((key) => [key, dataProperty(value, key)]);
  const result = [];
  for (const [key, item] of entries) {
    const name = asText(key);
    result.push([redact(name), isSecretKey(name) ? "[redacted]" : redactValue(item, depth)]);
  }
  return Object.fromEntries(result);
}
function redactValue(value, depth) {
  try {
    if (value == null || typeof value === "number" || typeof value === "boolean")
      return value;
    if (typeof value !== "object")
      return truncate(redact(value));
    if (value instanceof Error)
      return truncate(redact(dataProperty(value, "message")));
    if (depth >= MAX_DEPTH)
      return "[depth-limit]";
    if (Array.isArray(value))
      return Array.from({ length: value.length }, (_, i) => redactValue(dataProperty(value, i), depth + 1));
    if (value instanceof Set)
      return Array.from(Set.prototype.values.call(value), (item) => redactValue(item, depth + 1));
    return redactEntries(value, depth + 1);
  } catch {
    return "[unreadable]";
  }
}
export function redactFields(fields) {
  if (!fields)
    return;
  try {
    return redactEntries(fields, 0);
  } catch {
    return {};
  }
}
