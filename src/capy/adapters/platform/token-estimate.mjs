export function estimateTokens(text) {
  if (typeof text !== "string" || !text)
    return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (isCjk(ch))
      cjk += 1;
    else
      other += 1;
  }
  return cjk + Math.ceil(other / 4);
}
export function isCjk(ch) {
  if (typeof ch !== "string")
    return false;
  const code = ch.codePointAt(0) ?? 0;
  return code >= 11904 && code <= 40959 || code >= 63744 && code <= 64255 || code >= 131072 && code <= 195103 || code >= 12352 && code <= 12543 || code >= 44032 && code <= 55215;
}
export const IMAGE_TOKENS = 85;
const PDF_BYTES_PER_CHUNK = 1e5;
const PDF_TOKENS_PER_CHUNK = 100;
// 只读取消息协议中已知的字段，不递归遍历或隐式序列化调用方对象。
function field(value, key) {
  try {
    return value?.[key];
  } catch {
    return undefined;
  }
}
function* items(value) {
  try {
    if (!Array.isArray(value))
      return;
    const length = value.length;
    for (let i = 0; i < length; i++)
      yield field(value, i);
  } catch {} // 已撤销的 Proxy 等无法读取的数组。
}
function stringField(value, key) {
  const text = field(value, key);
  return typeof text === "string" ? text : "";
}
export function estimateTokensOfMessages(messages) {
  let tokens = 0;
  for (const message of items(messages)) {
    const content = field(message, "content");
    let text = typeof content === "string" ? content : "";
    for (const part of items(content)) {
      const type = field(part, "type");
      if (type === "text" || type === "input_text" || type === "output_text")
        text += stringField(part, "text");
      else if (type === "image_url" || type === "input_image" || type === "image")
        tokens += IMAGE_TOKENS;
      else if (type === "file" || type === "input_file")
        tokens += pdfTokens(part);
    }
    for (const call of items(field(message, "toolCalls")))
      text += stringField(call, "name") + stringField(call, "arguments");
    tokens += estimateTokens(text);
  }
  return tokens;
}
function pdfTokens(part) {
  const mediaType = stringField(part, "mediaType").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/pdf")
    return 0;
  const data = stringField(part, "data");
  if (!data)
    return 0;
  const payload = data.startsWith("data:") ? data.split(",", 2)[1] ?? "" : data;
  const compact = payload.replace(/\s/gu, "");
  if (!compact)
    return 0;
  const bytes = Math.floor(compact.length * 3 / 4);
  if (bytes <= 0)
    return 0;
  return Math.ceil(bytes / PDF_BYTES_PER_CHUNK) * PDF_TOKENS_PER_CHUNK;
}
