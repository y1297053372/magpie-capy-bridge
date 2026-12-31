#!/usr/bin/env node
// node scripts/doctor.mjs [--offline] [--json]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CAPY_UPDATE_MANIFEST_URL, FALLBACK_DESKTOP_VERSION, parseManifestVersion
} from "../src/capy/adapters/capy/client-version.mjs";
import { resolveStoreBackend } from "../src/capy/adapters/capy/store-factory.mjs";
import { detectSqliteRuntime } from "../src/capy/adapters/platform/sqlite-adapter.mjs";

const NODE_RANGE = "^22.19.0 || >=24.0.0";
const CACHE_FILES = ["desktop-version.json", "client-tools.json", "model-catalog.json"];
const CHECKLIST = Object.freeze([
  "仅保留一个占位 stdio MCP",
  "Name: CapyBridge",
  "Key: bridge",
  "Command: node -e 0",
  "Project: All projects",
  "Compact at: 1,048,576（Settings → Models → Catalog → ...）",
  "Instructions: 留空"
]);

function versionNumber(value) {
  return typeof value === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u.test(value) ? value : null;
}

export function runtimeInfo(versions) {
  // Bun 的版本号独立，engines.node 只比较它声明的 Node 兼容版本。
  const nodeVersion = versionNumber(versions.node);
  const [major, minor] = nodeVersion?.split(".").map(Number) ?? [];
  return {
    name: versions.bun ? "bun" : "node",
    version: versions.bun ? versionNumber(versions.bun) : nodeVersion,
    nodeVersion,
    nodeRange: NODE_RANGE,
    nodeSupported: major >= 24 || (major === 22 && minor >= 19)
  };
}

function stateDirectory(env, platform) {
  const override = env.MAGPIE_CAPY_STATE_DIR?.trim();
  if (override) return path.resolve(override);
  // 与 device-host-info.mjs 的 stateDir() 保持一致，不加载设备或登录信息。
  const home = os.homedir();
  const base = platform === "win32" ? env.LOCALAPPDATA || path.join(home, "AppData", "Local")
    : platform === "darwin" ? path.join(home, "Library", "Application Support")
    : env.XDG_STATE_HOME || path.join(home, ".local", "state");
  return path.resolve(base, "magpie-capy-desktop");
}

function inCapyProfile(dir, env) {
  const roaming = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const relative = path.relative(path.resolve(roaming, "Capy"), dir);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function cacheInfo(dir, name, now) {
  const file = path.join(dir, name);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return { status: "skipped" };
    const info = { status: "ok", ageSeconds: Math.max(0, Math.floor((now - stat.mtimeMs) / 1000)) };
    // 仅解析这个小型版本文件。链接、目录、会话和工具缓存都不读取内容。
    if (name === "desktop-version.json" && stat.nlink === 1 && stat.size <= 16384) {
      try {
        info.version = versionNumber(JSON.parse(fs.readFileSync(file, "utf8"))?.version);
      } catch {
        info.version = null;
      }
    }
    return info;
  } catch (error) {
    return { status: error.code === "ENOENT" ? "missing" : "unreadable" };
  }
}

function scanState(env, platform, now) {
  const source = env.MAGPIE_CAPY_STATE_DIR?.trim() ? "MAGPIE_CAPY_STATE_DIR" : "default";
  try {
    const dir = stateDirectory(env, platform);
    if (inCapyProfile(dir, env) || inCapyProfile(fs.realpathSync(dir), env))
      return { source, status: "skipped" };
    const files = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile());
    return {
      source,
      status: "ok",
      sqlite: files.some(entry => entry.name === "conversations.sqlite"),
      threads: files.filter(entry => /^threads-.+\.json$/u.test(entry.name)).length,
      caches: Object.fromEntries(CACHE_FILES.map(name => [name, cacheInfo(dir, name, now)]))
    };
  } catch (error) {
    const status = error.code === "ENOENT" ? "missing" : error.code === "ENOTDIR" ? "notDirectory" : "unreadable";
    return { source, status };
  }
}

function gitBashStatus(env, platform) {
  if (platform !== "win32") return "skipped";
  const roots = [
    env.ProgramFiles || "C:\\Program Files",
    env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs")
  ].filter(Boolean);
  for (const root of roots) {
    for (const executable of ["bin/bash.exe", "usr/bin/bash.exe", "git-bash.exe"]) {
      try {
        if (fs.statSync(path.join(root, "Git", executable)).isFile()) return "ok";
      } catch {}
    }
  }
  return "missing";
}

