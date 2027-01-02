import { describeModel, freeFirst, mergeCatalog } from "../domain/model.mjs";
import { CapyError, isAuthError } from "../domain/errors.mjs";
import { keyHash } from "./key-hash.mjs";
const DEFAULT_TTL_MS = 10 * 60000;

// 目录诊断只用固定分类与 HTTP 状态，不透传异常文本、响应体或 URL。
export function catalogFailure(error) {
  if (error?.name === "AbortError") return "aborted";
  if (error?.name === "TimeoutError") return "timeout";
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599)
    return `http_${error.status}`;
  return "rejected";
}

// 模型目录只来自实时接口：公共 /api/v1/models（+ index.mjs 里合并的 app /models 与路由免费发现）。
// 未通过完整性检查的条目仍可用于补充目录，但不能进入正缓存。
export class CatalogUseCase {
  options;
  inflight = new Map;
  constructor(options) {
    this.options = options;
  }
  async load(apiKey, signal) {
    const cacheKey = `catalog:${await keyHash(apiKey)}`;
    const hit = this.options.cache?.get(cacheKey);
    if (hit)
      return hit;
    const running = this.inflight.get(cacheKey);
    if (running)
      return running;
    const task = (async () => {
      const snapshot = await this.loadSnapshot(apiKey, signal);
      if (snapshot.complete)
        this.options.cache?.set(cacheKey, snapshot, this.options.cacheTtlMs ?? DEFAULT_TTL_MS);
      return snapshot;
    })().finally(() => {
      if (this.inflight.get(cacheKey) === task)
        this.inflight.delete(cacheKey);
    });
    this.inflight.set(cacheKey, task);
    return task;
  }
  async loadSnapshot(apiKey, signal) {
    try {
      const live = await this.options.publicPort.listModels(apiKey, signal);
      const payload = live && typeof live === "object" ? live : {};
      const items = Array.isArray(live) ? live : payload.items ?? payload.models;
      const models = this.describe(items);
      return {
        models,
        complete: models.length > 0 && !payload.partial && items.every(item => typeof item?.id === "string" && item.id.trim()),
        ...payload.default ? { default: payload.default } : {}
      };
    } catch (error) {
      if (isAuthError(error))
        throw error;
      throw new CapyError("upstream_unavailable", "Capy 模型目录不可用", { cause: error });
    }
  }
  describe(raw) {
    const items = Array.isArray(raw)
      ? raw.filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id.trim())
      : [];
    return freeFirst(mergeCatalog(items).map((item) => describeModel(item, { toolsEnabled: this.options.toolsEnabled })));
  }
}
