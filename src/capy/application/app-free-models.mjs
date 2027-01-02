// 免费广告/零消耗模型动态发现：合并 App /app/models 与 /app/orgs/{org}/models/routing。
// 只借鉴跨项目验证的判定口径（不复制第三方代码），严格避免 pricing:null 被当成 0 价扣费。
import { catalogFailure } from "./catalog.mjs";
import { isAuthError } from "../domain/errors.mjs";

function isUnavailable(value) {
  if (value === null || value === undefined || value === false || value === "")
    return false;
  return true;
}

export function isZeroCostFirstParty(raw) {
  if (!raw || typeof raw !== "object")
    return false;
  if (raw.auth !== "capy" || raw.byok === true || isUnavailable(raw.unavailable))
    return false;
  if (raw.route && typeof raw.route === "object" && (raw.route.locked === true || raw.route.skipped != null))
    return false;
  const p = raw.pricing;
  if (!p || typeof p !== "object")
    return false;
  const zero = (v) => v === 0 || v === 0.0;
  return zero(p.input) && zero(p.output) && (p.cacheRead === undefined || zero(p.cacheRead)) && (p.cacheWrite === undefined || zero(p.cacheWrite));
}

function effortList(raw) {
  const list = Array.isArray(raw?.efforts) ? raw.efforts : Array.isArray(raw?.reasoningModes) ? raw.reasoningModes : [];
  return list.filter((m) => typeof m === "string" && m.trim());
}

// 仅排除明确不可用的来源。旧目录可能没有状态，未知值也不能推断为禁用。
const INACTIVE_ROUTING_STATUSES = new Set([
  "auth_required", "revoked", "error", "disabled", "inactive", "unavailable", "expired", "suspended"
]);

function routingDiscovery(body) {
  const ids = new Map();
  const credentials = Array.isArray(body?.credentials) ? body.credentials : [];
  let usable = 0;
  let malformed = !Array.isArray(body?.credentials);
  let unavailable = false;
  for (const cred of credentials) {
    const status = typeof cred?.status === "string" ? cred.status.trim().toLowerCase() : "";
    if (cred?.enabled === false)
      continue;
    if (status === "error" || status === "unavailable")
      unavailable = true;
    if (INACTIVE_ROUTING_STATUSES.has(status))
      continue;
    if (!Array.isArray(cred?.ticks)) {
      malformed = true;
      continue;
    }
    const ticks = cred.ticks;
    for (const tick of ticks) {
      if (tick?.ticked === false)
        continue;
      if (!Array.isArray(tick?.models)) {
        malformed = true;
        continue;
      }
      for (const m of tick.models) {
        const rawId = m?.entryId ?? m?.id;
        const id = typeof rawId === "string" ? rawId.trim() : "";
        if (!id) {
          malformed = true;
          continue;
        }
        if (m.ticked === false)
          continue;
        // 有效路由可以没有广告模型。用筛选广告前的记录判断空响应。
        usable++;
        if (!id.endsWith("-ads") || m.ads === false)
          continue;
        const name = String(m?.name ?? id);
        if (!ids.has(id))
          ids.set(id, { id, name, reasoningModes: ["none", "low", "high", "max"], free: true, ads: true });
      }
    }
  }
  const status = malformed ? "invalid" : unavailable ? "unavailable" : usable ? "ok" : "empty";
  return { free: [...ids.values()], status };
}

export function extractRoutingFreeIds(body) {
  return routingDiscovery(body).free;
}

function appModelList(appModels) {
  return Array.isArray(appModels) ? appModels : (Array.isArray(appModels?.items) ? appModels.items : Array.isArray(appModels?.models) ? appModels.models : []);
}

// 把 Capy app /models 的原始条目投影成模型目录条目：列表、名称、推理档、上下文/输出上限、
// 免费标记都来自实时接口；不可用/byok/非第一方的模型不进入目录。
export function appModelEntries(appModels) {
  const out = [];
  for (const m of appModelList(appModels)) {
    if (!m || typeof m !== "object")
      continue;
    const id = typeof m.id === "string" ? m.id.trim() : "";
    if (!id)
      continue;
    if (m.byok === true || m.unavailable)
      continue;
    if (typeof m.auth === "string" && m.auth && m.auth !== "capy")
      continue;
    const modes = effortList(m);
    out.push({
      id,
      name: String(m.name ?? id),
      ...(modes.length ? { reasoningModes: modes } : {}),
      ...(typeof m.limits?.context === "number" && m.limits.context > 0 ? { contextLimit: m.limits.context } : {}),
      ...(typeof m.limits?.output === "number" && m.limits.output > 0 ? { outputLimit: m.limits.output } : {}),
      free: isZeroCostFirstParty(m),
      ads: m.ads === true || id.endsWith("-ads")
    });
  }
  return out;
}

