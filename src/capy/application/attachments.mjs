import { createHash } from "node:crypto";
import { CapyError } from "../domain/errors.mjs";
import { isBlockedHostname } from "../domain/net.mjs";
import { UA } from "../adapters/capy/client-version.mjs";
import { TOOL_MEDIA_ECHO, imageReadReceipt, isToolImageEchoText, toolImageEchoCallId } from "../adapters/compat/client-messages.mjs";
export const ATTACHMENT_LIMITS = {
  maxFiles: 32,
  maxTotalBytes: 128 * 1024 * 1024,
  maxFileBytes: 262144000
};
const DATA_URL = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/u;
const BARE_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;
const MIME_EXTENSIONS = new Map([
  ["image/jpeg", "jpg"], ["image/png", "png"], ["image/gif", "gif"], ["image/webp", "webp"],
  ["application/pdf", "pdf"], ["application/json", "json"], ["application/zip", "zip"],
  ["text/plain", "txt"], ["text/csv", "csv"],
]);
function mediaTypeOf(value, fallback = "application/octet-stream") {
  const text = String(value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(text) ? text : fallback;
}
function safeName(name, mediaType, index) {
  const raw = String(name ?? "").split(/[\\/]/u).pop()?.replace(/[\u0000-\u001f<>:"|?*]/gu, "").trim() ?? "";
  const expected = MIME_EXTENSIONS.get(mediaType);
  let base = raw;
  if (expected) {
    const dot = raw.lastIndexOf(".");
    const extension = dot > 0 ? raw.slice(dot + 1).toLowerCase() : "";
    if (!extension || extension !== expected)
      base = `${dot > 0 ? raw.slice(0, dot) : raw}.${expected}`;
  }
  if (base)
    return Array.from(base).slice(0, 200).join("");
  const ext = expected || mediaType.split("/")[1]?.replace(/[^a-z0-9]/giu, "") || "bin";
  return `attachment-${index + 1}.${ext}`;
}
function limitsOf(partial) {
  if (!partial)
    return ATTACHMENT_LIMITS;
  return {
    maxFiles: partial.maxFiles ?? ATTACHMENT_LIMITS.maxFiles,
    maxTotalBytes: partial.maxTotalBytes ?? ATTACHMENT_LIMITS.maxTotalBytes,
    maxFileBytes: partial.maxFileBytes ?? ATTACHMENT_LIMITS.maxFileBytes
  };
}
function assertSize(bytes, name, limits) {
  if (bytes.length > limits.maxFileBytes) {
    throw new CapyError("invalid_request", `附件 ${name} 超过单文件上限（250 MB）`);
  }
}
function decodeDataUrl(value, fallbackType, limits) {
  const match = DATA_URL.exec(value);
  if (!match)
    return null;
  const mediaType = mediaTypeOf(match[1], fallbackType);
  if (match[1] && !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(match[1].trim()))
    throw new CapyError("invalid_request", "附件 data URL 的 MIME 类型无效");
  const raw = match[3] ?? "";
  let bytes;
  if (match[2]) {
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(raw) || raw.length % 4 !== 0) {
      throw new CapyError("invalid_request", "附件 data URL 的 base64 载荷无效");
    }
    bytes = Buffer.from(raw, "base64");
  } else {
    let decoded;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      throw new CapyError("invalid_request", "附件 data URL 的百分号转义无效");
    }
    bytes = Buffer.from(decoded, "utf8");
  }
  if (bytes.length === 0) {
    throw new CapyError("invalid_request", "附件 data URL 为空（0 字节）");
  }
  assertSize(bytes, "data URL", limits);
  return { mediaType, bytes };
}
function assertPublicUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new CapyError("invalid_request", "附件 URL 不是合法地址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CapyError("invalid_request", "附件只支持 http/https URL 或 data URL");
  }
  if (url.username || url.password) {
    throw new CapyError("invalid_request", "附件 URL 不允许携带用户名/密码");
  }
  if (isBlockedHostname(url.hostname)) {
    throw new CapyError("invalid_request", "附件 URL 指向本机/内网地址，已拒绝（SSRF）");
  }
  return url;
}
async function readCapped(response, name, limits, signal) {
  if (!response.body)
    return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      if (!value || value.length === 0)
        continue;
      total += value.length;
      if (total > limits.maxFileBytes) {
        await reader.cancel().catch(() => {
          return;
        });
        throw new CapyError("invalid_request", `附件 ${name} 超过单文件上限（250 MB）`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof CapyError)
      throw error;
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new CapyError("upstream_timeout", "下载远程附件超时", { cause: error });
    }
    if (signal?.aborted) {
      throw new CapyError("upstream_unavailable", "下载远程附件已取消", { cause: error });
    }
    throw new CapyError("upstream_unavailable", `下载远程附件失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
async function readRemote(fetchImpl, raw, name, signal, limits) {
  const url = assertPublicUrl(raw);
  let response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { accept: "image/*,application/pdf,*/*;q=0.8", "user-agent": UA },
      ...signal ? { signal } : {}
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new CapyError("upstream_timeout", "下载远程附件超时", { cause: error });
    }
    throw new CapyError("upstream_unavailable", `下载远程附件失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!response.ok)
    throw new CapyError("invalid_request", `下载远程附件失败（HTTP ${response.status}）`);
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limits.maxFileBytes) {
    await response.body?.cancel().catch(() => {
      return;
    });
    throw new CapyError("invalid_request", "远程附件超过单文件上限（250 MB）");
  }
  const bytes = await readCapped(response, name, limits, signal);
  return {
    name: safeName(name || url.pathname.split("/").pop(), mediaTypeOf(response.headers.get("content-type")), 0),
    mediaType: mediaTypeOf(response.headers.get("content-type")),
    bytes
  };
}
function attachmentSource(part) {
  const isImagePart = part.type === "image_url" || part.type === "input_image" || part.type === "image";
  const source = isImagePart ? part.url : "data" in part && typeof part.data === "string" ? part.data : part.url ?? "";
  const fallbackType = isImagePart ? "image/png" : part.mediaType ?? "application/octet-stream";
  return { source, fallbackType, isImagePart };
}
async function resolvePart(fetchImpl, part, index, signal, limits) {
  const { source, fallbackType } = attachmentSource(part);
  const name = safeName(part.name, fallbackType, index);
  if (typeof source !== "string" || !source)
    throw new CapyError("invalid_request", "附件缺少内容（data URL / http(s) URL / base64）");
  if (source.startsWith("data:")) {
    const decoded = decodeDataUrl(source, fallbackType, limits);
    if (!decoded)
      throw new CapyError("invalid_request", "附件 data URL 无法解析");
    return { name: safeName(part.name, decoded.mediaType, index), mediaType: decoded.mediaType, bytes: decoded.bytes };
  }
  if (/^https?:\/\//iu.test(source)) {
    return readRemote(fetchImpl, source, name, signal, limits);
  }
  const text = source.trim();
  if (BARE_BASE64.test(text) && text.length % 4 === 0) {
    const bytes = Buffer.from(text, "base64");
    assertSize(bytes, name, limits);
    return { name, mediaType: fallbackType, bytes };
  }
  throw new CapyError("invalid_request", "附件内容不是 data URL / http(s) URL / base64");
}
// 固定标记可单条识别。文件名回声则必须先核对紧邻的工具结果。
function markedImageEcho(message) {
  if (message?.role !== "user" || !Array.isArray(message.content))
    return false;
  const [marker, ...images] = message.content;
  return ["text", "input_text"].includes(marker?.type)
    && isToolImageEchoText(marker.text)
    && images.length > 0 && images.every(inlineToolImage);
}

