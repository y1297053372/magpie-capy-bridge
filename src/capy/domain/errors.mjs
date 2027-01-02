import { redact } from "../observability/redact.mjs";

export const ACCOUNT_SUSPENDED_TAG = "capy/AccountSuspended";

const STATUS = {
  invalid_request: 400,
  audit_blocked: 400,
  not_found: 404,
  model_not_found: 404,
  sign_in_required: 401,
  session_expired: 401,
  insufficient_quota: 402,
  region_unsupported: 403,
  ads_not_loaded: 403,
  device_pair_failed: 403,
  rate_limited: 429,
  upstream_unavailable: 503,
  upstream_timeout: 504,
  not_implemented: 501,
  upstream_error: 502,
  internal_error: 502
};

const RETRYABLE = new Set([
  "rate_limited",
  "upstream_unavailable",
  "upstream_timeout"
]);

const PUBLIC_CODES = new Set([
  "sign_in_required",
  "session_expired",
  "audit_blocked",
  "invalid_request",
  "model_not_found",
  "concurrency_conflict",
  "rate_limited",
  "region_unsupported",
  "ads_not_loaded",
  "upstream_unavailable",
  "upstream_timeout",
  "upstream_error",
  "internal_error",
  "not_implemented"
]);

function defaultStatus(kind) {
  // 并发冲突只在公开协议出口映射 409，实时事件保留内部缺省状态。
  if (kind === "concurrency_conflict") return undefined;
  return typeof kind === "string" && Object.hasOwn(STATUS, kind) ? STATUS[kind] : 502;
}

function errorStatus(value, kind) {
  return Number.isInteger(value) && value >= 400 && value <= 599 ? value : defaultStatus(kind);
}

// 仅保护独立或 MCP 命名空间下的完整桥工具名，敏感字段仍交给通用脱敏器。
function redactMessage(text) {
  const marker = "\u0000MCP_BRIDGE\u0000";
  const bridge = /(?<![\w-])(mcp__[\w.-]+__)?capy_bridge_call(?![\w-])/gu;
  return redact(text.replace(bridge, "$1" + marker)).replaceAll(marker, "capy_bridge_call");
}

export class CapyError extends Error {
  kind;
  status;
  retryable;
  detail;
  retryAfterMs;
  constructor(kind, message, options = {}) {
    super(typeof message === "string" ? message : "", { cause: options.cause });
    this.name = "CapyError";
    this.kind = kind;
    this.status = errorStatus(options.status, kind);
    this.retryable = options.retryable ?? RETRYABLE.has(kind);
    // 与 Error.cause 一样，仅内部取用，不能随 JSON 序列化泄露上游正文。
    Object.defineProperty(this, "detail", { value: options.detail, enumerable: false });
    this.retryAfterMs = options.retryAfterMs;
    // 仅供协议出口展示。空字符串表示原文已有完整指引。
    if (typeof options.hint === "string") this.hint = redactMessage(options.hint);
  }
}

export function isCapyError(value) {
  return value instanceof CapyError;
}

export function toolWaitText(waitMs) {
  const ms = Math.round(waitMs);
  return `${ms / 1000} 秒（${ms} 毫秒）`;
}

const TOOL_RESULT_CAUTION = "工具可能已执行，当前连接无法确认结果。请先检查文件或进程状态，避免重复操作。不要重发旧结果。";

// 本地历史或工具证据不足时保留原会话现场。409 表示资源状态冲突，retryable=false
// 表示客户端不得自动重发可能产生副作用的请求。
export function localRecoveryConflict(message) {
  const caution = message.includes(TOOL_RESULT_CAUTION) ? "" : " 请保留原会话和现场。" + TOOL_RESULT_CAUTION;
  return new CapyError("invalid_request", message + caution, {
    status: 409, retryable: false, hint: "",
  });
}

