import { CapyError, mapUpstream } from "../../domain/errors.mjs";
import { decodeSseStream } from "../../protocol/sse.mjs";
import { createGuardedFetch } from "../platform/guarded-fetch.mjs";
import { fetchWith429Retry, MAX_429_RETRIES, parseRetryAfterMs, requestJson } from "../platform/http.mjs";
import { UA } from "./client-version.mjs";
import { CAPY_PUBLIC, publicHeaders } from "./endpoints.mjs";

function publicError(response, body, text) {
  return mapUpstream(response.status, body, text.slice(0, 300),
    parseRetryAfterMs(response.headers.get("retry-after")) ?? undefined);
}

async function publicJson(fetchImpl, url, init, timeoutMs) {
  init.signal?.throwIfAborted();
  const { response, body, text } = await requestJson(fetchImpl, url, init, timeoutMs).catch(error => {
    init.signal?.throwIfAborted();
    throw error;
  });
  if (!response.ok)
    throw publicError(response, body, text);
  return body;
}

async function errorBody(response, signal) {
  try {
    return await response.text();
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.name === "AbortError") throw error;
    return "";
  }
}

function rawModels(items) {
  if (!Array.isArray(items))
    return [];
  return items.flatMap((item) => {
    if (!item || typeof item !== "object")
      return [];
    const record = item;
    const id = typeof record.id === "string" ? record.id : "";
    if (!id)
      return [];
    const modes = Array.isArray(record.reasoningModes) ? record.reasoningModes.filter((mode) => typeof mode === "string") : undefined;
    return [{
      id,
      ...typeof record.name === "string" ? { name: record.name } : {},
      ...modes ? { reasoningModes: modes } : {},
      // billing 是 Capy 公共模型列表对免费/付费的权威标记（如 "Free" / "Capy API"）。
      ...typeof record.billing === "string" && record.billing.trim() ? { billing: record.billing.trim() } : {},
      ...typeof record.contextLimit === "number" && record.contextLimit > 0 ? { contextLimit: record.contextLimit } : {},
      ...typeof record.outputLimit === "number" && record.outputLimit > 0 ? { outputLimit: record.outputLimit } : {}
    }];
  });
}
function modelDefault(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return;
  const record = value;
  const modelId = typeof record.modelId === "string" ? record.modelId : "";
  if (!modelId)
    return;
  const skipped = Array.isArray(record.skipped) ? record.skipped.flatMap((item) => {
    if (!item || typeof item !== "object")
      return [];
    const s = item;
    return [{
      modelId: String(s.modelId ?? ""),
      source: String(s.source ?? ""),
      reason: String(s.reason ?? "")
    }];
  }) : [];
  return {
    modelId,
    source: typeof record.source === "string" ? record.source : "",
    ...skipped.length > 0 ? { skipped } : {}
  };
}
export const DEFAULT_SSE_IDLE_MS = 120000;