export function isToolImageEcho(message) {
  return (message?.role === "user" && message.source?.kind === "tool-image-echo") || markedImageEcho(message);
}

const IMAGE_PART_TYPES = new Set(["image_url", "input_image", "image"]);

function imageUrlOf(part) {
  const raw = part?.image_url;
  return typeof raw === "string" ? raw
    : raw && typeof raw.url === "string" ? raw.url
      : typeof part?.url === "string" ? part.url : "";
}

function imagePartOf(part) {
  return Boolean(part && typeof part === "object" && IMAGE_PART_TYPES.has(part.type));
}

function imagePartsOf(message) {
  return Array.isArray(message?.content) ? message.content.filter(imagePartOf) : [];
}

function pureToolImageUser(messages, index) {
  const message = messages[index];
  return message?.role === "user" && messages[index - 1]?.role === "tool"
    && Array.isArray(message.content) && message.content.length > 0 && message.content.every(inlineToolImage);
}

// 只跳过结算时确实可提取的内联图片。外链和混合消息保留为用户附件。
function inlineToolImage(part) {
  return imagePartOf(part) && Boolean(imageDataOf(part));
}

function imageDataOf(part) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/iu.exec(imageUrlOf(part));
  return match ? { mediaType: match[1], data: match[2] } : null;
}