export function toolHistoryMismatch() {
  return localRecoveryConflict(
    "前文与原会话记录不符，无法核对工具结果。重复发送“继续”或同一问题无法解决这个冲突。"
      + TOOL_RESULT_CAUTION
      + "请从故障前最后一条完整答复选择「在新对话中分支」，或在新对话中引用原对话并重述目标。",
  );
}

export function unconfirmedToolResult(prefix = "", timedOutAfterMs) {
  const lead = String(prefix ?? "").trim();
  const reason = timedOutAfterMs
    ? `收到结果时，至少一项工具调用已超时，本地等待上限为 ${toolWaitText(timedOutAfterMs)}。`
    : lead || "当前工具桥无法匹配这次返回的结果。可能已超过等待上限、插件已重载，或客户端重复提交了旧结果。";
  return localRecoveryConflict(
    `${reason}${TOOL_RESULT_CAUTION}确认进度后，用新消息说明还要完成哪些步骤。`
      + (timedOutAfterMs ? "下次可拆分长任务，或提前调大 MAGPIE_CAPY_TOOL_WAIT_MS（毫秒）。" : ""),
  );
}

const NATIVE_TOOL_CAUTION = "仅凭通知无法确认工具是否已执行，请先核实结果，避免重复操作。";

export function nativeToolLimitExceeded({ tool, count, limit, sameNameCount, client, interrupt }) {
  const last = tool === "other" ? "最后一项的名称已隐藏" : `最后一项为 ${tool}`;
  const outcome = interrupt === "succeeded" ? "中断请求成功" : "已尝试中断，但未能确认线程已停止";
  let hint = NATIVE_TOOL_CAUTION;
  if (client === "declared") {
    hint += "客户端已声明同名工具。";
    if (tool !== "other")
      hint += `如仍需使用，请让模型通过 MCP 调用客户端的 ${tool}，也可用 capy_bridge_call 指定该名称。`;
  } else if (client === "undeclared") {
    hint += "客户端未声明同名工具。请改用已声明的工具，或让模型直接回答。";
  } else if (client === "restricted") {
    hint += "客户端已声明同名工具，但本轮不允许调用它。";
  } else if (client === "ambiguous") {
    hint += "客户端的同名工具声明重复，请先核对工具列表。";
  }
  return new CapyError("upstream_unavailable",
    `本轮 Capy 内置工具通知累计 ${count} 次，超过上限 ${limit} 次。${last}（同名通知 ${sameNameCount} 次）。${outcome}。`,
    { hint });
}

export function missingFinalReply() {
  return new CapyError(
    "upstream_error",
    "未收到最终答复。上游可能只返回了推理或工具调用，也可能在完成前断开。请先检查工具是否已经执行，再请模型从已完成的步骤继续，避免重复写入。",
    { hint: "" }
  );
}

export function accountSuspendedError() {
  return new CapyError(
    "upstream_error",
    "Capy 账号已被暂停（capy/AccountSuspended）：登录仍有效，但 App 接口和设备隧道会被拒；请到 capy.ai 查看提示或申诉",
    { status: 403, detail: ACCOUNT_SUSPENDED_TAG }
  );
}

export function isAccountSuspended(value) {
  return isCapyError(value) && value.detail === ACCOUNT_SUSPENDED_TAG;
}

export function isAuthError(value) {
  return isCapyError(value) && (value.kind === "sign_in_required" || value.kind === "session_expired");
}

export const ADS_NOT_LOADED_DETAIL = "ads_not_loaded";
const ADS_NOT_LOADED_PREFIX = "Capy 广告模型被上游拦截（广告未加载）：";
const ADS_NOT_LOADED_ALTERNATIVE = "或改用非广告模型（如 particle/particle-1）。";
export const ADS_NOT_LOADED_MESSAGE = `${ADS_NOT_LOADED_PREFIX}请用官方 Capy 网页或桌面端打开这条线程并看到广告卡片后再试，${ADS_NOT_LOADED_ALTERNATIVE}`;
const ADS_NOT_LOADED_PATTERN = /ads pay for this free model|has not loaded them for your recent messages/iu;

