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

// 安装器与生成的独立 CJS 使用同一份读取逻辑。只解析 YAML，配置中的 !!js 保留为文本。
function readMcpEntries(require, explicitDir) {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createRequire } = require("node:module");
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const profile = path.join(home, "profiles", process.env.DSH_MCP_PROFILE || "desktop");
  const file = path.join(profile, "cordis.patch.yml");
  const text = fs.readFileSync(file, "utf8");

  function tryLoadYaml() {
    const candidates = [
      explicitDir, process.env.DSH_APP_DIR,
      process.resourcesPath && path.join(process.resourcesPath, "app", "dsh"),
      process.platform === "win32" && path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DSH', 'resources', 'app', 'dsh'),
      process.platform === "darwin" && path.join('/Applications', 'DSH.app', 'Contents', 'Resources', 'app', 'dsh'),
      profile,
    ];
    // 独立运行安装器时也可从 DSH 的 CLI 入口定位同一安装下的应用依赖。
    for (const dir of (process.env.PATH || "").split(path.delimiter)) {
      if (path.isAbsolute(dir) && /[\\/]runtime[\\/]cli[\\/]bin[\\/]?$/iu.test(dir)
          && fs.existsSync(path.join(dir, process.platform === "win32" ? "dsh.cmd" : "dsh")))
        candidates.push(path.resolve(dir, "../../../app/dsh"));
    }
    for (const dir of candidates.filter(Boolean)) {
      try { return createRequire(path.resolve(dir, "package.json"))("yaml"); } catch {}
    }
    try { return require("yaml"); } catch {}
    return null;
  }

  // 无 yaml 依赖的环境（如独立安装或纯净 CI）走结构化子集解析，与 yaml.parseDocument 保持同样遍历语义。
  function parseYamlSubset(source) {
    function stripComment(line) {
      let quote = "";
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
          if (quote === '"' && ch === "\\") { i++; continue; }
          if (quote === "'" && ch === "'" && line[i + 1] === "'") { i++; continue; }
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "#" && (i === 0 || /\s/u.test(line[i - 1]))) {
          return line.slice(0, i);
        }
      }
      return line;
    }
    function splitFlow(inner) {
      const parts = [];
      let start = 0, depth = 0, quote = "";
      for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quote) {
          if (quote === '"' && ch === "\\") { i++; continue; }
          if (quote === "'" && ch === "'" && inner[i + 1] === "'") { i++; continue; }
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "{" || ch === "[") {
          depth++;
        } else if (ch === "}" || ch === "]") {
          depth--;
        } else if (ch === "," && depth === 0) {
          parts.push(inner.slice(start, i));
          start = i + 1;
        }
      }
      const tail = inner.slice(start);
      if (tail.trim()) parts.push(tail);
      return parts;
    }
    function splitKeyValue(raw) {
      if (raw.startsWith("{") || raw.startsWith("[")) return null;
      let quote = "";
      for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (quote) {
          if (quote === '"' && ch === "\\") { i++; continue; }
          if (quote === "'" && ch === "'" && raw[i + 1] === "'") { i++; continue; }
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ":" && (i + 1 === raw.length || /\s/u.test(raw[i + 1]))) {
          const key = parseScalar(raw.slice(0, i).trim());
          return [String(key), raw.slice(i + 1).trim()];
        }
      }
      return null;
    }
    function parseScalar(raw) {
      const text = raw.replace(/^!![a-zA-Z0-9_:-]+\s+/u, "").trim();
      if (!text || text === "null" || text === "~") return null;
      if (text === "true") return true;
      if (text === "false") return false;
      if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(text)) return Number(text);
      if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
        try { return JSON.parse(text); } catch { return text.slice(1, -1); }
      }
      if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
        return text.slice(1, -1).replaceAll("''", "'");
      }
      if (text.startsWith("[") && text.endsWith("]")) {
        return splitFlow(text.slice(1, -1)).map(part => parseScalar(part));
      }
      if (text.startsWith("{") && text.endsWith("}")) {
        const obj = {};
        for (const part of splitFlow(text.slice(1, -1))) {
          const kv = splitKeyValue(part.trim());
          if (kv) obj[kv[0]] = parseScalar(kv[1]);
        }
        return obj;
      }
      return text;
    }
    const lines = [];
    for (const rawLine of source.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
      const clean = stripComment(rawLine).trimEnd();
      if (!clean.trim()) continue;
      const indent = clean.length - clean.trimStart().length;
      lines.push({ indent, text: clean.trimStart() });
    }
    let pos = 0;
    function parseBlock(minIndent) {
      if (pos >= lines.length || lines[pos].indent < minIndent) return null;
      const base = lines[pos].indent;
      if (lines[pos].text === "-" || lines[pos].text.startsWith("- ")) {
        const arr = [];
        while (pos < lines.length && lines[pos].indent === base
            && (lines[pos].text === "-" || lines[pos].text.startsWith("- "))) {
          const rest = lines[pos].text.slice(1).trimStart();
          const itemIndent = base + 2;
          pos++;
          if (!rest) {
            arr.push(parseBlock(base + 1));
            continue;
          }
          const kv = splitKeyValue(rest);
          if (!kv) {
            arr.push(parseScalar(rest));
            continue;
          }
          const obj = {};
          obj[kv[0]] = kv[1] ? parseScalar(kv[1]) : parseBlock(itemIndent + 1);
          while (pos < lines.length && lines[pos].indent >= itemIndent) {
            const sub = splitKeyValue(lines[pos].text);
            if (!sub) break;
            const subIndent = lines[pos].indent;
            pos++;
            obj[sub[0]] = sub[1] ? parseScalar(sub[1]) : parseBlock(subIndent + 1);
          }
          arr.push(obj);
        }
        return arr;
      }
      const obj = {};
      while (pos < lines.length && lines[pos].indent === base) {
        const kv = splitKeyValue(lines[pos].text);
        if (!kv) break;
        pos++;
        obj[kv[0]] = kv[1] ? parseScalar(kv[1]) : parseBlock(base + 1);
      }
      return obj;
    }
    return parseBlock(0);
  }

  const yamlPkg = tryLoadYaml();
  let root;
  if (yamlPkg) {
    const doc = yamlPkg.parseDocument(text, {
      customTags: [{ tag: "tag:yaml.org,2002:js", identify: () => true, resolve: value => String(value ?? "") }],
    });
    if (doc.errors.length) throw new Error("mcp-on-demand-patch: profile YAML 解析失败");
    root = doc.toJS();
  } else {
    root = parseYamlSubset(text);
  }
  const entries = new Map();
  const visited = new Set();
  function visit(list) {
    if (!Array.isArray(list) || visited.has(list)) return;
    visited.add(list);
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      if (item.name === "@deepseek-ai/dsh-mcp-client" && typeof item.id === "string"
          && /^magpie-mcp-[a-zA-Z0-9_-]+$/u.test(item.id) && !entries.has(item.id))
        entries.set(item.id, item);
      visit(item.insert);
      visit(item.config);
    }
  }
  visit(root);
  return entries;
}

const helperSource = [
  '"use strict";',
  readMcpEntries.toString(),
  'module.exports = function mcpToolLoadingConfig(entryId, explicitDir) {',
  '  const item = readMcpEntries(require, explicitDir).get(entryId);',
  '  if (!item) return undefined;',
  '  const config = item.config && typeof item.config === "object" ? item.config : {};',
  '  return { ...config, toolLoading: "on-demand" };',
  '}',
  '',
].join("\n");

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

const ids = [...readMcpEntries(createRequire(import.meta.url), explicitDshDir).keys()];
if (ids.length === 0) throw new Error(`在 ${profilePatchFile} 未找到 Magpie MCP 条目（magpie-mcp-*），无需配置`);
fs.writeFileSync(helperFile, helperSource, "utf8");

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
