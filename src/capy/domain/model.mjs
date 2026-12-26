import { CapyError } from "./errors.mjs";
const FREE_MODEL_IDS = new Set([
  "deepseek/deepseek-v4.1-flash-1214-ads",
  "particle/particle-1",
  "zai/glm-5.3-flash-ads",
  "deepseek/deepseek-v4.1-flash-ads"
]);
const ADS_MODEL_IDS = new Set([
  "deepseek/deepseek-v4.1-flash-1214-ads",
  "zai/glm-5.3-flash-ads",
  "deepseek/deepseek-v4.1-flash-ads"
]);
export const EXTRA_FREE_MODELS = [
  {
    id: "deepseek/deepseek-v4.1-flash-1214-ads",
    name: "DeepSeek V4.1 Flash 1214 (Free with ads)",
    reasoningModes: ["none", "low", "high", "max"]
  },
  {
    id: "zai/glm-5.3-flash-ads",
    name: "GLM-5.3-Flash (Free with ads)",
    reasoningModes: ["low", "high", "max"]
  },
  {
    id: "deepseek/deepseek-v4.1-flash-ads",
    name: "DeepSeek V4.1 Flash (Free with ads)",
    reasoningModes: ["none", "low", "high", "max"]
  }
];
// 只写经过验证的模型能力；未知模型不再假装“全都能看图/读 PDF/1M 上下文”。
const MODEL_HINTS = {
  "deepseek/deepseek-v4.1-flash-1214-ads": { contextLimit: 1_000_000, outputLimit: 64_000, image: true, pdf: false },
  "deepseek/deepseek-v4.1-flash-ads": { contextLimit: 1_000_000, outputLimit: 64_000, image: true, pdf: false },
  "zai/glm-5.3-flash-ads": { contextLimit: 1_000_000, outputLimit: 64_000, image: false, pdf: false },
  "particle/particle-1": { contextLimit: 1_000_000, outputLimit: 128_000, image: false, pdf: false },
};
export function isFreeModel(id) {
  return FREE_MODEL_IDS.has(String(id).trim());
}
export function isAdsModel(id) {
  return ADS_MODEL_IDS.has(String(id).trim());
}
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
export function describeModel(raw, options) {
  const id = String(raw.id).trim();
  const name = String(raw.name ?? "").trim() || id;
  const reasoningModes = normalizeModes(raw.reasoningModes);
  const hints = MODEL_HINTS[id] ?? {};
  const declared = raw.capabilities && typeof raw.capabilities === "object" ? raw.capabilities : {};
  const image = typeof declared.image === "boolean" ? declared.image : (declared.input?.image ?? hints.image === true);
  const pdf = typeof declared.pdf === "boolean" ? declared.pdf : (declared.input?.pdf ?? hints.pdf === true);
  const attachment = typeof declared.attachment === "boolean" ? declared.attachment : image;
  const contextLimit = typeof raw.contextLimit === "number" && raw.contextLimit > 0 ? raw.contextLimit : hints.contextLimit;
  const outputLimit = typeof raw.outputLimit === "number" && raw.outputLimit > 0 ? raw.outputLimit : hints.outputLimit;
  return {
    id,
    name,
    vendor: vendorOf(id),
    free: raw.free === true || isFreeModel(id),
    ...(contextLimit ? { contextLimit } : {}),
    ...(outputLimit ? { outputLimit } : {}),
    reasoningModes,
    capabilities: {
      text: true,
      image,
      pdf,
      attachment,
      tools: options.toolsEnabled
    }
  };
}
export function mergeCatalog(live, extras = EXTRA_FREE_MODELS) {
  const seen = new Set(live.map((item) => item.id));
  return [...live, ...extras.filter((item) => !seen.has(item.id))];
}
export function freeFirst(models) {
  return [...models].sort((a, b) => Number(isFreeModel(b.id)) - Number(isFreeModel(a.id)));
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