function safeThreadUrl(value) {
  if (typeof value !== "string" || !value.trim())
    return "";
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || !/(?:^|\.)capy\.ai$/iu.test(url.hostname))
      return "";
    // 查询参数和片段可能携带令牌或其他会话材料，只保留可导航的 origin/path。
    return redactMessage(`${url.origin}${url.pathname}`);
  } catch {
    return "";
  }
}

function safeWaitedSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86_400)
    return undefined;
  return Math.round(seconds * 10) / 10;
}

export function isAdsNotLoadedMessage(text) {
  return ADS_NOT_LOADED_PATTERN.test(String(text ?? ""));
}

export function isAdsNotLoadedError(value) {
  return isCapyError(value) && value.kind === "ads_not_loaded";
}

export function createAdsNotLoadedError(options = {}) {
  const threadUrl = safeThreadUrl(options?.threadUrl);
  const waitedSec = safeWaitedSeconds(options?.waitedSec);
  const message = waitedSec === undefined && !threadUrl
    ? ADS_NOT_LOADED_MESSAGE
    : `${ADS_NOT_LOADED_PREFIX}`
      + (waitedSec === undefined ? "" : `已等待 ${waitedSec} 秒仍未看到广告卡片，`)
      + `请用官方 Capy 网页或桌面端打开${threadUrl ? `线程 ${threadUrl}` : "这条线程"}，看到广告卡片后再试，`
      + ADS_NOT_LOADED_ALTERNATIVE;
  return new CapyError("ads_not_loaded", message, { detail: ADS_NOT_LOADED_DETAIL });
}

export function adsNotLoadedError(options = {}) {
  return createAdsNotLoadedError(options);
}

export function mapUpstream(status, body, fallback = "", retryAfterMs) {
  const tag = tagOf(body);
  const code = codeOf(body);
  const message = messageOf(body) || (typeof fallback === "string" && fallback.trim()) || `Capy upstream error (HTTP ${status})`;
  if (isAdsNotLoadedMessage(message))
    return adsNotLoadedError();
  if (tag === ACCOUNT_SUSPENDED_TAG || code === ACCOUNT_SUSPENDED_TAG || code === "AccountSuspended") {
    return accountSuspendedError();
  }
  if (status === 401 || tag === "capy/Unauthorized") {
    return new CapyError("session_expired", "Capy 登录已失效，请重新登录", { detail: message });
  }
  if (status === 402 || tag === "capy/PaidFeatureUnavailable") {
    return new CapyError("insufficient_quota", message || "Capy 额度不足", { detail: tag });
  }
  if (status === 403 || tag === "capy/Forbidden") {
    if (/region_unsupported|RegionUnsupported/iu.test(`${tag} ${code} ${message}`)) {
      return new CapyError("region_unsupported", message || "Capy 在当前地区不可用", { detail: code || tag });
    }
    return new CapyError("upstream_error", message || "Capy 拒绝了这个请求", { status: 403, detail: tag });
  }
  if (status === 429 || tag === "capy/RateLimited") {
    return new CapyError("rate_limited", message || "Capy 限流", {
      detail: tag,
      ...typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}
    });
  }
  if (status === 404 || status === 410 || tag.endsWith("NotFound")) {
    if (/model/iu.test(tag) || /model/iu.test(code)) {
      return new CapyError("model_not_found", message || "Capy 模型不存在", { detail: tag });
    }
    return new CapyError("upstream_error", message || "Capy 资源不存在", { status: 502, detail: tag || "NotFound" });
  }
  if (status === 400 && /ModelSelection/iu.test(tag)) {
    return new CapyError("model_not_found", message || "Capy 不接受这个模型", { detail: tag });
  }
  if (status === 400 && /AuditFailed|audit/iu.test(`${tag} ${code} ${message}`)) {
    return new CapyError("audit_blocked", message || "内容被 Capy 风控拦截", { detail: tag });
  }
  if (status === 400) {
    if (body === null && (typeof fallback !== "string" || !fallback.trim())) {
      return new CapyError("rate_limited", "Capy 建线程请求过频被限流（上游空响应体 400），请稍后重试", {
        status: 429,
        detail: "empty_400_rate_limit",
        ...typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}
      });
    }
    return new CapyError("invalid_request", message || "Capy 认为请求不合法", { detail: tag });
  }
  if (status === 409) {
    return new CapyError("concurrency_conflict", message || "Capy 并发冲突", { detail: tag });
  }
  if (status === 503 || tag === "capy/StreamUnavailable") {
    return new CapyError("upstream_unavailable", message || "Capy 流服务不可用", { detail: tag });
  }
  if (status >= 500) {
    return new CapyError("upstream_unavailable", message || `Capy 上游错误（HTTP ${status}）`, { detail: tag });
  }
  return new CapyError("upstream_error", message, { detail: tag });
}