export class CapyPublicClient {
  fetchImpl;
  presignPut;
  sseIdleMs;
  constructor(fetchImpl = fetch, options = {}) {
    this.fetchImpl = fetchImpl;
    this.presignPut = createGuardedFetch(fetchImpl, {
      requireHttps: true,
      allowPorts: [443],
      maxRedirects: 0,
      timeoutMs: 60000,
      skipDnsCheck: true,
      ...options.presignLookup ? { lookup: options.presignLookup } : {}
    });
    this.sseIdleMs = Math.max(1, options.sseIdleMs ?? DEFAULT_SSE_IDLE_MS);
  }
  async listModels(apiKey, signal) {
    const body = await publicJson(this.fetchImpl, `${CAPY_PUBLIC}/models`, { method: "GET", headers: publicHeaders(apiKey), ...signal ? { signal } : {} }, 20000);
    const record = body;
    const fallback = modelDefault(record.default);
    const items = rawModels(record.items);
    return {
      items,
      ...items.length !== record.items?.length ? { partial: true } : {},
      ...fallback ? { default: fallback } : {}
    };
  }
  async* streamThread(apiKey, threadId, signal) {
    const url = `${CAPY_PUBLIC}/threads/${encodeURIComponent(threadId)}/stream?until=run`;
    signal?.throwIfAborted();
    let response;
    try {
      response = await fetchWith429Retry(this.fetchImpl, url, {
        method: "GET",
        headers: {
          ...publicHeaders(apiKey),
          accept: "text/event-stream"
        },
        ...signal ? { signal } : {}
      }, { maxRetries: MAX_429_RETRIES });
    } catch (error) {
      if (signal?.aborted)
        throw error;
      throw new CapyError("upstream_unavailable", "连接 Capy 流失败");
    }
    if (!response.ok) {
      const text = await errorBody(response, signal);
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {}
      throw publicError(response, body, text);
    }
    if (!response.body)
      throw new CapyError("upstream_unavailable", "Capy 流没有响应体");
    const body = response.body;
    const idleMs = this.sseIdleMs;
    async function* chunks() {
      const reader = body.getReader();
      try {
        for (;; ) {
          const { done, value } = await readWithIdleDeadline(reader.read(), idleMs);
          if (done)
            return;
          if (value)
            yield value;
        }
      } finally {
        await reader.cancel().catch(() => {
          return;
        });
      }
    }
    for await (const frame of decodeSseStream(chunks())) {
      yield {
        event: frame.event,
        data: frame.data,
        ...frame.id ? { id: frame.id } : {}
      };
    }
  }
  async uploadFiles(apiKey, files, signal, onUploaded) {
    if (files.length === 0)
      return [];
    const body = await publicJson(this.fetchImpl, `${CAPY_PUBLIC}/files`, {
      method: "POST",
      headers: publicHeaders(apiKey, { "content-type": "application/json" }),
      body: JSON.stringify({
        files: files.map((file) => ({
          name: file.name,
          mediaType: file.mediaType,
          sizeBytes: file.bytes.length
        }))
      }),
      ...signal ? { signal } : {}
    }, 30000);
    const targets = body?.targets;
    if (!Array.isArray(targets) || targets.length !== files.length) {
      throw new CapyError("upstream_error", "Capy 没有返回足够的文件上传目标");
    }
    const jobs = files.map((file, i) => {
      const target = targets[i];
      if (!file || !target || typeof target.fileId !== "string" || typeof target.url !== "string") {
        throw new CapyError("upstream_error", "Capy 文件上传目标缺少 fileId/url");
      }
      return { file, target };
    });
    const out = new Array(jobs.length);
    let next = 0;
    let failure;
    const workers = Array.from({ length: Math.min(3, jobs.length) }, async () => {
      for (;; ) {
        if (failure) return;
        signal?.throwIfAborted();
        const index = next++;
        if (index >= jobs.length)
          return;
        const job = jobs[index];
        let put;
        try {
          put = await this.presignPut(job.target.url, {
            method: "PUT",
            headers: {
              "content-type": job.file.mediaType,
              "content-length": String(job.file.bytes.length),
              "user-agent": UA
            },
            body: job.file.bytes,
            ...signal ? { signal } : {}
          });
        } catch (error) {
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          const timeout = error?.name === "TimeoutError";
          throw new CapyError(timeout ? "upstream_timeout" : "upstream_error",
            timeout ? "附件上传超时，结果未知" : "附件上传连接中断，结果未知", { cause: error, retryable: false });
        }
        if (!put.ok) {
          // 读完错误响应以保留取消语义，存储服务的正文不作为诊断信息。
          await errorBody(put, signal);
          throw new CapyError("upstream_error", `附件上传失败（HTTP ${put.status}）`);
        }
        out[index] = {
          fileId: job.target.fileId,
          name: job.file.name,
          mediaType: job.file.mediaType,
          sizeBytes: job.file.bytes.length
        };
        onUploaded?.(index, out[index]);
      }
    }).map(worker => worker.catch(error => { failure ??= error; }));
    // 有错误时停止领取新任务，但已发出的 PUT 仍可能成功，等它们各自确认。
    await Promise.all(workers);
    if (failure) throw failure;
    return out;
  }
  async usage(apiKey, signal) {
    const body = await publicJson(this.fetchImpl, `${CAPY_PUBLIC}/usage`, { method: "GET", headers: publicHeaders(apiKey), ...signal ? { signal } : {} }, 20000);
    return body ?? {};
  }
  async balance(apiKey, signal) {
    const body = await publicJson(this.fetchImpl, `${CAPY_PUBLIC}/usage/balance`, { method: "GET", headers: publicHeaders(apiKey), ...signal ? { signal } : {} }, 20000);
    return body ?? {};
  }
}
async function readWithIdleDeadline(promise, idleMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new CapyError("upstream_timeout", `Capy 流超过 ${Math.round(idleMs / 1000)}s 没有数据，已断开`)), Math.max(1, idleMs));
      })
    ]);
  } finally {
    if (timer !== undefined)
      clearTimeout(timer);
  }
}