// 连续工具结果可共用一条含多对文件名和图片的 user 消息。整条核对成功才是回声，
// 含额外正文、重名、编号重复或类型冲突时保留普通用户输入。此处不下载或解码图片。
function namedToolImages(messages, index) {
  const message = messages[index];
  if (message?.role !== "user" || message.name || message.toolCallId || message.toolCalls?.length
      || (message.source && message.source.kind !== "tool-image-echo")
      || messages[index - 1]?.role !== "tool") return;
  const parts = message.content;
  if (!Array.isArray(parts) || !parts.length || parts.length % 2 || !imagePartOf(parts[1])) return;
  const receipts = new Map();
  const ids = new Set();
  for (let i = index - 1; messages[i]?.role === "tool"; i--) {
    const receipt = imageReadReceipt(messages[i]);
    if (!receipt) continue;
    if (receipts.has(receipt.name) || ids.has(receipt.callId)) return;
    receipts.set(receipt.name, receipt);
    ids.add(receipt.callId);
  }
  const matches = new Map();
  for (let i = 0; i < parts.length; i += 2) {
    const label = parts[i], part = parts[i + 1];
    if (!["text", "input_text"].includes(label?.type) || !imagePartOf(part)) return;
    const receipt = receipts.get(label.text);
    if (!receipt || matches.has(receipt.callId)) return;
    const image = imageDataOf(part);
    if (!image || image.mediaType !== receipt.mediaType) return;
    matches.set(receipt.callId, image);
  }
  return matches;
}

export function toolImagesByCall(messages) {
  const result = new Map();
  const list = Array.isArray(messages) ? messages : [];
  const toolIds = new Set();
  const append = (callId, images) => {
    if (!callId || !images.length) return;
    result.set(callId, [...(result.get(callId) ?? []), ...images]);
  };
  for (let i = 0; i < list.length; i++) {
    const message = list[i];
    if (message?.role !== "tool" || !message.toolCallId) continue;
    toolIds.add(message.toolCallId);
    append(message.toolCallId, imagePartsOf(message).map(imageDataOf).filter(Boolean));
    const echo = list[i + 1];
    if (markedImageEcho(echo) && !toolImageEchoCallId(echo.content[0]?.text)) {
      // 客户端可能把连续多条工具结果的媒体合在最后一条无编号回声里，不能全给最后一个调用。
      if (echo.content[0].text.trim() === TOOL_MEDIA_ECHO && list[i - 1]?.role === "tool") continue;
      append(message.toolCallId, echo.content.slice(1).map(imageDataOf).filter(Boolean));
    } else if (pureToolImageUser(list, i + 1)) {
      append(message.toolCallId, echo.content.map(imageDataOf).filter(Boolean));
    } else {
      // 在实际回填范围内重新核对归属，不凭预处理标记认领其他批次的图片。
      const named = namedToolImages(list, i + 1);
      if (named) for (const [id, image] of named) append(id, [image]);
    }
  }
  for (const message of list) {
    if (!markedImageEcho(message)) continue;
    const explicitId = toolImageEchoCallId(message.content[0]?.text);
    if (!explicitId || !toolIds.has(explicitId)) continue;
    append(explicitId, message.content.slice(1).map(imageDataOf).filter(Boolean));
  }
  return result;
}

function sha256OfBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// 每个附件带上 messageIndex（属于哪条消息）与 sha256（内容指纹）：
// 前者让续轮只投递本轮新增消息的附件，后者让相同内容不重复上传。
export async function collectAttachments(messages, options = {}) {
  if (!Array.isArray(messages))
    throw new CapyError("invalid_request", "附件消息必须是数组");
  const settings = options && typeof options === "object" ? options : {};
  const limits = limitsOf(settings.limits);
  const directFetch = settings.directFetch ?? settings.fetchImpl;
  const cleaned = [];
  const attachments = [];
  let totalBytes = 0, count = 0;
  // 选择范围前只构造稳定的文字占位。下载、解码以及同一请求补传时的累计限额在这里执行。
  async function materialize(selected, signal = settings.signal) {
    if (count + selected.length > limits.maxFiles)
      throw new CapyError("invalid_request", `附件数量超过上限（最多 ${limits.maxFiles} 个）`);
    const files = [];
    for (const { part, index, messageIndex } of selected) {
      signal?.throwIfAborted();
      const file = await resolvePart(directFetch, part, index, signal, limits);
      totalBytes += file.bytes.length;
      if (totalBytes > limits.maxTotalBytes)
        throw new CapyError("invalid_request", "附件总大小超过上限（128 MiB）");
      files.push({ ...file, messageIndex, sha256: sha256OfBytes(file.bytes) });
    }
    count += files.length;
    return files;
  }
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    if (!message || typeof message !== "object" || Array.isArray(message))
      throw new CapyError("invalid_request", "附件消息格式无效");
    if (typeof message.content === "string" || markedImageEcho(message) || pureToolImageUser(messages, messageIndex)) {
      cleaned.push(message);
      continue;
    }
    if (namedToolImages(messages, messageIndex)) {
      // 内部分类仅供消息投影使用。保留原始下标、文件名和图块，客户端不能透传该 source。
      cleaned.push({ ...message, source: { kind: "tool-image-echo" } });
      continue;
    }
    if (!Array.isArray(message.content))
      throw new CapyError("invalid_request", "附件消息 content 必须是字符串或数组");
    const parts = [];
    for (const part of message.content) {
      if (!part || typeof part !== "object" || Array.isArray(part))
        throw new CapyError("invalid_request", "附件内容块格式无效");
      if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
        parts.push(part);
        continue;
      }
      if (part.type === "image_url" || part.type === "input_image" || part.type === "image" || part.type === "file" || part.type === "input_file") {
        // 标准工具结果图片属于前序调用。保留原块供结算读取，不把它改写为用户附件占位。
        if (message.role === "tool" && imagePartOf(part)) {
          parts.push(part);
          continue;
        }
        const item = { part, messageIndex, index: attachments.length };
        const { source, fallbackType, isImagePart } = attachmentSource(part);
        const type = mediaTypeOf(/^data:([^;,]{1,256})/u.exec(source)?.[1], fallbackType);
        const attachment = settings.defer ? { name: safeName(part.name, type, item.index), mediaType: type }
          : (await materialize([item]))[0];
        attachments.push(settings.defer ? item : attachment);
        const image = /^image\//u.test(attachment.mediaType);
        parts.push({
          type: "text",
          // DSH 会重编码内联图片。文件及远程地址另附来源摘要，避免同名替换误命中。
          ...settings.defer && (!isImagePart || /^https?:/iu.test(source))
            ? { attachmentDigest: sha256OfBytes(source) } : {},
          text: `${image ? "[图片" : "[附件"}: ${attachment.name}]`
        });
        continue;
      }
    }
    cleaned.push({ ...message, content: parts });
  }
  return { messages: cleaned, attachments, ...settings.defer ? { materialize } : {} };
}

