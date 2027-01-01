#!/usr/bin/env node
// 为 DSH 安装/卸载 Magpie 托管 MCP 服务器的 on-demand（按需装载）配置。
//
// 用法：
//   node scripts/setup-dsh-mcp-on-demand.mjs                       # 安装/更新（幂等）
//   node scripts/setup-dsh-mcp-on-demand.mjs --dsh-dir <dir>       # 指定 DSH 应用目录
//   node scripts/setup-dsh-mcp-on-demand.mjs --uninstall           # 卸载
//   可选环境变量：DSH_HOME（默认 ~/.dsh）、DSH_MCP_PROFILE（默认 desktop）、DSH_APP_DIR
//
// 原理：写入 DSH 官方 home 级补丁 ~/.dsh/cordis.patch.yml（在 profile cordis.patch.yml 之后加载），
// 只管理标记块 # >>> capybridge-mcp-on-demand ... # <<< capybridge-mcp-on-demand 内的内容。
// 条目 config 由 ~/.dsh/mcp-on-demand-patch.cjs 实时读取 Magpie 写入 profile 的最新配置，
// 仅追加 toolLoading: "on-demand"，不丢 url/headers/command/env；不需要修改任何 node_modules。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const profile = process.env.DSH_MCP_PROFILE || "desktop";
const profilePatchFile = path.join(home, "profiles", profile, "cordis.patch.yml");
const homePatchFile = path.join(home, "cordis.patch.yml");
const helperFile = path.join(home, "mcp-on-demand-patch.cjs");
const MARK_START = "# >>> capybridge-mcp-on-demand (managed by scripts/setup-dsh-mcp-on-demand.mjs)";
const MARK_END = "# <<< capybridge-mcp-on-demand";
const NO_FINAL_NEWLINE = "# patch-file: no-final-newline";
const uninstall = process.argv.includes("--uninstall");

