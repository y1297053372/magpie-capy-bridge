import { CapyError } from "../domain/errors.mjs";
const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const LINE_BREAK = /\r\n|\r|\n/u;
const RETRY_DIGITS = /^\d+$/u;
const utf8 = new TextEncoder;
export function encodeSseKeepalive() {
  return ": keepalive\n\n";
}
function byteLength(text) {
  return utf8.encode(text).length;
}
export class SseParser {
  buffer = "";
  bufferBytes = 0;
  maxBufferBytes;
  #lastChar;
  constructor(options = {}) {
    this.maxBufferBytes = Math.max(1024, options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES);
  }
  #append(text) {
    if (!text)
      return;
    // 单独编码两个代理项占 6 字节，拼回原字符只占 4 字节。
    const pair = /[\uD800-\uDBFF]/u.test(this.#lastChar) && /^[\uDC00-\uDFFF]/u.test(text);
    const remaining = this.maxBufferBytes - this.bufferBytes;
    const bytes = text.length > remaining ? text.length : byteLength(text) - (pair ? 2 : 0);
    if (bytes > remaining) {
      this.#reset();
      const limit = this.maxBufferBytes % (1024 * 1024) === 0
        ? `${this.maxBufferBytes / (1024 * 1024)} MB` : `${this.maxBufferBytes} 字节`;
      throw new CapyError("upstream_unavailable", `SSE 帧超过 ${limit} 上限，上游可能不是事件流`);
    }
    this.buffer += text;
    this.bufferBytes += bytes;
  }
  #reset() {
    this.buffer = "";
    this.bufferBytes = 0;
    this.#lastChar = undefined;
  }
  feed(chunk) {
    if (!chunk)
      return [];
    if (this.#lastChar === undefined && chunk.startsWith("\uFEFF"))
      chunk = chunk.slice(1);
    const frames = [];
    const breaks = /\r\n?|\n/gu;
    let start = 0;
    // 前片的 CR 已完成换行。若它还结束了帧，则接下来的 LF 也属于上一帧。
    if (this.#lastChar === "\r" && chunk.startsWith("\n")) {
      breaks.lastIndex = 1;
      if (!this.buffer)
        start = 1;
    }
    let lineStart = !this.buffer || this.#lastChar === "\r" || this.#lastChar === "\n" ? breaks.lastIndex : -1;
    for (let match; (match = breaks.exec(chunk)); ) {
      if (match.index === lineStart) {
        // 只限制当前帧，空行分隔符和下一帧不计入其缓冲。
        this.#append(chunk.slice(start, match.index));
        const frame = parseFrame(this.buffer);
        this.#reset();
        if (frame)
          frames.push(frame);
        start = breaks.lastIndex;
      }
      lineStart = breaks.lastIndex;
    }
    this.#append(chunk.slice(start));
    this.#lastChar = chunk.at(-1) ?? "";
    return frames;
  }
  end() {
    const raw = this.buffer;
    this.#reset();
    const frame = raw.trim() ? parseFrame(raw) : null;
    return frame ? [frame] : [];
  }
}
function parseFrame(raw) {
  let event = "";
  let data = null;
  let id = "";
  let retry;
  for (const line of raw.split(LINE_BREAK)) {
    if (!line || line.startsWith(":"))
      continue;
    const colon = line.indexOf(":");
    const field = colon >= 0 ? line.slice(0, colon) : line;
    const value = colon >= 0 ? line.slice(colon + 1).replace(/^ /u, "") : "";
    if (field === "event")
      event = value;
    else if (field === "data")
      data = data === null ? value : `${data}
${value}`;
    else if (field === "id" && !value.includes("\0"))
      id = value;
    else if (field === "retry") {
      const text = value.trim();
      if (RETRY_DIGITS.test(text)) {
        const n = Number(text);
        if (Number.isFinite(n) && n >= 0)
          retry = n;
      }
    }
  }
  if (!event && data === null && retry === undefined)
    return null;
  return {
    event,
    data: data ?? "",
    ...id ? { id } : {},
    ...retry === undefined ? {} : { retry }
  };
}
export async function* decodeSseStream(source) {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const parser = new SseParser;
  for await (const chunk of source) {
    for (const frame of parser.feed(decoder.decode(chunk, { stream: true }))) {
      yield frame;
    }
  }
  const tail = decoder.decode();
  for (const frame of parser.feed(tail))
    yield frame;
  for (const frame of parser.end())
    yield frame;
}