// 仅保存已确认的 fileId。名称、媒体类型和消息下标始终来自当前请求。
export class AttachmentUploads {
  cache = new Map();
  pending = new Map();
  constructor(clock) {
    this.clock = clock;
  }
  lookup(key) {
    const hit = this.cache.get(key);
    if (!hit) return;
    this.cache.delete(key);
    if (this.clock.now() - hit.at >= 30 * 60_000) return;
    this.cache.set(key, hit);
    return hit.fileId;
  }
  async upload(account, attachments, signal, send) {
    signal?.throwIfAborted();
    if (!attachments?.length) return [];
    const batch = { controller: new AbortController(), users: 0 };
    const groups = new Set();
    const jobs = [];
    const results = attachments.map(attachment => {
      const key = attachment.sha256 ? JSON.stringify([account, attachment.sha256]) : null;
      const cached = key && this.lookup(key);
      if (cached) return cached;
      let job = key && this.pending.get(key);
      if (!job) {
        job = { ...Promise.withResolvers(), attachment, key, batch };
        jobs.push(job);
        if (key) this.pending.set(key, job);
      }
      groups.add(job.batch);
      return job.promise;
    });
    for (const group of groups) group.users++;
    const all = Promise.all(results);
    let completed = false;
    if (jobs.length) void this.start(jobs, batch, send);
    const cancelled = Promise.withResolvers();
    const abort = () => cancelled.reject(new DOMException("Aborted", "AbortError"));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      const ids = await Promise.race([all, cancelled.promise]);
      signal?.throwIfAborted();
      completed = true;
      return attachments.map(({ messageIndex, name, mediaType, bytes }, i) => ({
        messageIndex: Number.isInteger(messageIndex) ? messageIndex : 0,
        file: { fileId: ids[i], name, mediaType, sizeBytes: bytes.length },
      }));
    } finally {
      signal?.removeEventListener("abort", abort);
      // 同一批可以有多个请求等待。最后一个等待者离开后才取消未完成的传输。
      for (const group of groups) {
        if (--group.users === 0 && !completed && !group.finished) group.controller.abort();
      }
    }
  }
  async start(jobs, batch, send) {
    const complete = (index, file) => {
      const job = jobs[index];
      if (job.done) return;
      if (!file?.fileId) throw new CapyError("upstream_error", "附件上传未返回文件编号");
      job.done = true;
      if (job.key && this.pending.get(job.key) === job) {
        this.pending.delete(job.key);
        this.cache.set(job.key, { fileId: file.fileId, at: this.clock.now() });
        if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value);
      }
      job.resolve(file.fileId);
    };
    try {
      const files = await send(jobs.map(job => job.attachment), batch.controller.signal, complete);
      jobs.forEach((job, index) => complete(index, files[index]));
    } catch (error) {
      for (const job of jobs) {
        if (this.pending.get(job.key) === job) this.pending.delete(job.key);
        if (!job.done) job.reject(error);
      }
    } finally {
      batch.finished = true;
    }
  }
}