function tagOf(body) {
  if (!body || typeof body !== "object")
    return "";
  const tag = body._tag;
  return typeof tag === "string" ? tag : "";
}

function codeOf(body) {
  if (!body || typeof body !== "object")
    return "";
  const record = body;
  if (typeof record.code === "string")
    return record.code;
  const nested = record.error;
  if (nested && typeof nested === "object" && typeof nested.code === "string")
    return nested.code;
  return "";
}

export function retryAfterSeconds(error) {
  if (!isCapyError(error))
    return null;
  const ms = error.retryAfterMs;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0)
    return null;
  return Math.ceil(ms / 1000);
}

function messageOf(body) {
  if (!body || typeof body !== "object")
    return "";
  const message = body.message;
  return typeof message === "string" ? message.trim() : "";
}

export function toOpenAiError(error) {
  if (error?.name === "AbortError")
    error = new CapyError("upstream_error", "请求已取消", { status: 499 });
  const kind = isCapyError(error) ? error.kind : "internal_error";
  const status = publicStatusOf(error, kind);
  const message = publicErrorMessage(error, kind, status);
  return {
    error: {
      message,
      type: openAiErrorType(status),
      code: publicCodeOf(kind),
      status,
      ...(status === 409 && isCapyError(error) && error.retryable === false ? { retryable: false } : {})
    }
  };
}

export function publicErrorMessage(error, knownKind, knownStatus) {
  const kind = knownKind ?? (isCapyError(error) ? error.kind : "internal_error");
  const status = knownStatus ?? publicStatusOf(error, kind);
  const raw = error instanceof Error ? error.message : error;
  const message = typeof raw === "string" ? redactMessage(raw) : "";
  if (isAccountSuspended(error)
      || (isAdsNotLoadedError(error) && error.detail === ADS_NOT_LOADED_DETAIL)
      || message.includes("处理方法是"))
    return message;
  const hint = (isCapyError(error) ? error.hint : undefined) ?? errorGuidance(error, kind, status, message);
  if (!hint) return message;
  if (!message) return hint;
  return message + (/[。！？.!?]$/u.test(message) ? " " : "。") + hint;
}

