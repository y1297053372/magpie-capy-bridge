import { usage as buildUsageShape, usageWindow } from "../../quota.mjs";
import { isAuthError } from "../domain/errors.mjs";
import { keyHash } from "./key-hash.mjs";

const DEFAULT_TTL_MS = 60000;

export class UsageUseCase {
  options;
  constructor(options) {
    this.options = options;
  }

  async load(apiKey, signal, options = {}) {
    // 同一账号可复用两项读数。每次按当前模型目录重新分配窗口。
    const key = `usage:raw:${await keyHash(apiKey)}`;
    const hit = this.options.cache?.get(key);
    try {
      const readings = hit ?? await Promise.all([
        this.options.publicApi.usage(apiKey, signal),
        this.options.publicApi.balance(apiKey, signal)
      ]);
      const snapshot = buildUsage(readings[0], readings[1], options);
      if (!hit)
        this.options.cache?.set(key, readings, this.options.cacheTtlMs ?? DEFAULT_TTL_MS);
      return snapshot;
    } catch (error) {
      if (isAuthError(error))
        throw error;
      return {
        windows: [],
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }
}

function remainingDollars(wallet) {
  for (const field of ["remainingDollars", "balanceDollars", "availableDollars", "creditsDollars"]) {
    const value = finiteNumber(wallet[field]);
    if (value !== null) return value;
  }
  for (const field of ["remainingCents", "balanceCents", "availableCents", "creditsCents"]) {
    const value = finiteNumber(wallet[field]);
    if (value !== null) return value / 100;
  }
  return null;
}

export function buildUsage(usageData, balance, options = {}) {
  const data = usageData && typeof usageData === "object" ? usageData : {};
  const wallet = balance && typeof balance === "object" ? balance : {};
  const freeModelIds = Array.isArray(options.freeModelIds)
    ? [...new Set(options.freeModelIds.filter(id => typeof id === "string").map(id => id.trim()).filter(Boolean))]
    : [];
  const windows = [];
  const currency = String(wallet.currency ?? "USD").toUpperCase();
  const unlimited = wallet.unlimited === true;
  const remaining = remainingDollars(wallet);
  const hasRemaining = remaining !== null;
  const resetsAt = isoOf(wallet.periodEnd);
  const freeWithoutBalance = !unlimited && !hasRemaining && freeModelIds.length > 0;
  const split = !unlimited && hasRemaining && remaining <= 0 && freeModelIds.length > 0;
  if (unlimited) {
    windows.push(usageWindow({ name: "余额", used: 0, display: "无限额度", unit: currency }));
  } else if (hasRemaining) {
    windows.push(usageWindow({
      name: "余额",
      used: remaining > 0 ? 0 : 100,
      display: remaining > 0 ? `${money(remaining, currency)} 可用` : "余额已用尽",
      notModels: split ? freeModelIds : undefined,
      unit: currency,
      resetsAt
    }));
  } else if (!freeWithoutBalance) {
    // 没有模型目录时沿用旧卡片。未知余额不能按耗尽处理。
    windows.push(usageWindow({
      name: "余额",
      used: 0,
      display: "未返回余额 · 免费模型可用",
      unit: currency,
      resetsAt
    }));
  }
  if (freeWithoutBalance || split) {
    // 免费模型必须单独参与路由，不能继承付费余额的耗尽状态或重置时间。
    windows.push(usageWindow({
      name: "免费模型",
      used: 0,
      display: "免费/广告模型可用",
      models: split || options.hasPaidModels === true ? freeModelIds : undefined
    }));
  }
  const tokens = tokensText(data.tokens, data.from);
  if (tokens) {
    // 旧调用方依赖 display 的完整单位。提供模型目录时只在 unit 标注一次。
    const display = freeModelIds.length || typeof options.hasPaidModels === "boolean" ? tokens : `${tokens} tokens`;
    windows.push(usageWindow({ name: "Token", used: 0, aside: true, display, unit: "tokens" }));
  }
  return buildUsageShape({
    windows,
    ...unlimited ? { plan: "Unlimited" } : freeWithoutBalance ? { plan: "Free (Ads)" } : {},
    ...hasRemaining ? { balance: money(remaining, currency) } : {}
  });
}

const MCP_MISSING_DISPLAY = {
  not_found: "未配置（缺 bridge）",
  disabled: "未启用（bridge）",
  wrong_transport: "非 STDIO（bridge）",
  project_scoped: "仅限单项目（bridge）",
};

function insertBeforeToken(windows, items) {
  const tokenIndex = windows.findIndex(w => w.name === "Token" && w.aside === true);
  if (tokenIndex < 0) return [...windows, ...items];
  return [...windows.slice(0, tokenIndex), ...items, ...windows.slice(tokenIndex)];
}

export function withSetupWindows(snapshot, inspection) {
  if (!inspection || !snapshot.windows?.some(w => !w.aside && (w.used !== undefined || w.balance !== undefined)))
    return snapshot;
  const extra = [];
  const { mcp, compactAt } = inspection;
  // 配齐项自动隐藏，仅在缺失时展示对应提醒，减少多账号列表噪音。
  if (mcp?.status === "missing") {
    extra.push(usageWindow({
      name: "占位 MCP",
      used: 0,
      aside: true,
      display: MCP_MISSING_DISPLAY[mcp.reason] ?? "未配置（bridge）",
    }));
  }
  if (compactAt?.status === "missing") {
    extra.push(usageWindow({
      name: "压缩上限",
      used: 0,
      aside: true,
      display: compactAt.maxCompactAt > 0
        ? `未调高（${compactAt.maxCompactAt.toLocaleString("en-US")}）`
        : "未调高（默认 400,000）",
    }));
  }
  if (!extra.length) return snapshot;
  return buildUsageShape({
    ...snapshot,
    windows: insertBeforeToken(snapshot.windows, extra),
  });
}

export function withDeviceWindow(snapshot, device) {
  // 读取失败时保留空窗口，避免只剩不参与路由的设备提示。
  if (!snapshot.windows?.some(w => !w.aside && (w.used !== undefined || w.balance !== undefined)))
    return snapshot;
  const status = device.mcpSyncStatus;
  const display = !device.connected
    ? "未连接 · 对话时自动连接"
    : status === "synced"
      ? `已连接${device.name ? ` · ${device.name}` : ""} · MCP 已同步`
      : status === "missing"
        ? `已连接${device.name ? ` · ${device.name}` : ""} · 未检测到 MCP 同步（请在 Capy 配 bridge 占位 MCP）`
        : `已连接${device.name ? ` · ${device.name}` : ""}`;
  const deviceWindow = usageWindow({
    name: "无头设备",
    used: 0,
    aside: true,
    display
  });
  return buildUsageShape({
    ...snapshot,
    windows: insertBeforeToken(snapshot.windows, [deviceWindow])
  });
}

export function money(value, currency = "USD") {
  const symbol = currency === "USD" ? "$" : `${currency} `;
  if (!Number.isFinite(value))
    return `${symbol}0`;
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  const body = Number.isInteger(abs) ? String(abs) : abs.toFixed(2);
  return `${sign}${symbol}${body}`;
}

function tokensText(tokens, from) {
  const input = tokenNumber(tokens?.inputTokens);
  const output = tokenNumber(tokens?.outputTokens);
  if (input === null && output === null)
    return "";
  const compact = (value) => {
    if (value === null)
      return "0";
    if (value >= 1e6)
      return `${(value / 1e6).toFixed(1)}M`;
    if (value >= 1000)
      return `${(value / 1000).toFixed(1)}k`;
    return String(value);
  };
  const cacheRead = tokenNumber(tokens?.cacheReadTokens);
  const cacheWrite = tokenNumber(tokens?.cacheWriteTokens);
  const inputText = cacheRead !== null && cacheRead > 0
    ? `输入 ${compact(input)}（缓存读 ${compact(cacheRead)}${cacheWrite !== null && cacheWrite > 0 ? ` / 写 ${compact(cacheWrite)}` : ""}）`
    : `输入 ${compact(input)}`;
  const period = periodLabel(from);
  return `${period}${inputText} / 输出 ${compact(output)}`;
}

// usage.from 是当前统计周期的起点（实测为当月 1 日 00:00 UTC），显示成“自 12/01”。
function periodLabel(from) {
  if (!from) return "";
  const date = new Date(from);
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `自 ${month}/${day} `;
}

function isoOf(value) {
  if (value === null || value === undefined || value === "")
    return;
  const date = new Date(typeof value === "number"
    ? (value > 1000000000000 ? value : value * 1000)
    : String(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function finiteNumber(value) {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value.trim()))
    return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function tokenNumber(value) {
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== "string" || !/^\d+$/u.test(value.trim()))
    return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}
