import { usage as buildUsageShape, usageWindow } from "../../quota.mjs";
import { isAuthError } from "../domain/errors.mjs";
import { keyHash } from "./key-hash.mjs";

const DEFAULT_TTL_MS = 60000;

export class UsageUseCase {
  options;
  constructor(options) {
    this.options = options;
  }

  async load(apiKey, signal) {
    const key = `usage:${await keyHash(apiKey)}`;
    const hit = this.options.cache?.get(key);
    if (hit)
      return hit;
    try {
      const [usageData, balance] = await Promise.all([
        this.options.publicApi.usage(apiKey, signal),
        this.options.publicApi.balance(apiKey, signal)
      ]);
      const snapshot = buildUsage(usageData, balance);
      this.options.cache?.set(key, snapshot, this.options.cacheTtlMs ?? DEFAULT_TTL_MS);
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

export function buildUsage(usageData, balance) {
  const data = usageData && typeof usageData === "object" ? usageData : {};
  const wallet = balance && typeof balance === "object" ? balance : {};
  const windows = [];
  const currency = String(wallet.currency ?? "USD").toUpperCase();
  const unlimited = wallet.unlimited === true;
  const remaining = finiteNumber(wallet.remainingDollars);
  const hasRemaining = remaining !== null;
  const resetsAt = isoOf(wallet.periodEnd);
  if (unlimited) {
    windows.push(usageWindow({ name: "余额", used: 0, display: "无限额度", unit: currency }));
  } else if (hasRemaining) {
    const value = remaining;
    windows.push(usageWindow({
      name: "余额",
      used: value > 0 ? 0 : 100,
      display: value > 0 ? `${money(value, currency)} 可用` : "余额已用尽",
      unit: currency,
      ...resetsAt ? { resetsAt } : {}
    }));
  } else {
    // Capy 对纯免费/广告模型账号的 /usage/balance 返回 remainingDollars:null 等全空字段。
    // 这里“没有返回余额”不是“余额用掉 100%”：以前写 used:100 会在 Magpie 额度页显示
    // “余额 100% (余额未知)”，看起来像余额耗尽。改为 0% 的可用态并写明原因；窗口仍带
    // used，保证 usage() 的路由判定不会把这个账号当成“无额度信息”。
    windows.push(usageWindow({
      name: "余额",
      used: 0,
      display: "未返回余额 · 免费模型可用",
      unit: currency,
      ...resetsAt ? { resetsAt } : {}
    }));
  }
  const tokens = tokensText(data.tokens, data.from);
  if (tokens) {
    windows.push(usageWindow({ name: "Token", used: 0, aside: true, display: tokens, unit: "tokens" }));
  }
  return buildUsageShape({
    windows,
    ...unlimited ? { plan: "Unlimited" } : {},
    ...hasRemaining ? { balance: money(remaining, currency) } : {}
  });
}

export function withDeviceWindow(snapshot, device) {
  // 设备在线状态不是额度：aside 窗口不参与路由，used 固定 0。以前未连接时写 used:100
  // 会让 Magpie 显示“无头设备 100% (未连接…)”，看起来像额度用尽。
  const deviceWindow = usageWindow({
    name: "无头设备",
    used: 0,
    aside: true,
    display: device.connected ? `已连接${device.name ? ` · ${device.name}` : ""}` : "未连接（点击对话后自动连接）"
  });
  return buildUsageShape({
    ...snapshot,
    windows: [...(snapshot.windows ?? []), deviceWindow]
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
  return `${period}${inputText} / 输出 ${compact(output)} tokens`;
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
  if (typeof value === "number") {
    return new Date(value > 1000000000000 ? value : value * 1000).toISOString();
  }
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function finiteNumber(value) {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim())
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