function optionValue(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return "";
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} 需要目录参数`);
  return path.resolve(value).replaceAll("\\", "/");
}

const explicitDshDir = optionValue("--dsh-dir");

const HELPER_LINES = [
  "// 由 ~/.dsh/cordis.patch.yml 的 !!js 调用：实时读取 profile cordis.patch.yml 里 Magpie 写入的",
  "// mcp-client 原始 config，原样保留 url/headers/command/env，仅追加 toolLoading: 'on-demand'。",
  "const fs = require('node:fs')",
  "const os = require('node:os')",
  "const path = require('node:path')",
  "const { createRequire } = require('node:module')",
  "",
  "function loadYaml(explicitDir) {",
  "  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')",
  "  const profile = process.env.DSH_MCP_PROFILE || 'desktop'",
  "  const candidates = [",
  "    process.env.DSH_APP_DIR || '',",
  "    process.resourcesPath ? path.join(process.resourcesPath, 'app', 'dsh') : '',",
  "    process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DSH', 'resources', 'app', 'dsh') : '',",
  "    process.platform === 'darwin' ? path.join('/Applications', 'DSH.app', 'Contents', 'Resources', 'app', 'dsh') : '',",
  "    explicitDir || '',",
  "    path.join(home, 'profiles', profile),",
  "  ].filter(Boolean)",
  "  for (const dir of candidates) {",
  "    try { return createRequire(path.join(dir, 'package.json'))('yaml') } catch {}",
  "  }",
  "  throw new Error('mcp-on-demand-patch: 找不到 yaml 包')",
  "}",
  "",
  "function findMcpEntry(list, entryId) {",
  "  if (!Array.isArray(list)) return undefined",
  "  for (const patch of list) {",
  "    if (!patch || typeof patch !== 'object') continue",
  "    const groups = []",
  "    if (Array.isArray(patch.insert)) groups.push(patch.insert)",
  "    if (Array.isArray(patch.config)) groups.push(patch.config)",
  "    for (const group of groups) {",
  "      for (const item of group) {",
  "        if (item && item.id === entryId && item.name === '@deepseek-ai/dsh-mcp-client') return item",
  "        if (item && Array.isArray(item.config)) {",
  "          const nested = findMcpEntry([{ config: item.config }], entryId)",
  "          if (nested) return nested",
  "        }",
  "      }",
  "    }",
  "  }",
  "  return undefined",
  "}",
  "",
  "module.exports = function mcpToolLoadingConfig(entryId, explicitDir) {",
  "  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')",
  "  const profile = process.env.DSH_MCP_PROFILE || 'desktop'",
  "  const file = path.join(home, 'profiles', profile, 'cordis.patch.yml')",
  "  const text = fs.readFileSync(file, 'utf8')",
  "  const YAML = loadYaml(explicitDir)",
  "  const doc = YAML.parseDocument(text, {",
  "    customTags: [{ tag: 'tag:yaml.org,2002:js', identify: () => true, resolve: (v) => String(v == null ? '' : v) }],",
  "  })",
  "  if (doc.errors && doc.errors.length > 0) throw new Error('mcp-on-demand-patch: 解析失败: ' + doc.errors[0].message)",
  "  const item = findMcpEntry(doc.toJS(), entryId)",
  "  if (!item) return undefined",
  "  const config = item.config && typeof item.config === 'object' ? JSON.parse(JSON.stringify(item.config)) : {}",
  "  config.toolLoading = 'on-demand'",
  "  return config",
  "}",
  "",
];

function discoverMagpieMcpIds() {
  if (!fs.existsSync(profilePatchFile)) throw new Error(`profile cordis.patch.yml 不存在: ${profilePatchFile}`);
  const lines = fs.readFileSync(profilePatchFile, "utf8").split(/\r?\n/u);
  const ids = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*-\s*id:\s*["']?(magpie-mcp-[a-zA-Z0-9_-]+)["']?\s*$/u.exec(lines[i]);
    if (!m) continue;
    const windowText = lines.slice(i, i + 4).join("\n");
    if (windowText.includes("@deepseek-ai/dsh-mcp-client") && !ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

function readHomeText() {
  return fs.existsSync(homePatchFile) ? fs.readFileSync(homePatchFile, "utf8") : null;
}

function withoutManagedBlock(text) {
  if (text === null) return { rest: "", eol: "\n", found: false };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/(?<=\n)/u);
  let start = -1, end = -1;
  for (const [index, line] of lines.entries()) {
    const marker = line.trimEnd();
    if (marker === MARK_START) {
      if (start !== -1) throw new Error("重复的 on-demand 托管块");
      start = index;
    } else if (marker === MARK_END) {
      if (start === -1 || end !== -1) throw new Error("on-demand 托管块结束标记异常");
      end = index;
    }
  }
  if (start !== -1 && end === -1) throw new Error("on-demand 托管块缺少结束标记");
  if (start === -1) return { rest: text, eol, found: false };
  const noFinalNewline = lines[start + 1]?.trimEnd() === NO_FINAL_NEWLINE;
  lines.splice(start, end - start + 1);
  if (noFinalNewline && start > 0 && lines[start - 1].endsWith(eol))
    lines[start - 1] = lines[start - 1].slice(0, -eol.length);
  return { rest: lines.join(""), eol, found: true };
}

if (uninstall) {
  const { rest, found } = withoutManagedBlock(readHomeText());
  if (found && rest.length === 0) fs.rmSync(homePatchFile, { force: true });
  else if (found) fs.writeFileSync(homePatchFile, rest, "utf8");
  fs.rmSync(helperFile, { force: true });
  console.log(`已卸载 home patch 标记块与助手（若 home patch 文件已清空则一并删除）。重启 DSH 后恢复默认 eager。`);
  process.exit(0);
}

const ids = discoverMagpieMcpIds();
if (ids.length === 0) throw new Error(`在 ${profilePatchFile} 未找到 Magpie MCP 条目（magpie-mcp-*），无需配置`);
fs.writeFileSync(helperFile, HELPER_LINES.join("\n"), "utf8");

const previous = readHomeText();
const { rest, eol } = withoutManagedBlock(previous);
const noFinalNewline = rest.length > 0 && !rest.endsWith("\n");
const block = [
  MARK_START,
  ...(noFinalNewline ? [NO_FINAL_NEWLINE] : []),
  "# 在 profile cordis.patch.yml 之后由 DSH 加载；实时读取 Magpie 最新 config，只追加 toolLoading: on-demand。",
];
const homeAbs = homePatchFile.replaceAll("\\", "/");
for (const id of ids) {
  block.push(`- id: ${id}`, `  name: "@deepseek-ai/dsh-mcp-client"`);
  const explicitArg = explicitDshDir ? `, ${JSON.stringify(explicitDshDir).replaceAll('"', '\\"')}` : "";
  block.push(`  config: !!js "process.getBuiltinModule('node:module').createRequire('file:///${homeAbs}')('./mcp-on-demand-patch.cjs')('${id}'${explicitArg})"`);
}
block.push(MARK_END);
const managed = block.join(eol) + eol;
const next = rest + (noFinalNewline ? eol : "") + managed;
fs.writeFileSync(homePatchFile, next, "utf8");
console.log(`已写入 ${homePatchFile}（${ids.length} 个条目：${ids.join(", ")}）与 ${helperFile}。重启 DSH 后生效。`);
