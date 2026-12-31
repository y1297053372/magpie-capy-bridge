// 免费广告/零消耗模型动态发现：合并 App /app/models 与 /app/orgs/{org}/models/routing。
// 只借鉴跨项目验证的判定口径（不复制第三方代码），严格避免 pricing:null 被当成 0 价扣费。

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

export function extractRoutingFreeIds(body) {
  const ids = new Map();
  const credentials = Array.isArray(body?.credentials) ? body.credentials : [];
  for (const cred of credentials) {
    const status = typeof cred?.status === "string" ? cred.status.trim().toLowerCase() : "";
    if (cred?.enabled === false || INACTIVE_ROUTING_STATUSES.has(status))
      continue;
    const ticks = Array.isArray(cred?.ticks) ? cred.ticks : [];
    for (const tick of ticks) {
      if (tick?.ticked === false)
        continue;
      const models = Array.isArray(tick?.models) ? tick.models : [];
      for (const m of models) {
        const id = String(m?.entryId ?? m?.id ?? "").trim();
        if (!id.endsWith("-ads") || m?.ticked === false || m?.ads === false)
          continue;
        const name = String(m?.name ?? id);
        if (!ids.has(id))
          ids.set(id, { id, name, reasoningModes: ["none", "low", "high", "max"], free: true, ads: true });
      }
    }
  }
  return [...ids.values()];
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
    const id = String(m.id ?? "").trim();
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

export function mergeFreeModelSources(appModels, routingBody, staticExtras = []) {
  const map = new Map();
  // appModels 明确判定为收费/不可用/byok 的模型，routing 与静态兜底都不能再把它“洗白”成免费。
  const rejected = new Set();
  const appList = appModelList(appModels);
  for (const m of appList) {
    if (!isZeroCostFirstParty(m)) {
      const rejectedId = String(m?.id ?? "").trim();
      if (rejectedId)
        rejected.add(rejectedId);
      continue;
    }
    const id = String(m.id ?? "").trim();
    if (!id)
      continue;
    const modes = effortList(m);
    map.set(id, {
      id,
      name: String(m.name ?? id),
      ...(modes.length ? { reasoningModes: modes } : {}),
      ...(typeof m.limits?.context === "number" && m.limits.context > 0 ? { contextLimit: m.limits.context } : {}),
      ...(typeof m.limits?.output === "number" && m.limits.output > 0 ? { outputLimit: m.limits.output } : {}),
      free: true,
      ads: m.ads === true || id.endsWith("-ads")
    });
  }
  for (const item of extractRoutingFreeIds(routingBody)) {
    if (!map.has(item.id) && !rejected.has(item.id))
      map.set(item.id, item);
  }
  for (const extra of Array.isArray(staticExtras) ? staticExtras : []) {
    if (!map.has(extra.id) && !rejected.has(extra.id))
      map.set(extra.id, extra);
  }
  return [...map.values()];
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
    const hit = this.entries.get(key);
    if (hit && this.now() - hit.at < this.ttlMs)
      return hit.models;
    if (this.inflight.has(key))
      return this.inflight.get(key);
    const p = (async () => {
      try {
        const fetched = await fetcher(signal);
        const models = Array.isArray(fetched) ? fetched : [];
        // 两源都失败时 fetcher 可能返回空数组，不要用空结果覆盖已有可用缓存。
        if (models.length > 0 || !hit)
          this.entries.set(key, { at: this.now(), models });
        return models.length > 0 ? models : (hit?.models ?? models);
      } catch (error) {
        if (hit)
          return hit.models;
        throw error;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }
}