function invalidRequestGuidance(status, message) {
  if (status === 405) return "请用 POST 发送 JSON 请求体。";
  if (status === 413 || /^请求体超过/u.test(message))
    return "请减少本次发送的历史消息和附件大小，保留本轮问题及必要背景。";
  if (/^(?:MAGPIE_CAPY_WORKSPACE|workspace)/u.test(message))
    return "请检查工作区配置中的目录、字段类型和 JSON 格式。";
  if (/^请求体/u.test(message))
    return "请检查 JSON 语法，确保请求体是对象，并使用 application/json。";
  if (/^(?:远程)?附件.*超过/u.test(message))
    return "请压缩或拆分过大的文件，分批发送附件。";
  if (/^(?:附件|远程附件|下载远程附件|input_file|input_image|image_url)/u.test(message))
    return "请重新选择文件，使用有效的 data URL 或不含登录信息、可公开访问的 HTTPS 地址。";
  if (message === "缺少 model")
    return "请从 GET /models 选择可用模型，把完整 ID 填入 model。";
  if (/^(?:messages|缺少 input|input |仅收到)/u.test(message))
    return "请在 messages 或 input 中提供本轮的实际问题，不能只发送空内容或上下文快照。";
  if (/^Capy Agent 接口不支持自定义/u.test(message)) return "";
  if (/^Capy Agent 接口不支持/u.test(message))
    return "请从请求中移除上述参数，客户端如有相应的高级选项也请关闭。";
  if (/^(?:本插件只支持 n=1|n 必须)/u.test(message))
    return "请移除 n 参数或设为 1。";
  if (/^(?:不支持的 )?response_format/u.test(message))
    return "请使用 text、json_object 或带有效 schema 的 json_schema，也可以移除格式要求。";
  if (/^(?:单个 stop|stop |max_)/u.test(message))
    return "请按提示调整取值，或移除该参数使用默认设置。";
  if (/^(?:本轮 tool_choice|tools |tool\.function)/u.test(message))
    return "请核对 tools 中声明的函数名称和 tool_choice，确认所选模型支持工具调用。";
  if (/工具结果|工具可能已执行/u.test(message))
    return "请核对原会话、工作目录和工具调用编号。先检查文件或进程状态，避免重复操作。";
  if (/^previous_response_id/u.test(message))
    return "请去掉失效的 previous_response_id，改为发送完整对话历史和新问题。";
  if (/^会话引用已失效/u.test(message))
    return "可能的原因是引用已过期或会话已更新。处理方法是核对最新答复，改用有效引用或在新会话中补充背景。";
  if (/^无法核对回退/u.test(message))
    return message.includes("请恢复原历史")
      ? "只发送“继续”无法消除历史冲突。"
      : "请恢复原历史，把修改作为新消息发送，或另开会话补充背景。";
  if (/请(?:先|补充|核对|恢复|另开|携带|重发|检查)/u.test(message)) return "";
  if (/会话|分支|回退|历史|conversation/u.test(message))
    return "请核对所选会话和最新答复，带上完整历史，或在新会话中补充必要背景。";
  return "请按提示检查字段名称、类型和取值。可先只发送模型和一条用户问题，逐项核对可选参数。";
}

