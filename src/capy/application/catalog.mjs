import { describeModel, freeFirst, mergeCatalog } from "../domain/model.mjs";
import { CapyError, isAuthError } from "../domain/errors.mjs";
import { keyHash } from "./key-hash.mjs";
import { accountKey } from "../domain/account.mjs";
import { ModelSnapshotStore } from "../adapters/capy/model-snapshot-store.mjs";
import { AppFreeModelCache, appModelRefresh } from "./app-free-models.mjs";
const DEFAULT_TTL_MS = 10 * 60000;
const DEFAULT_PROVIDER_ID = "capy";
const DEFAULT_BASE_URL = "https://api.capy.ai/api/v1";
const DEFAULT_SDK = "@ai-sdk/openai-compatible";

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

function toMagpieModel(model, providerId, toolsEnabled) {
  const variants = model.reasoningModes.length > 0
    ? Object.fromEntries(model.reasoningModes.map((mode) => [mode, {}]))
    : undefined;
  const caps = model.capabilities ?? {};
  const image = caps.image === true;
  const pdf = caps.pdf === true;
  const attachment = caps.attachment === true;
  return {
    id: model.id,
    providerID: providerId,
    name: model.name,
    ...(model.free ? { free: true } : {}),
    tool_call: toolsEnabled,
    attachment,
    api: { id: model.id, url: DEFAULT_BASE_URL, npm: DEFAULT_SDK },
    status: "active",
    headers: {},
    options: {},
    limit: { context: model.contextLimit ?? 128000, ...(model.outputLimit ? { output: model.outputLimit } : {}) },
    modalities: { input: ["text", ...(image ? ["image"] : [])], output: ["text"] },
    capabilities: {
      temperature: false,
      reasoning: model.reasoningModes.length > 0,
      attachment,
      toolcall: toolsEnabled,
      input: { text: true, image, audio: false, video: false, pdf },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    ...(variants ? { variants } : {}),
  };
}

export { toMagpieModel };

export function modelMap(models, providerId = DEFAULT_PROVIDER_ID, toolsEnabled = true) {
  return Object.fromEntries(
    freeFirst(models).map((model) => [model.id, toMagpieModel(model, providerId, toolsEnabled)]),
  );
}

// 目录证据的所有权集中在这里。入口只提供实时 App 目录的获取函数，避免把
// models 与 usage 的回退规则重新散落到宿主钩子中。
export class ModelCatalogService {
  catalog;
  appFreeCache;
  modelSnapshot;
  visibleCatalogs = new Map;
  initialModels;
  providerId;
  toolsEnabled;
  logger;
  appModelLoader;
  defaultSignal;

  constructor({
    publicPort,
    cache,
    toolsEnabled = true,
    providerId = DEFAULT_PROVIDER_ID,
    snapshotDir,
    snapshotStore,
    appFreeCache,
    appModelLoader,
    logger,
    signal,
  } = {}) {
    this.providerId = providerId;
    this.toolsEnabled = toolsEnabled;
    this.logger = logger;
    this.appModelLoader = appModelLoader;
    this.defaultSignal = signal;
    this.catalog = new CatalogUseCase({ publicPort, toolsEnabled, cache });
    this.appFreeCache = appFreeCache ?? new AppFreeModelCache;
    this.modelSnapshot = snapshotStore ?? new ModelSnapshotStore({
      ...(snapshotDir ? { dir: snapshotDir } : {}),
      onWarn: (message) => this.logger?.warn?.(message),
    });
    this.initialModels = modelMap(this.snapshotModels(), providerId, toolsEnabled);
  }

  snapshotModels() {
    return this.modelSnapshot.load().map((raw) => describeModel(raw, { toolsEnabled: this.toolsEnabled }));
  }

  appModelsFor(session, signal = this.defaultSignal) {
    return this.appFreeCache.loadResult(accountKey(session), async (sig) => {
      if (typeof this.appModelLoader !== "function")
        return { models: [], complete: false, appStatus: "empty", routingStatus: "skipped" };
      const result = await this.appModelLoader(session, sig);
      if (result?.modelsResult && result?.routingResult)
        return appModelRefresh(result.modelsResult, result.routingResult);
      return Array.isArray(result) ? { models: result, complete: true } : result;
    }, signal);
  }

  buildCatalog(publicModels, appEntries) {
    return freeFirst(mergeCatalog(publicModels, appEntries)
      .map((raw) => describeModel(raw, { toolsEnabled: this.toolsEnabled })));
  }

  // models 可以使用磁盘快照和账号最近可见目录。usage 只允许实时结果与
  // 当前账号的 App 记忆，绝不读取共享磁盘快照。
  async loadCatalogFor(session, signal = this.defaultSignal, options = {}) {
    const scope = options.scope ?? (options.allowSnapshot === false ? "usage" : "models");
    const allowSnapshot = scope === "models";
    const key = accountKey(session);
    const appResult = await this.appModelsFor(session, signal);
    // usage 代表账号健康与路由资格：Clerk 会话明确失效时，即使公开 API Key 仍有效，
    // 对话也必然 401，必须立即上报鉴权错误，防止多账号池将失效账号当成健康账号继续路由。
    if (!allowSnapshot && isAuthError(appResult?.error))
      throw appResult.error;
    let published, publicError;
    try {
      published = await this.catalog.load(session.accessToken, signal);
    } catch (error) {
      if (isAuthError(error)) throw error;
      publicError = error;
    }

    const previous = this.visibleCatalogs.get(key);
    const excludedIds = new Set(appResult?.excludedIds ?? []);
    const allowed = (models) => (Array.isArray(models) ? models : [])
      .filter((model) => model && !excludedIds.has(model.id));
    if (published?.complete && appResult?.complete) {
      if (previous?.published === published && previous.appResult === appResult)
        return { models: previous.models };
      const live = this.buildCatalog(published.models, allowed(appResult.models));
      const saved = this.modelSnapshot.save(live);
      this.initialModels = modelMap(live, this.providerId, this.toolsEnabled);
      this.visibleCatalogs.set(
        key,
        saved !== false ? { models: live, published, appResult, excludedIds } : { models: live, excludedIds },
      );
      return { models: live };
    }

    // App 当前明确排除的 id 必须先从所有陈旧来源移除，再进行合并。
    // 这样旧磁盘快照和旧账号可见目录都不能把下线模型重新带回列表。
    const appModels = allowed(appResult?.freshModels ?? appResult?.models);
    // 公共实时结果仍是最高等级的 live 证据。App 排除只禁止陈旧快照和
    // App 补缺复活，不能遮蔽公共接口当前明确返回的模型。
    const live = this.buildCatalog(published?.models ?? [], appModels);
    const previousModels = allowed(previous?.models ?? []);
    // visibleCatalogs 可能含降级时混入的共享磁盘快照，严禁作为 usage 证据。
    const fallback = allowSnapshot
      ? mergeCatalog([...this.snapshotModels(), ...previousModels]).filter(model => !excludedIds.has(model.id))
      : [];
    const stale = this.buildCatalog([], allowed(appResult?.staleModels ?? []));
    const models = freeFirst(mergeCatalog([...stale, ...fallback, ...live]));
    this.logger?.warn?.("model_catalog_degraded", {
      scope,
      publicStatus: publicError ? catalogFailure(publicError.cause ?? publicError)
        : published?.complete ? "ok" : published?.models.length ? "invalid" : "empty",
      appStatus: appResult?.appStatus ?? "empty", routingStatus: appResult?.routingStatus ?? "skipped",
      publicCount: published?.models.length ?? 0, appCount: appModels.length,
      previousCount: fallback.length, modelCount: models.length,
    });
    if (!models.length)
      throw publicError ?? new CapyError("upstream_unavailable", "Capy 模型目录不可用");
    if (allowSnapshot)
      this.visibleCatalogs.set(key, { models, excludedIds });
    return { models };
  }

  async modelsFor(session) {
    const { models } = await this.loadCatalogFor(session);
    return modelMap(models, this.providerId, this.toolsEnabled);
  }
}