function proxyEndpoint(raw) {
  // 不回显无法解析的配置、NO_PROXY 列表、userinfo、路径、查询或片段。
  const authority = /^(?:https?|socks(?:4a?|5h?)?):\/\/[^/?#]+/iu.exec(raw)?.[0];
  // 未转义的斜杠、问号等可能把用户名解析成主机。遇到歧义只报告已配置。
  if (!authority || /[\\\r\n\t]/u.test(authority) || raw.lastIndexOf("@") >= authority.length) return null;
  try {
    const url = new URL(raw);
    if (!/^(?:[\w.-]+|\[[a-f0-9:]+\])$/iu.test(url.hostname)) return null;
    const port = url.port || (url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : 1080);
    return `${url.protocol}//${url.hostname}:${port}`;
  } catch {
    return null;
  }
}

export function proxySummary(env) {
  const result = {};
  for (const name of ["MAGPIE_CAPY_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"]) {
    const raw = (env[name] ?? env[name.toLowerCase()])?.trim();
    if (!raw) result[name] = { configured: false };
    else if (name === "NO_PROXY") result[name] = { configured: true };
    else if (/^(?:off|none|false)$/iu.test(raw)) result[name] = { configured: true, disabled: true };
    else result[name] = { configured: true, endpoint: proxyEndpoint(raw) };
  }
  return result;
}

function compareVersion(local, latest) {
  if (!local || !latest) return null;
  const target = latest.split(".").map(Number);
  for (const [index, part] of local.split(".").entries()) {
    if (Number(part) < target[index]) return "older";
    if (Number(part) > target[index]) return "newer";
  }
  return "same";
}

async function checkManifest(fetchImpl) {
  const signal = AbortSignal.timeout(4000);
  try {
    const response = await fetchImpl(CAPY_UPDATE_MANIFEST_URL, {
      signal, credentials: "omit", redirect: "error"
    });
    if (!response.ok) return { status: "unavailable" };
    const latest = versionNumber(parseManifestVersion(await response.text()));
    return latest ? { status: "ok", latest } : { status: "invalid" };
  } catch {
    return { status: signal.aborted ? "timeout" : "unavailable" };
  }
}

export async function collectDiagnostics(env = process.env, options = {}) {
  const platform = options.platform ?? process.platform;
  const driver = detectSqliteRuntime();
  const state = scanState(env, platform, options.now ?? Date.now());
  const cached = state.caches?.["desktop-version.json"].version ?? null;
  const manifest = options.offline ? { status: "offline" } : await checkManifest(options.fetchImpl ?? fetch);
  return {
    runtime: runtimeInfo(process.versions),
    storage: {
      driver, sqliteWal: driver !== "none",
      backend: resolveStoreBackend({ env, runtime: driver })
    },
    state,
    gitBash: gitBashStatus(env, platform),
    proxies: proxySummary(env),
    desktop: {
      ...manifest,
      fallback: FALLBACK_DESKTOP_VERSION,
      cached,
      fallbackComparison: compareVersion(FALLBACK_DESKTOP_VERSION, manifest.latest),
      cachedComparison: compareVersion(cached, manifest.latest)
    },
    checklist: CHECKLIST
  };
}

const STATUS = {
  ok: "正常", missing: "未找到", notDirectory: "不是目录", unreadable: "无法读取", skipped: "已跳过",
  offline: "离线跳过", timeout: "请求超时（4 秒）", unavailable: "请求失败", invalid: "清单版本无效",
  older: "低于线上版本", same: "与线上一致", newer: "高于线上版本"
};

function ageText(seconds) {
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)} 天前`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)} 小时前`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)} 分钟前`;
  return `${seconds} 秒前`;
}

export function formatDoctorReport(report) {
  const { runtime, storage, state, gitBash, proxies, desktop, checklist } = report;
  const bun = runtime.name === "bun" ? `Bun ${runtime.version} · 兼容 ` : "";
  const lines = [
    "CapyBridge 自检",
    `${bun}Node ${runtime.nodeVersion ?? "未知"} · ${runtime.nodeSupported ? "满足" : "不满足"} ${runtime.nodeRange}`,
    `内置 SQLite WAL 驱动${storage.sqliteWal ? "可用" : "不可用"}（未试写） · 预计存储后端 ${storage.backend}`,
    `状态目录（${state.source === "default" ? "默认" : state.source}）${STATUS[state.status]}`
  ];
  if (state.status === "ok") {
    lines.push(`  conversations.sqlite ${state.sqlite ? "存在" : "未找到"} · threads-*.json ${state.threads} 份`);
    for (const [name, info] of Object.entries(state.caches))
      lines.push(`  ${name} ${info.status === "ok" ? ageText(info.ageSeconds) : STATUS[info.status]}`);
  }
  if (gitBash !== "skipped")
    lines.push(`Git Bash ${STATUS[gitBash]} · Windows 上 DSH PowerShell 和 Codex exec_command 执行 POSIX 命令时需要 Git Bash`);
  lines.push("代理配置");
  for (const [name, item] of Object.entries(proxies)) {
    const label = item.disabled ? "已禁用" : item.configured ? "已配置" : "未配置";
    lines.push(`  ${name} ${item.endpoint ?? label}`);
  }
  const comparison = result => result ? `（${STATUS[result]}）` : "";
  lines.push(
    `Capy 桌面版 · 线上 ${desktop.latest ?? STATUS[desktop.status]}`,
    `  本地回退 ${desktop.fallback}${comparison(desktop.fallbackComparison)}`,
    `  本地缓存 ${desktop.cached ?? "无有效版本"}${comparison(desktop.cachedComparison)}`,
    "", "Capy 端必配核对清单", ...checklist.map(item => `  ${item}`)
  );
  return lines.join("\n");
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try {
    const args = process.argv.slice(2);
    const report = await collectDiagnostics(process.env, { offline: args.includes("--offline") });
    console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
  } catch {
    console.error("CapyBridge 自检失败，请核对运行时和状态目录权限。");
    process.exitCode = 1;
  }
}