function errorGuidance(error, kind, status, message) {
  if (status === 499 || message === "下载远程附件已取消")
    return "本次等待已结束。如有工具在运行，请检查文件或进程状态，取消请求不保证本地操作已停止。";
  if (error?.code === "device_update_required" || /设备隧道要求升级客户端|update-required/iu.test(message))
    return "设备连接要求升级客户端。请更新 Magpie 或 Capy 桌面客户端后再连接，确认版本更新完成后再试。";
  switch (kind) {
    case "invalid_request":
      return invalidRequestGuidance(status, message);
    case "sign_in_required":
    case "session_expired":
      return "请在 Magpie 的 Capy 账号设置中核对账号并重新登录。";
    case "rate_limited": {
      const seconds = retryAfterSeconds(error);
      const wait = seconds === null ? "请稍后再试" : `请至少等待 ${seconds} 秒再试`;
      const reason = message.includes("限流") ? "" : "上游限制了请求频率。";
      return `${reason}${wait}，并减少并发和连续提交。`;
    }
    case "model_not_found":
      return "当前账号无法按该名称唯一选定模型。请刷新 GET /models 列表并使用完整的模型 ID。";
    case "insufficient_quota":
      return "可用额度或套餐权限可能不足。请在 Capy 核对余额、额度恢复时间及模型权限。";
    case "region_unsupported":
      return "当前地区无法使用此服务或模型。请查看 Capy 的可用地区及模型说明。";
    case "ads_not_loaded":
      if (message.includes("打开") && message.includes("广告卡片")) return "";
      return "此模型要求先加载广告。请在官方 Capy 网页或桌面端打开原会话，等待广告卡片出现。";
    case "audit_blocked":
      return "请求未通过上游内容审核。请检查输入和附件是否符合服务规则，如有疑问请联系 Capy 支持。";
    case "concurrency_conflict":
      return "其他请求可能正在更新同一资源。请等它结束，核对最新结果后再继续。";
    case "device_pair_failed":
      return "设备配对未完成。请检查 Capy 当前登录的组织和设备授权状态，按提示重新配对。";
    case "not_implemented":
      return "当前插件支持 GET /models、POST /chat/completions 和 POST /responses，请核对路径和请求方法。";
  }
  if (status === 403)
    return "Capy 拒绝了本次请求。请核对账号所属组织、模型和资源的访问权限。";
  if (kind === "not_found" || error?.detail === "NotFound" || error?.detail === "missing")
    return "未找到可访问的资源。请检查资源是否仍存在，以及当前账号是否有权访问。";
  if (/下载远程附件/u.test(message))
    return "未能下载附件。请检查链接是否已过期、网络是否可用，或直接上传文件。";
  if (/附件上传|文件上传|附件准备/u.test(message))
    return "未能确认附件已上传。请检查网络和文件大小，确认上传状态后再提交。";
  if (/读取会话状态|探测目标/u.test(message))
    return "目前无法判断上一轮是否仍在运行。请先在 Capy 查看会话进度，避免重复提交。";
  if (/设备码批准/u.test(message))
    return "请在 Capy 中确认设备授权是否完成。若配对请求已过期，请重新发起配对。";
  if (/设备.*(?:离线|掉线|隧道|连接失败|运行时已关闭)|没有把线程放到设备/u.test(message))
    return "请检查设备网络和 Magpie 中的 Capy 连接。重连后先核对工具执行结果，避免重复操作。";
  if (/实时通道|需要实时流|WebSocket/u.test(message))
    return "本轮需要实时连接。请检查网络和代理是否支持 WebSocket，待连接恢复后再继续。";
  if (/流.*(?:中断|没有数据)|线程被中止/u.test(message))
    return "本次答复可能不完整。请先检查工具执行结果和会话进度，连接恢复后再从未完成处继续。";
  if (/Capy 内置工具通知/u.test(message))
    return NATIVE_TOOL_CAUTION;
  if (/回退|轮换|会话已|会话有新到|等待期间/u.test(message))
    return "请检查原会话的最新答复和工具状态，确认进度后再继续，避免重复执行。";
  if (kind === "upstream_timeout")
    return "在等待期限内未收到完整响应。请检查网络和上游任务进度，确认工具是否已执行后再继续。";
  if (kind === "upstream_unavailable")
    return "暂时无法完成本次请求。请检查网络及 Capy 服务状态，恢复后先核对上一轮进度。";
  if (kind === "internal_error")
    return "插件处理请求时发生异常。请记录出错时间，查看 Magpie 日志，反馈前请先脱敏。";
  return "Capy 未返回可用结果。请核对原会话和工具进度，若持续出现，请按出错时间检查 Magpie 日志。";
}

function publicCodeOf(kind) {
  return PUBLIC_CODES.has(kind) ? kind : "upstream_error";
}

function publicStatusOf(error, kind) {
  if (kind === "not_found")
    return 502;
  // 已在本地结算的工具结果不能按普通的上游暂不可用重试。
  if (kind === "upstream_unavailable" && error.status === 409 && error.retryable === false)
    return 409;
  if (isCapyError(error) && (kind === "upstream_error" || kind === "invalid_request")) {
    if (kind === "upstream_error" && error.status === 404) return 502;
    return errorStatus(error.status, kind);
  }
  return kind === "concurrency_conflict" ? 409 : defaultStatus(kind);
}

function openAiErrorType(status) {
  if (status === 401)
    return "authentication_error";
  if (status === 400 || status === 404 || status === 422)
    return "invalid_request_error";
  if (status === 429)
    return "rate_limit_error";
  return "upstream_error";
}