// App 已声明的 id 以 App 为准，包括被过滤的不可用、BYOK 和非第一方模型。
function supplementAppModels(list, entries, extras) {
  const map = new Map(entries.map(item => [item.id, item]));
  const excludedIds = new Set();
  for (const item of list) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (id && !map.has(id)) excludedIds.add(id);
  }
  for (const item of extras) {
    if (!excludedIds.has(item.id) && !map.has(item.id)) map.set(item.id, item);
  }
  return { models: [...map.values()], excludedIds };
}

export function mergeFreeModelSources(appModels, routingBody, staticExtras = []) {
  const list = appModelList(appModels);
  const free = appModelEntries(list).filter(item => item.free);
  const extras = extractRoutingFreeIds(routingBody).concat(Array.isArray(staticExtras) ? staticExtras : []);
  return supplementAppModels(list, free, extras).models;
}

export function appModelRefresh(modelsResult, routingResult) {
  const list = modelsResult.status === "fulfilled" ? appModelList(modelsResult.value) : [];
  const entries = appModelEntries(list);
  const appStatus = modelsResult.status === "rejected" ? catalogFailure(modelsResult.reason)
    : list.some(item => typeof item?.id !== "string" || !item.id.trim()) ? "invalid"
    : entries.length ? "ok" : "empty";
  const routing = routingResult.status === "fulfilled" ? routingDiscovery(routingResult.value)
    : { free: [], status: catalogFailure(routingResult.reason) };
  const { models, excludedIds } = supplementAppModels(list, entries, routing.free);
  return { models, excludedIds, appStatus, routingStatus: routing.status, complete: appStatus === "ok" && routing.status === "ok" };
}

export class AppFreeModelCache {
  ttlMs;
  now;
  entries = new Map;
  inflight = new Map;
  constructor({ ttlMs = 5 * 60_000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
  }
  async load(key, fetcher, signal) {
    const result = await this.loadResult(key, async sig => ({ models: await fetcher(sig), complete: true }), signal);
    if (result.error && !result.models.length) throw result.error;
    return result.models;
  }
  async loadResult(key, fetcher, signal) {
    const hit = this.entries.get(key);
    if (hit && this.now() - hit.at < this.ttlMs)
      return hit.result;
    if (this.inflight.has(key))
      return this.inflight.get(key);
    const p = (async () => {
      let result;
      try {
        result = await fetcher(signal);
      } catch (error) {
        result = { error, appStatus: catalogFailure(error), routingStatus: "skipped" };
      }
      const models = Array.isArray(result?.models) ? result.models : [];
      if (result?.complete === true && models.length) {
        this.entries.set(key, { at: this.now(), result });
        return result;
      }
      // Clerk 会话本身已失效时清除该账号旧缓存，不再保留过期免费模型记忆。
      if (isAuthError(result?.error)) {
        this.entries.delete(key);
        return { ...result, models: [], freshModels: [], staleModels: [], complete: false };
      }
      // 明确排除的模型也从旧缓存移除，避免下次断网复活。保留原时间戳和已返回的快照。
      let previous = hit?.result.models ?? [];
      if (hit && result?.excludedIds?.size) {
        previous = previous.filter(model => !result.excludedIds.has(model.id));
        if (previous.length) hit.result = { ...hit.result, models: previous };
        else this.entries.delete(key);
      }
      // 陈旧条目只补缺，不续期。下次调用仍会重试两个来源。
      const freshIds = new Set(models.map(model => model.id));
      const staleModels = previous.filter(model => !freshIds.has(model.id));
      return { ...result, models: [...staleModels, ...models], freshModels: models, staleModels, complete: false };
    })().finally(() => {
      if (this.inflight.get(key) === p) this.inflight.delete(key);
    });
    this.inflight.set(key, p);
    return p;
  }
}
