import { CapyError } from "./errors.mjs";
// 实时模型接口（/api/v1/models、/app/models）不提供多模态能力字段。
// 这里只保留经过真实调用验证过的图片输入能力；未知模型一律按纯文本处理，不虚报。
// 模型列表、名称、推理档、上下文/输出上限、免费标记全部来自实时接口，不在这里硬编码。
const VERIFIED_INPUT_CAPABILITIES = {
  "deepseek/deepseek-v4.1-flash-1214-ads": { image: true },
  "deepseek/deepseek-v4.1-flash-ads": { image: true },
};
function vendorOf(id) {
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : "capy";
}
function normalizeModes(modes) {
  if (!modes)
    return [];
  const seen = new Set;
  for (const raw of modes) {
    const mode = String(raw).trim().toLowerCase();
    if (mode)
      seen.add(mode);
  }
  return [...seen];
}
function positive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
export function describeModel(raw, options = {}) {
  const id = String(raw.id).trim();
  const name = String(raw.name ?? "").trim() || id;
  const reasoningModes = normalizeModes(raw.reasoningModes ?? raw.efforts);
  const verified = VERIFIED_INPUT_CAPABILITIES[id] ?? {};
  const declared = raw.capabilities && typeof raw.capabilities === "object" ? raw.capabilities : {};
  const image = typeof declared.image === "boolean" ? declared.image : (declared.input?.image ?? verified.image === true);
  const pdf = typeof declared.pdf === "boolean" ? declared.pdf : (declared.input?.pdf ?? verified.pdf === true);
  const attachment = typeof declared.attachment === "boolean" ? declared.attachment : image;
  const contextLimit = positive(raw.contextLimit) ?? positive(raw.limits?.context);
  const outputLimit = positive(raw.outputLimit) ?? positive(raw.limits?.output);
  const free = typeof raw.free === "boolean" ? raw.free : String(raw.billing ?? "").trim().toLowerCase() === "free";
  return {
    id,
    name,
    vendor: vendorOf(id),
    free,
    ...(raw.ads === true ? { ads: true } : {}),
    ...(contextLimit ? { contextLimit } : {}),
    ...(outputLimit ? { outputLimit } : {}),
    reasoningModes,
    capabilities: {
      text: true,
      image,
      pdf,
      attachment,
      tools: options.toolsEnabled === true
    }
  };
}
// 合并实时来源（公共模型列表 + app 模型列表/路由免费发现）：
// 同一 id 取并集：推理档并集、上下文/输出上限优先取 app 的 limits、免费/广告标记取并集，
// app 独有的模型（如免费广告模型）追加到末尾。没有任何硬编码模型表兜底。
export function mergeCatalog(live, extras = []) {
  const byId = new Map();
  for (const item of live ?? []) {
    if (!item || typeof item.id !== "string" || !item.id.trim())
      continue;
    byId.set(item.id, { ...item });
  }
  for (const extra of extras ?? []) {
    if (!extra || typeof extra.id !== "string" || !extra.id.trim())
      continue;
    const prev = byId.get(extra.id);
    if (!prev) {
      byId.set(extra.id, { ...extra });
      continue;
    }
    const modes = normalizeModes([
      ...(prev.reasoningModes ?? []),
      ...(prev.efforts ?? []),
      ...(extra.reasoningModes ?? []),
      ...(extra.efforts ?? []),
    ]);
    const merged = { ...prev, ...extra };
    if (prev.name)
      merged.name = prev.name;
    merged.reasoningModes = modes;
    const contextLimit = positive(extra.contextLimit) ?? positive(extra.limits?.context) ?? positive(prev.contextLimit) ?? positive(prev.limits?.context);
    const outputLimit = positive(extra.outputLimit) ?? positive(extra.limits?.output) ?? positive(prev.outputLimit) ?? positive(prev.limits?.output);
    if (contextLimit)
      merged.contextLimit = contextLimit;
    if (outputLimit)
      merged.outputLimit = outputLimit;
    if (typeof prev.free === "boolean" || typeof extra.free === "boolean")
      merged.free = prev.free === true || extra.free === true;
    if (prev.ads === true || extra.ads === true)
      merged.ads = true;
    byId.set(extra.id, merged);
  }
  return [...byId.values()];
}
export function freeFirst(models) {
  return [...models].sort((a, b) => Number(b.free === true) - Number(a.free === true));
}
export function resolveModelId(requested, models) {
  const wanted = typeof requested === "string" ? requested.trim() : "";
  if (!wanted)
    throw new CapyError("invalid_request", "缺少 model");
  if (models.length === 0)
    throw new CapyError("model_not_found", "Capy 模型目录为空");
  const strip = (value) => value.replace(/^capy\//iu, "");
  const target = strip(wanted);
  const byId = models.find((model) => model.id === wanted || model.id === target);
  if (byId)
    return byId.id;
  const short = target.split("/").pop() ?? target;
  const byShort = models.filter((model) => (model.id.split("/").pop() ?? model.id) === short);
  if (byShort.length === 1)
    return byShort[0]?.id ?? "";
  if (byShort.length > 1)
    throw ambiguousModel(wanted, byShort);
  const normalize = (value) => value.toLowerCase().replace(/[\s._-]+/gu, "");
  const norm = normalize(target);
  const byName = models.find((model) => normalize(model.name) === norm || normalize(model.id) === norm);
  if (byName)
    return byName.id;
  throw new CapyError("model_not_found", `Capy 不认识模型 "${wanted}"`, { detail: wanted });
}
function ambiguousModel(wanted, candidates) {
  const ids = candidates.map((model) => model.id);
  return new CapyError("model_not_found", `模型 "${wanted}" 有多个候选：${ids.join("、")}，请用完整模型 id`, { detail: ids.join(",") });
}
export function reasoningModeOf(request, model) {
  const raw = String(request.reasoningEffort ?? "").trim().toLowerCase();
  if (!raw || !model)
    return "";
  return model.reasoningModes.includes(raw) ? raw : "";
}
