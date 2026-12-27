import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { JamSession } from "./jam-session.mjs";

const BRIDGEABLE = new Set(["bash", "shell", "read", "write", "edit", "apply_patch", "file_read", "file_write", "mcp_call"]);

const KIND_OF = {
  bash: "run",
  shell: "run",
  powershell: "run",
  read: "read",
  file_read: "read",
  write: "write",
  file_write: "write",
  edit: "edit",
  apply_patch: "patch",
  mcp_call: "mcp"
};

const ALIASES = {
  run: ["execute_command", "run_command", "run_shell_command", "run_terminal_cmd", "shell_exec", "execute_bash", "terminal", "shell", "bash", "pwsh", "powershell", "exec", "command", "execute", "run"],
  read: ["read_file", "file_read", "view_file", "read_text_file", "open_file", "cat", "read", "view"],
  write: ["write_file", "file_write", "create_file", "write_to_file", "save_file", "write_file_content", "write"],
  edit: ["edit_file", "replace_in_file", "str_replace_editor", "str_replace", "edit", "modify_file"],
  patch: ["apply_patch", "patch_file", "patch"]
};

const KEYWORDS = {
  run: { hit: /(exec|command|shell|bash|terminal|pwsh|powershell)/u, miss: /(read|write|edit|patch|list|glob|search)/u },
  read: { hit: /(read|cat|view|open|load|head|tail)/u, miss: /(write|save|create|edit|patch|replace|delete|remove)/u },
  write: { hit: /(write|save|create|put|append)/u, miss: /(read|edit|patch|replace|delete|remove|list)/u },
  edit: { hit: /(edit|replace|modify|update|str_replace)/u, miss: /(read|write|create|delete|remove|list)/u },
  patch: { hit: /(patch|diff)/u, miss: /(read|write|create|delete|remove|list)/u }
};

const ARG_KEYS = {
  command: ["command", "cmd", "shell_command", "script", "input", "code", "command_line"],
  path: ["path", "file_path", "filepath", "filename", "file", "target_file", "absolute_path"],
  content: ["content", "text", "file_text", "contents", "new_content", "data"],
  old: ["old_string", "oldString", "old_text", "oldText", "find", "search", "pattern"],
  new: ["new_string", "newString", "new_text", "newText", "replace", "replacement", "replace_with"],
  patch: ["patch", "diff", "patch_text", "input"],
  offset: ["offset", "start_line", "startLine", "from"],
  limit: ["limit", "lines", "num_lines", "numLines", "count", "to"],
  timeout: ["timeout", "timeout_ms", "timeoutMs"],
  cwd: ["cwd", "workdir", "working_directory", "directory"]
};

const REQUIRED_NONEMPTY = /(path|file|command|cmd|old|patch|query|name)/iu;

function normalizeName(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

export const PROXY_TOOL_NAME = "capy_bridge_call";
// 给 Capy 投影的固定代理工具：Capy 云端只在新 run 开局同步一次 MCP 工具列表，之后 DSH 本地
// lazy 解锁（BCDP）或 load_tools 装载的新工具不会进入 Capy 工具表。模型通过该固定工具按名
// 调用或 describe 查询参数，桥直接分发到当前 context.clientTools，绕开列表快照冻结。
export const PROXY_TOOL_DEFINITION = {
  name: PROXY_TOOL_NAME,
  description: "Call or describe any client (DSH) tool currently available in this session, including tools unlocked or loaded dynamically after the session started (for example bcdp_* tools after bcdp_help, or MCP tools after load_tools) that may not appear in your tool list yet.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact client tool name, for example bcdp_navigate or mcp__github__search_code." },
      describe: { type: "boolean", description: "Set true to return the target tool's description and inputSchema without executing it." },
      arguments: { type: "object", description: "Arguments matching the target tool's inputSchema (required when calling)." }
    },
    required: ["name"]
  }
};
const PROXY_NATIVE_NAMES = new Set(["read", "write", "edit", "apply_patch", "pwsh", "powershell", "bash", "shell", "read_image", "readimage", "execute"]);

function isProxyToolName(name) {
  const value = String(name ?? "").trim();
  return value === PROXY_TOOL_NAME || value.endsWith(`.${PROXY_TOOL_NAME}`) || value.endsWith(`__${PROXY_TOOL_NAME}`);
}

export function redirectWorktreePathInCommand(command, worktreeRoot, clientRoot) {
  const text = String(command ?? "");
  const from = String(worktreeRoot ?? "").trim();
  const to = String(clientRoot ?? "").trim();
  if (!text || !from || !to || from === to)
    return text;
  const normalizedFrom = from.replaceAll("\\", "/").toLowerCase();
  // 只重定向 Capy 自动创建的临时 worktree 目录（含 .capy/worktrees），不碰用户自定义路径。
  if (!normalizedFrom.includes("/.capy/worktrees/"))
    return text;
  const forwardFrom = from.replaceAll("\\", "/");
  const forwardTo = to.replaceAll("\\", "/");
  let out = text.split(from).join(to);
  out = out.split(forwardFrom).join(forwardTo);
  return out;
}

function sha256Of(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function ok(result) {
  return { status: "succeeded", result };
}

function fail(code, message) {
  return { status: "failed", error: { code, message } };
}

function failureResult(message) {
  return { kind: "failure", message: String(message ?? "工具执行失败"), isError: true };
}

export function parseClientTools(tools) {
  if (!Array.isArray(tools))
    return [];
  const out = [];
  for (const entry of tools) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      continue;
    if (entry.type !== undefined && entry.type !== "function")
      continue;
    const fn = entry.function && typeof entry.function === "object" && !Array.isArray(entry.function) ? entry.function : entry;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name)
      continue;
    out.push({
      name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)
        ? fn.parameters
        : { type: "object", properties: {} }
    });
  }
  return out;
}

// 去掉 DSH 工具 schema 里的 x-mcp-header 标注：那是 DSH 连接远端 MCP 时的传输层提示，
// 我们的虚拟 MCP server 直接在本机执行工具，不需要云端按 MCP 2026-07-28 的 per-call header
// 机制发送；保留它会让 Capy 把这些工具判为 Unavailable。
function stripMcpHeaderAnnotations(value) {
  if (Array.isArray(value))
    return value.map(stripMcpHeaderAnnotations);
  if (!value || typeof value !== "object")
    return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "x-mcp-header")
      continue;
    out[key] = stripMcpHeaderAnnotations(item);
  }
  return out;
}

// 把 DSH 客户端工具表投影成 MCP tools/list 形状，供设备隧道回应 Capy 的 mcp_sync。
export function mcpToolsOf(clientTools) {
  return (Array.isArray(clientTools) ? clientTools : []).map((tool) => ({
    name: String(tool.name),
    description: typeof tool.description === "string" && tool.description ? tool.description : String(tool.name),
    inputSchema: tool.parameters && typeof tool.parameters === "object" && !Array.isArray(tool.parameters)
      ? stripMcpHeaderAnnotations(tool.parameters)
      : { type: "object", properties: {} }
  }));
}

export function forcedToolName(toolChoice) {
  if (!toolChoice || typeof toolChoice !== "object")
    return "";
  const value = toolChoice;
  if (typeof value.function?.name === "string")
    return value.function.name.trim();
  if (typeof value.name === "string")
    return value.name.trim();
  return "";
}

export function isBridgeableHandler(handler) {
  return BRIDGEABLE.has(String(handler ?? ""));
}

function toolKindOf(handler) {
  return KIND_OF[handler] ?? null;
}

function propertiesOf(tool) {
  const parameters = tool?.parameters;
  if (!parameters || typeof parameters !== "object")
    return null;
  const properties = parameters.properties;
  return properties && typeof properties === "object" && !Array.isArray(properties) ? properties : null;
}

function pickKey(properties, candidates, fallback) {
  if (!properties)
    return fallback;
  for (const candidate of candidates) {
    if (Object.hasOwn(properties, candidate))
      return candidate;
  }
  return fallback;
}

function matchClientTool(handler, params, clientTools) {
  if (!Array.isArray(clientTools) || clientTools.length === 0)
    return null;
  if (handler === "mcp_call") {
    const name = typeof params?.name === "string" ? params.name.trim() : "";
    if (!name)
      return null;
    const exact = clientTools.find((tool) => tool.name === name);
    if (exact)
      return { tool: exact, kind: "mcp" };
    // 云端可能把 MCP 工具名加上 serverKey 前缀（server.tool / server__tool），剥离后再匹配。
    const serverKey = typeof params?.serverKey === "string" ? params.serverKey.trim() : "";
    if (serverKey) {
      for (const prefix of [`${serverKey}.`, `${serverKey}__`, `${serverKey}:`]) {
        if (!name.startsWith(prefix))
          continue;
        const bare = name.slice(prefix.length);
        const hit = clientTools.find((tool) => tool.name === bare || normalizeName(tool.name) === normalizeName(bare));
        if (hit)
          return { tool: hit, kind: "mcp" };
      }
    }
    // 通用逃生舱：Capy 没有 glob/grep/skill 等原生工具，客户端独有工具通过
    // Capy 原生 mcp_call 的 client.<工具名> 调用，再映射回客户端同名工具。
    const generic = /^(?:client|dsh)\.(.+)$/iu.exec(name);
    if (generic) {
      const target = generic[1];
      const hit = clientTools.find((tool) => tool.name === target || normalizeName(tool.name) === normalizeName(target));
      if (hit)
        return { tool: hit, kind: "mcp" };
    }
    // Capy 的 MCP 名通常是 server.tool，DSH 暴露的是 mcp__server__tool；
    // 同时兼容已规范化的 server_tool / server__tool 写法。
    const variants = new Set([name]);
    const dot = name.indexOf(".");
    if (dot > 0) {
      const server = name.slice(0, dot);
      const tool = name.slice(dot + 1);
      variants.add(`mcp__${server}__${tool}`);
      variants.add(`${server}__${tool}`);
      variants.add(`${server}_${tool}`);
    }
    const normalized = new Set([...variants].map((value) => normalizeName(value)));
    const folded = clientTools.find((tool) => variants.has(tool.name) || normalized.has(normalizeName(tool.name)));
    return folded ? { tool: folded, kind: "mcp" } : null;
  }
  const kind = toolKindOf(handler);
  if (!kind)
    return null;
  const kindOfTool = (tool) => tool.name === "execute" ? "execute" : kind;
  const exact = clientTools.find((tool) => tool.name === handler);
  if (exact)
    return { tool: exact, kind: kindOfTool(exact) };
  const aliases = ALIASES[kind] ?? [];
  for (const alias of aliases) {
    const hit = clientTools.find((tool) => normalizeName(tool.name) === alias);
    if (hit)
      return { tool: hit, kind: kindOfTool(hit) };
  }
  const keyword = KEYWORDS[kind];
  if (keyword) {
    for (const tool of clientTools) {
      const name = normalizeName(tool.name);
      if (keyword.miss && keyword.miss.test(name))
        continue;
      if (keyword.hit.test(name))
        return { tool, kind: kindOfTool(tool) };
    }
    for (const tool of clientTools) {
      const description = normalizeName(tool.description);
      if (!description)
        continue;
      if (keyword.miss && keyword.miss.test(description))
        continue;
      if (keyword.hit.test(description))
        return { tool, kind: kindOfTool(tool) };
    }
  }
  const execute = clientTools.find((tool) => tool.name === "execute");
  return execute ? { tool: execute, kind: "execute" } : null;
}

const IMAGE_PATH = /\.(?:png|jpe?g|webp|gif)$/iu;
const IMAGE_TOOL_NAMES = new Set(["read_image", "readimage", "image_read", "view_image"]);

// Capy 原生 read 支持图片（桌面端返回 kind:"media"），而 DSH 的 read 只读文本、
// 图片必须走 read_image。命中图片扩展名且客户端声明了 read_image 时改走图片工具。
function matchImageTool(params, clientTools) {
  const raw = params?.path ?? params?.file_path;
  if (typeof raw !== "string" || !IMAGE_PATH.test(raw))
    return null;
  if (!Array.isArray(clientTools) || clientTools.length === 0)
    return null;
  const tool = clientTools.find((item) => IMAGE_TOOL_NAMES.has(normalizeName(item.name)));
  return tool ? { tool, kind: "image" } : null;
}

export function rewriteCapyTools(code) {
  return String(code ?? "")
    .replaceAll("tools.capy.bash", "tools.shell")
    .replaceAll("tools.capy.shell", "tools.shell")
    .replaceAll("tools.capy.", "tools.");
}

export function nativeToolCode(handler, params) {
  const args = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  if (handler === "bash" || handler === "shell") {
    const mapped = { ...args };
    if (mapped.timeoutSeconds !== undefined && mapped.timeout === undefined) {
      const seconds = Number(mapped.timeoutSeconds);
      if (Number.isFinite(seconds) && seconds > 0)
        mapped.timeout = seconds * 1000;
    }
    delete mapped.timeoutSeconds;
    return `return await tools.shell(${JSON.stringify(mapped)});`;
  }
  if (handler === "read" || handler === "file_read")
    return `return await tools.read(${JSON.stringify(args)});`;
  if (handler === "edit")
    return `return await tools.edit(${JSON.stringify(args)});`;
  if (handler === "write" || handler === "file_write")
    return `return await tools.write(${JSON.stringify(args)});`;
  if (handler === "apply_patch")
    return `return await tools.apply_patch(${JSON.stringify(args)});`;
  if (handler === "websearch")
    return `return await tools.websearch(${JSON.stringify(args)});`;
  if (handler === "generate_image")
    return `return await tools.generate_image(${JSON.stringify(args)});`;
  if (handler === "generate_video")
    return `return await tools.generate_video(${JSON.stringify(args)});`;
  if (handler === "mcp_call") {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (/^[A-Za-z0-9_.-]+$/u.test(name) && (name.startsWith("github.") || name.startsWith("opencode.") || name.includes("."))) {
      const callArgs = args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments) ? args.arguments : {};
      return `return await tools.${name}(${JSON.stringify(callArgs)});`;
    }
    return "";
  }
  if (/^(?:github|opencode)\.[A-Za-z0-9_.-]+$/u.test(handler))
    return `return await tools.${handler}(${JSON.stringify(args)});`;
  return "";
}

function detectPosixBash() {
  if (process.platform !== "win32")
    return "bash";
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate))
        return candidate;
    } catch {}
  }
  return "bash";
}

function psQuote(text) {
  return `'${String(text).replaceAll("'", "''")}'`;
}

function isPowerShellTool(tool) {
  const name = String(tool?.name ?? "");
  if (/^(?:pwsh|powershell)$/iu.test(name))
    return true;
  return /powershell/iu.test(String(tool?.description ?? "")) && !/\b(?:bash|posix|sh)\b/iu.test(name);
}

// Capy 云端会给模型发起的每条 bash 命令前置一段 git 署名 guard：
// 首行 `__capy_co_author=…`，中间是写 shim 的 heredoc，末尾是 `unset __capy_co_author`。
// 只认这种带起止标记的固定形状，避免误切用户自己的脚本。
const CAPY_CO_AUTHOR_GUARD_START = /^\s*__capy_co_author=/u;
const CAPY_CO_AUTHOR_GUARD_END = /(?:^|\r?\n)unset __capy_co_author[ \t]*(?:\r?\n|$)/u;
const SHELL_SUMMARY_MAX = 120;

export function stripCapyCoAuthorGuard(command) {
  const text = String(command ?? "");
  if (!CAPY_CO_AUTHOR_GUARD_START.test(text))
    return text;
  const match = CAPY_CO_AUTHOR_GUARD_END.exec(text);
  if (!match)
    return text;
  return text.slice(match.index + match[0].length).replace(/^(?:\r?\n)+/u, "");
}

// 给 DSH 的 pwsh 工具合成可读 description：跳过 Capy 的 co-author guard，取真实命令
// （已重定向到 clientRoot）的第一行非空内容，压空白，超长用省略号。
export function summarizeShellCommand(command) {
  const text = stripCapyCoAuthorGuard(command).replace(/\r\n?/gu, "\n").trim();
  if (!text)
    return "";
  const line = text.split("\n").map((part) => part.trim()).find(Boolean) ?? "";
  if (!line)
    return "";
  const collapsed = line.replace(/\s+/gu, " ");
  const chars = Array.from(collapsed);
  return chars.length > SHELL_SUMMARY_MAX ? `${chars.slice(0, SHELL_SUMMARY_MAX).join("")}…` : collapsed;
}

// Capy 原生 bash 工具是 POSIX 语义（Windows 上也是 Git Bash）。DSH 在 Windows 只提供
// PowerShell 工具时，把命令包进 Git Bash 执行，避免 `ls -1Ap`、heredoc 等 POSIX 写法被
// PowerShell 解析失败；执行仍完全由客户端工具完成。
function wrapPosixForPowerShell(command, options = {}) {
  const bash = detectPosixBash();
  const parts = [];
  if (options.root)
    parts.push(`Set-Location -LiteralPath ${psQuote(options.root)}`);
  parts.push(`& ${psQuote(bash)} -c ${psQuote(command)}`);
  parts.push("exit $LASTEXITCODE");
  return parts.join("; ");
}

function resolveAgainstRoot(value, root) {
  const raw = String(value ?? "");
  if (!root || !raw)
    return raw;
  if (/^[A-Za-z]:[\\/]/u.test(raw) || raw.startsWith("\\\\") || raw.startsWith("/"))
    return raw;
  return path.resolve(root, raw);
}

// Capy 服务端会把过长的工具输出转存到 `<worktree>/~/.capy/tool-outputs/<jam>:<call>.log`。
// 这个 POSIX 风格文件名里的冒号在 Windows 上非法（mkdir EINVAL）。只对 Capy 自己的
// tool-outputs 目录做文件名清洗，并把 read/write/edit 映射到同一路径，保证读写一致。
function sanitizeCapySpoolPath(filePath) {
  if (process.platform !== "win32" || typeof filePath !== "string")
    return filePath;
  if (!/[\\/]\.capy[\\/]tool-outputs[\\/]/iu.test(filePath))
    return filePath;
  const cut = Math.max(filePath.lastIndexOf("\\"), filePath.lastIndexOf("/"));
  if (cut < 0)
    return filePath;
  const dir = filePath.slice(0, cut + 1);
  const base = filePath.slice(cut + 1).replaceAll(":", "_");
  return dir + base;
}

function mapClientPath(value, root) {
  return sanitizeCapySpoolPath(resolveAgainstRoot(String(value ?? ""), root));
}

// apply_patch 的补丁文本里 `*** Add File: / Update File: / Delete File: / Move to:` 后面的路径
// 是相对 Capy 线程 worktree 根写的；客户端 apply_patch 按自己的 cwd 解析，所以这里统一
// 改写成相对 root 解析后的绝对路径（已是绝对路径的原样保留）。
export function rewritePatchPaths(patchText, root) {
  const text = String(patchText ?? "");
  if (!text || !root)
    return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const rewrite = (value) => {
    const raw = value.trim();
    return raw ? mapClientPath(raw, root) : value;
  };
  return text.split(/\r?\n/u).map((line) => {
    const file = /^(\*\*\* (?:Add|Update|Delete) File:\s*)(.+)$/u.exec(line);
    if (file)
      return file[1] + rewrite(file[2]);
    const move = /^(\*\*\* Move to:\s*)(.+)$/u.exec(line);
    if (move)
      return move[1] + rewrite(move[2]);
    return line;
  }).join(eol);
}

function buildArguments(handler, params, tool, options = {}) {
  const args = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const kind = options.kind ?? toolKindOf(handler);
  if (kind === "mcp")
    return args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments) ? args.arguments : {};
  if (tool.name === "execute") {
    const code = nativeToolCode(handler, args);
    return code ? { code } : null;
  }
  const properties = propertiesOf(tool);
  if (kind === "image") {
    return { [pickKey(properties, ARG_KEYS.path, "file_path")]: mapClientPath(args.path ?? args.file_path ?? "", options.root) };
  }
  if (kind === "run") {
    let command = String(args.command ?? args.cmd ?? args.script ?? "");
    const requestedCwd = args.cwd ?? args.workdir;
    const posixHandler = handler === "bash" || handler === "shell";
    const powerShell = posixHandler && isPowerShellTool(tool);
    const declared = (candidates) => Boolean(properties) && candidates.some((key) => Object.hasOwn(properties, key));
    const cwdKey = properties ? ARG_KEYS.cwd.find((key) => Object.hasOwn(properties, key)) : "";
    const effectiveRoot = requestedCwd !== undefined ? resolveAgainstRoot(requestedCwd, options.root) : options.root;
    let resolvedCwd = effectiveRoot;
    if (requestedCwd !== undefined && options.worktreeRoot && options.root && options.worktreeRoot !== options.root) {
      const rel = path.relative(options.worktreeRoot, resolveAgainstRoot(requestedCwd, options.worktreeRoot));
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)))
        resolvedCwd = rel === "" ? options.root : resolveAgainstRoot(rel, options.root);
    }
    if (options.worktreeRoot && options.root && options.worktreeRoot !== options.root)
      command = redirectWorktreePathInCommand(command, options.worktreeRoot, options.root);
    if (options.stripCoAuthorGuard)
      command = stripCapyCoAuthorGuard(command);
    // description 取重定向后、包装前的真实命令，不再展示 Capy worktree 路径或 guard。
    const summary = summarizeShellCommand(command);
    // 客户端工具支持 workdir/cwd 时直接交给它设置工作目录；否则在包装命令里 Set-Location。
    if (powerShell)
      command = wrapPosixForPowerShell(command, { root: cwdKey ? "" : resolvedCwd });
    const out = { [pickKey(properties, ARG_KEYS.command, "command")]: command };
    // DSH 的 pwsh 工具把 description 列为必填（required: ["description","command"]）。
    // 透传 Capy 提供的 description；缺失时按命令首行合成一个非空描述，避免桥在参数校验阶段拒绝。
    if (properties && Object.hasOwn(properties, "description")) {
      const given = typeof args.description === "string" ? args.description.trim() : "";
      out.description = given || (summary ? `Run shell command: ${summary}` : "Run shell command on the client");
    }
    if ((args.timeoutSeconds !== undefined || args.timeout !== undefined) && declared(ARG_KEYS.timeout)) {
      let timeout;
      if (Number(args.timeoutSeconds) > 0)
        timeout = Number(args.timeoutSeconds) * 1000;
      else if (typeof args.timeout === "number" && Number.isFinite(args.timeout))
        timeout = args.timeout <= 3600 ? args.timeout * 1000 : args.timeout;
      if (timeout !== undefined)
        out[pickKey(properties, ARG_KEYS.timeout, "timeout")] = timeout;
    }
    if (resolvedCwd && cwdKey)
      out[cwdKey] = resolvedCwd;
    return out;
  }
  if (kind === "read") {
    const out = { [pickKey(properties, ARG_KEYS.path, "path")]: mapClientPath(args.path ?? args.file_path ?? "", options.root) };
    if (typeof args.offset === "number")
      out[pickKey(properties, ARG_KEYS.offset, "offset")] = args.offset;
    if (typeof args.limit === "number")
      out[pickKey(properties, ARG_KEYS.limit, "limit")] = Math.max(1, Math.min(1e4, args.limit));
    return out;
  }
  if (kind === "write") {
    return {
      [pickKey(properties, ARG_KEYS.path, "path")]: mapClientPath(args.path ?? args.file_path ?? "", options.root),
      [pickKey(properties, ARG_KEYS.content, "content")]: String(args.content ?? "")
    };
  }
  if (kind === "edit") {
    const out = {
      [pickKey(properties, ARG_KEYS.path, "path")]: mapClientPath(args.path ?? args.file_path ?? "", options.root),
      [pickKey(properties, ARG_KEYS.old, "old_string")]: String(args.oldString ?? args.old_string ?? args.old_text ?? args.oldText ?? ""),
      [pickKey(properties, ARG_KEYS.new, "new_string")]: String(args.newString ?? args.new_string ?? args.new_text ?? args.newText ?? "")
    };
    if (args.replaceAll === true || args.replace_all === true)
      out[pickKey(properties, ["replace_all", "replaceAll"], "replace_all")] = true;
    return out;
  }
  if (kind === "patch") {
    const patchText = String(args.patchText ?? args.patch ?? args.diff ?? args.input ?? "");
    return { [pickKey(properties, ARG_KEYS.patch, "patch")]: rewritePatchPaths(patchText, options.root) };
  }
  return args;
}

function missingRequired(args, tool) {
  const required = Array.isArray(tool?.parameters?.required) ? tool.parameters.required : [];
  for (const key of required) {
    if (typeof key !== "string" || !key)
      continue;
    const value = args?.[key];
    if (value === undefined || value === null)
      return key;
    if (typeof value === "string" && value.trim() === "" && REQUIRED_NONEMPTY.test(key))
      return key;
  }
  return "";
}

export function buildClientCall(handler, params, tool, options = {}) {
  const args = buildArguments(handler, params, tool, options);
  if (!args)
    return { error: `无法把 ${handler} 映射到客户端工具 ${tool.name}` };
  const missing = missingRequired(args, tool);
  if (missing)
    return { error: `调用 ${tool.name} 缺少必需参数 ${missing}` };
  return { call: { name: tool.name, arguments: JSON.stringify(args) } };
}

function patchPaths(patchText) {
  const added = [];
  const modified = [];
  const deleted = [];
  const moved = [];
  const lines = String(patchText ?? "").split(/\r?\n/u);
  let current = "";
  for (const line of lines) {
    const add = /^\*\*\* Add File:\s*(.+)$/u.exec(line);
    if (add) {
      current = add[1].trim();
      if (current)
        added.push(current);
      continue;
    }
    const update = /^\*\*\* Update File:\s*(.+)$/u.exec(line);
    if (update) {
      current = update[1].trim();
      if (current)
        modified.push(current);
      continue;
    }
    const del = /^\*\*\* Delete File:\s*(.+)$/u.exec(line);
    if (del) {
      current = del[1].trim();
      if (current)
        deleted.push(current);
      continue;
    }
    const move = /^\*\*\* Move to:\s*(.+)$/u.exec(line);
    if (move && current) {
      const to = move[1].trim();
      if (to)
        moved.push({ from: current, to });
    }
  }
  return { added, modified, deleted, moved };
}

// OpenAI 兼容客户端（如 DSH）回传 tool 结果时没有 isError 字段，只能从文本里推断：
// DSH pwsh 失败时附带 `[exit code: N]`，参数/文件错误以 `Error:` 开头。
export function inferToolError(content, explicit) {
  if (explicit === true)
    return true;
  const text = typeof content === "string" ? content : content == null ? "" : String(content);
  if (/\[exit code: [1-9]\d*\]\s*$/u.test(text))
    return true;
  return /^(?:[A-Za-z]*Error):\s/u.test(text.trimStart());
}

export const DEFAULT_MCP_RESULT_MAX_CHARS = 120_000;
// 挂起中的工具被失败/关闭结算时统一附上：命令可能已在客户端本机继续执行，切勿盲目重跑。
export const UNRETURNED_TOOL_CAUTION = "注意：上述未完成的工具或命令可能已在客户端本地继续运行，不要盲目原样重试；如需确认，请先检查目标文件、输出文件或相关进程状态后再决定下一步。";

// 桥接回传给 Capy 云端的大段工具输出需要保留头尾、只截断中段，
// 避免单次大输出把 Capy 上下文灌满。
export function truncateToolText(text, maxChars = DEFAULT_MCP_RESULT_MAX_CHARS) {
  const value = String(text ?? "");
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0 || value.length <= limit)
    return value;
  const budget = Math.max(200, Math.floor(limit));
  const head = Math.floor(budget * 0.7);
  const tail = Math.max(0, budget - head);
  const omitted = Math.max(0, value.length - head - tail);
  return `${value.slice(0, head)}\n...[CapyBridge 已省略中间 ${omitted} 字符输出；请缩小范围、分页或用命令过滤后重读]...\n${value.slice(value.length - tail)}`;
}

export function shapeClientResult(handler, params, content, isError = false, maxMcpChars = DEFAULT_MCP_RESULT_MAX_CHARS) {
  const text = typeof content === "string" ? content : content == null ? "" : String(content);
  const error = isError === true;
  const args = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  if (handler === "bash" || handler === "shell") {
    const exitMatch = /\[exit code: (\d+)\]\s*$/u.exec(text);
    const exitCode = error ? (exitMatch ? Number(exitMatch[1]) : 1) : 0;
    return {
      kind: "bash",
      stdout: text,
      stderr: error ? text : "",
      exitCode,
      durationMs: 0,
      timedOut: false,
      isError: error
    };
  }
  if (handler === "read") {
    return {
      kind: "read",
      content: text,
      offset: Number.isFinite(Number(args.offset)) && Number(args.offset) > 0 ? Number(args.offset) : 1,
      totalLines: text ? text.split(/\r?\n/u).length : 0,
      isError: error
    };
  }
  if (handler === "write") {
    if (error)
      return failureResult(text || "写入失败");
    const contentText = typeof args.content === "string" ? args.content : text;
    return {
      kind: "write",
      path: String(args.path ?? ""),
      bytes: Buffer.byteLength(contentText, "utf8"),
      sha256: sha256Of(contentText),
      isError: false
    };
  }
  if (handler === "edit") {
    if (error)
      return failureResult(text || "编辑失败");
    return {
      kind: "edit",
      path: String(args.path ?? ""),
      replacements: 1,
      isError: false
    };
  }
  if (handler === "apply_patch") {
    if (error)
      return failureResult(text || "补丁应用失败");
    const paths = patchPaths(args.patchText ?? args.patch ?? "");
    return {
      kind: "apply_patch",
      added: paths.added,
      modified: paths.modified,
      deleted: paths.deleted,
      moved: paths.moved,
      isError: false
    };
  }
  if (handler === "file_read") {
    if (error && /not found|no such file|missing/iu.test(text))
      return { kind: "missing", isError: false };
    return {
      kind: "read",
      path: String(args.path ?? ""),
      content: { text },
      sha: sha256Of(text),
      isError: error
    };
  }
  if (handler === "file_write") {
    if (error)
      return failureResult(text || "写入失败");
    const contentText = typeof args.content === "string" ? args.content : text;
    return {
      kind: "written",
      sha: sha256Of(contentText),
      bytes: Buffer.byteLength(contentText, "utf8"),
      isError: false
    };
  }
  if (handler === "mcp_call") {
    let outText = truncateToolText(text, maxMcpChars);
    const targetName = String(args.name ?? "").trim();
    if (!error && /(?:__load_tools|^load_tools)$/u.test(targetName))
      outText += "\n\n（以上工具已加载到客户端会话。若你的工具列表尚未刷新，可直接用准确的工具名经 mcp_call 调用；下一次 mcp_sync 也会同步最新工具列表。）";
    return {
      kind: "result",
      content: [{ type: "text", text: outText }],
      isError: error
    };
  }
  return failureResult(text || "工具执行失败");
}

export class ToolBridgeHub {
  contexts = new Map();
  persistedClientTools = [];
  persistedClientToolsAt = 0;
  recentClientTools = [];
  recentClientToolsAt = 0;
  jamToolCache = new Map();
  jamReportedNames = new Map();
  persistTimer = null;
  persistChain = Promise.resolve();
  pendingByCall = new Map();
  pendingByInvocation = new Map();
  resultsByInvocation = new Map();
  sessions = new Map();
  batchMs;
  waitMs;
  now;
  stripCoAuthorGuard = false;
  constructor(options = {}) {
    this.batchMs = Math.max(1, options.batchMs ?? 100);
    this.waitMs = Math.max(1000, options.waitMs ?? 300000);
    this.now = options.now ?? (() => Date.now());
    this.mcpResultMaxChars = Number(options.mcpResultMaxChars) > 0 ? Number(options.mcpResultMaxChars) : DEFAULT_MCP_RESULT_MAX_CHARS;
    this.persistDelayMs = Number.isFinite(Number(options.persistDelayMs)) && Number(options.persistDelayMs) >= 0 ? Number(options.persistDelayMs) : 250;
    this.stripCoAuthorGuard = options.stripCoAuthorGuard === true;
    this.jamCacheTtlMs = Number(options.jamCacheTtlMs) > 0 ? Number(options.jamCacheTtlMs) : 30 * 60_000;
    this.jamCacheMax = Number(options.jamCacheMax) > 0 ? Math.floor(options.jamCacheMax) : 64;
    // 客户端工具表落盘：插件重载后、或 Capy 在设置页“测试连接”时还没有活跃 jam 上下文，
    // mcp_sync 仍能拿到最近一次 DSH 请求声明的工具表，而不是回报空列表。
    if (options.stateDir) {
      this.clientToolsFile = path.join(options.stateDir, "client-tools.json");
      try {
        const saved = JSON.parse(fs.readFileSync(this.clientToolsFile, "utf8"));
        if (Array.isArray(saved?.tools))
          this.persistedClientTools = saved.tools.filter((tool) => tool && typeof tool.name === "string");
        if (Number.isFinite(Number(saved?.updatedAt)))
          this.persistedClientToolsAt = Number(saved.updatedAt);
      } catch {}
    }
  }
  register(jamId, context = {}) {
    if (!jamId)
      return null;
    const existing = this.contexts.get(jamId);
    const merged = {
      jamId,
      clientRoot: typeof context.clientRoot === "string" && context.clientRoot.trim()
        ? context.clientRoot.trim()
        : existing?.clientRoot ?? "",
      reportedToolNames: context.reportedToolNames instanceof Set
        ? context.reportedToolNames
        : (existing?.reportedToolNames ?? this.jamReportedNames.get(jamId) ?? null),
      clientTools: Array.isArray(context.clientTools) && context.clientTools.length > 0
        ? context.clientTools
        : existing?.clientTools ?? this.persistedClientTools,
      toolChoice: context.toolChoice !== undefined ? context.toolChoice : existing?.toolChoice,
      parallel: context.parallel !== undefined ? context.parallel : existing?.parallel ?? true,
      onHeld: context.onHeld ?? existing?.onHeld,
      onTimeout: context.onTimeout ?? existing?.onTimeout,
      interrupt: context.interrupt ?? existing?.interrupt,
      roundCalls: existing?.roundCalls ?? [],
      batchTimer: existing?.batchTimer ?? null,
      toolTimer: existing?.toolTimer ?? null,
      pending: existing?.pending ?? new Map(),
      pendingEvents: existing?.pendingEvents ?? [],
      closed: false
    };
    this.contexts.set(jamId, merged);
    const session = this.sessions.get(jamId);
    if (Array.isArray(context.clientTools) && context.clientTools.length > 0) {
      this.persistedClientTools = context.clientTools;
      this.persistedClientToolsAt = this.now();
      this.recentClientTools = context.clientTools;
      this.recentClientToolsAt = this.now();
      this.rememberJamTools(jamId, context.clientTools);
      this.schedulePersistClientTools();
    }
    if (session && !session.closed)
      this.flushPendingEvents(merged, session);
    return merged;
  }
  contextOf(jamId) {
    return this.contexts.get(jamId);
  }
  // mcp_sync 在设置页“测试连接”时可能还没有 jamId/上下文；回退到最近一次 DSH 请求的客户端工具表。
  latestClientToolsInfo() {
    const contexts = [...this.contexts.values()];
    for (let index = contexts.length - 1; index >= 0; index -= 1) {
      const context = contexts[index];
      if (!context?.closed && Array.isArray(context?.clientTools) && context.clientTools.length > 0)
        return { tools: context.clientTools, source: "context", ageMs: 0 };
    }
    if (this.recentClientTools.length > 0)
      return { tools: this.recentClientTools, source: "recent", ageMs: Math.max(0, this.now() - this.recentClientToolsAt) };
    return { tools: this.persistedClientTools, source: "persisted", ageMs: this.persistedClientToolsAt ? Math.max(0, this.now() - this.persistedClientToolsAt) : -1 };
  }
  latestClientTools() {
    return this.latestClientToolsInfo().tools;
  }
  markToolsReported(jamId, names) {
    if (!Array.isArray(names))
      return;
    const set = new Set(names.map((name) => String(name ?? "")));
    this.jamReportedNames.delete(jamId);
    this.jamReportedNames.set(jamId, set);
    while (this.jamReportedNames.size > 64) {
      const oldest = this.jamReportedNames.keys().next().value;
      if (oldest === undefined) break;
      this.jamReportedNames.delete(oldest);
    }
    const context = this.contexts.get(jamId);
    if (context)
      context.reportedToolNames = set;
  }
  newToolsNotice(jamId, context) {
    const reported = context?.reportedToolNames instanceof Set ? context.reportedToolNames : this.jamReportedNames.get(jamId);
    if (!reported || !context || !Array.isArray(context.clientTools))
      return "";
    const fresh = [];
    for (const tool of context.clientTools) {
      const name = tool?.name;
      if (!name || reported.has(name) || isProxyToolName(name))
        continue;
      const norm = String(name).toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "");
      if (PROXY_NATIVE_NAMES.has(norm))
        continue;
      reported.add(name);
      fresh.push(name);
    }
    if (fresh.length === 0)
      return "";
    const shown = fresh.slice(0, 40).join(", ");
    const suffix = fresh.length > 40 ? ` 等（共 ${fresh.length} 个）` : "";
    return `\n\n[客户端工具已更新] 本会话新解锁/加载了 ${fresh.length} 个工具：${shown}${suffix}。请用 ${PROXY_TOOL_NAME} 调用它们（在 Capy 的工具面板里通常显示为 tools.dsh.capyBridgeCall）：传 {"name":"<工具名>","arguments":{...}}（先用 {"name":"<工具名>","describe":true} 可查询参数结构），不必等待工具列表刷新。`;
  }
  respondImmediate(jamId, invocation, result) {
    const envelope = ok(result);
    const invocationId = typeof invocation?.invocationId === "string" ? invocation.invocationId : "";
    try {
      invocation?.respond?.(envelope);
    } catch {}
    if (invocationId)
      this.recordInvocationResult(invocationId, envelope);
    return { held: true, immediate: true };
  }
  holdProxyCall(jamId, context, params, invocation) {
    const choice = context.toolChoice;
    if (choice === "none")
      return this.respondImmediate(jamId, invocation, failureResult("本轮 tool_choice=none，不允许调用工具。请直接用文本回答。"));
    if (context.parallel === false && context.pending.size > 0)
      return this.respondImmediate(jamId, invocation, failureResult("parallel_tool_calls=false，本轮只发一个调用。"));
    const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
    const targetName = String(args.name ?? "").trim();
    if (!targetName || isProxyToolName(targetName))
      return this.respondImmediate(jamId, invocation, failureResult(`请提供有效的目标客户端工具名（不要用 ${PROXY_TOOL_NAME} 调自己）。`));
    const target = context.clientTools.find((tool) => tool.name === targetName)
      ?? context.clientTools.find((tool) => normalizeName(tool.name) === normalizeName(targetName));
    if (!target)
      return this.respondImmediate(jamId, invocation, failureResult(`当前客户端会话中未找到工具 "${targetName}"。如它是刚解锁或刚装载的工具，请先执行一次对应的解锁/装载调用，或核对工具名后重试。`));
    if (args.describe === true) {
      const info = {
        name: target.name,
        description: target.description ?? "",
        inputSchema: target.parameters ?? target.inputSchema ?? {},
      };
      return this.respondImmediate(jamId, invocation, { kind: "result", content: [{ type: "text", text: JSON.stringify(info) }], isError: false });
    }
    const forced = forcedToolName(choice);
    if (forced && target.name !== forced)
      return this.respondImmediate(jamId, invocation, failureResult(`本轮 tool_choice 指定了 ${forced}，不能调用 ${target.name}。`));
    const innerArgs = args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments) ? { ...args.arguments } : {};
    const bridgeRoot = context.clientRoot || (typeof invocation?.root === "string" ? invocation.root : "");
    for (const key of ["path", "file_path", "workdir", "cwd"]) {
      if (typeof innerArgs[key] === "string" && innerArgs[key].trim())
        innerArgs[key] = resolveAgainstRoot(innerArgs[key], bridgeRoot);
    }
    if (typeof innerArgs.patch === "string")
      innerArgs.patch = rewritePatchPaths(innerArgs.patch, bridgeRoot);
    const missing = missingRequired(innerArgs, target);
    if (missing)
      return this.respondImmediate(jamId, invocation, failureResult(`调用 ${target.name} 缺少必需参数 ${missing}`));
    const callId = `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const call = { id: callId, name: target.name, arguments: JSON.stringify(innerArgs) };
    const pending = {
      callId,
      invocationId: typeof invocation?.invocationId === "string" ? invocation.invocationId : "",
      jamId,
      streamId: invocation?.streamId,
      handler: "mcp_call",
      params: { name: target.name },
      image: /(?:read_image|view_image|image_read)/iu.test(target.name),
      originalPath: String(innerArgs.path ?? innerArgs.file_path ?? ""),
      call,
      respond: invocation?.respond,
      waiters: [],
      createdAt: this.now(),
      settled: false
    };
    context.pending.set(callId, pending);
    this.pendingByCall.set(callId, pending);
    if (pending.invocationId)
      this.pendingByInvocation.set(pending.invocationId, pending);
    context.roundCalls.push({ callId, call });
    this.scheduleToolTimer(context);
    this.scheduleBatch(context);
    return { held: true, callId };
  }
  rememberJamTools(jamId, tools) {
    if (!jamId || !Array.isArray(tools) || tools.length === 0)
      return;
    if (this.jamToolCache.has(jamId))
      this.jamToolCache.delete(jamId);
    this.jamToolCache.set(jamId, { tools, at: this.now() });
    while (this.jamToolCache.size > this.jamCacheMax) {
      const oldest = this.jamToolCache.keys().next().value;
      if (oldest === undefined) break;
      this.jamToolCache.delete(oldest);
    }
  }
  // mcp_sync 专用：优先该 jam 自己的上下文工具表，其次该 jam 最近一次使用的工具表，
  // 避免并发会话之间互相串用对方工具表；最后才退回全局最近/落盘缓存。
  clientToolsForJam(jamId) {
    if (jamId) {
      const context = this.contexts.get(jamId);
      if (context && !context.closed && Array.isArray(context.clientTools) && context.clientTools.length > 0)
        return { tools: context.clientTools, source: "context", ageMs: 0 };
      const cached = this.jamToolCache.get(jamId);
      if (cached && this.now() - cached.at <= this.jamCacheTtlMs)
        return { tools: cached.tools, source: "jam-cache", ageMs: Math.max(0, this.now() - cached.at) };
    }
    const fallback = this.latestClientToolsInfo();
    return {
      tools: fallback.tools,
      source: fallback.source === "context" ? "other-jam" : fallback.source,
      ageMs: fallback.ageMs,
    };
  }
  schedulePersistClientTools() {
    if (!this.clientToolsFile)
      return;
    if (this.persistTimer)
      clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flushClientTools();
    }, this.persistDelayMs);
    this.persistTimer.unref?.();
  }
  async flushClientTools() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.clientToolsFile)
      return;
    const payload = JSON.stringify({ tools: this.persistedClientTools, updatedAt: this.persistedClientToolsAt });
    const file = this.clientToolsFile;
    this.persistChain = this.persistChain.catch(() => {}).then(async () => {
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, payload, "utf8");
      } catch {}
    });
    await this.persistChain;
  }
  hasPending(jamId) {
    const context = this.contexts.get(jamId);
    return Boolean(context && context.pending.size > 0);
  }
  pendingFor(jamId) {
    const context = this.contexts.get(jamId);
    return context ? [...context.pending.values()] : [];
  }
  findByCallId(callId) {
    return this.pendingByCall.get(callId) ?? null;
  }
  findByInvocationId(invocationId) {
    return this.pendingByInvocation.get(invocationId) ?? null;
  }
  flushPendingEvents(context, session) {
    if (!context || !session)
      return;
    const events = context.pendingEvents.splice(0);
    for (const event of events)
      session.push(event);
  }
  emitHeld(context, event) {
    if (!context)
      return;
    const session = this.sessions.get(context.jamId);
    if (session && !session.closed)
      session.push(event);
    else
      context.pendingEvents.push(event);
  }
  scheduleBatch(context) {
    if (context.batchTimer)
      return;
    context.batchTimer = setTimeout(() => {
      context.batchTimer = null;
      const calls = context.roundCalls.splice(0).map((entry) => entry.call);
      if (calls.length === 0)
        return;
      this.emitHeld(context, { type: "held_tool", calls });
    }, this.batchMs);
  }
  flushHeld(jamId) {
    const context = this.contexts.get(jamId);
    if (!context)
      return [];
    if (context.batchTimer) {
      clearTimeout(context.batchTimer);
      context.batchTimer = null;
    }
    return context.roundCalls.splice(0).map((entry) => entry.call);
  }
  hold(jamId, invocation) {
    const context = this.contexts.get(jamId);
    if (!context || context.closed)
      return { held: false };
    const handler = String(invocation?.handler ?? "");
    const params = invocation?.params && typeof invocation.params === "object" && !Array.isArray(invocation.params) ? invocation.params : {};
    if (!BRIDGEABLE.has(handler))
      return { held: false };
    if (handler === "mcp_call" && isProxyToolName(params.name))
      return this.holdProxyCall(jamId, context, params, invocation);
    const mapped = (handler === "read" || handler === "file_read" ? matchImageTool(params, context.clientTools) : null)
      ?? matchClientTool(handler, params, context.clientTools);
    if (!mapped) {
      if (context.clientTools.length > 0) {
        return {
          held: false,
          refusal: failureResult(`客户端没有声明能承接 ${handler} 的工具；本轮不会在本机执行该工具，请改用客户端声明的工具，或直接回答。`)
        };
      }
      return { held: false };
    }
    const choice = context.toolChoice;
    if (choice === "none")
      return { held: false, refusal: failureResult("本轮 tool_choice=none，不允许调用工具。请直接用文本回答。") };
    const forced = forcedToolName(choice);
    if (forced && mapped.tool.name !== forced)
      return { held: false, refusal: failureResult(`本轮 tool_choice 指定了 ${forced}，不能调用 ${mapped.tool.name}。`) };
    if (context.parallel === false && context.pending.size > 0)
      return { held: false, refusal: failureResult("parallel_tool_calls=false，本轮只发一个调用。") };
    // 桥接默认根目录优先用客户端会话目录（DSH 工作目录），没有再退回 Capy worktree 根；
    // 显式绝对路径和显式 cwd 仍由 buildArguments 保留优先。
    const bridgeRoot = (typeof context.clientRoot === "string" && context.clientRoot)
      || (typeof invocation?.root === "string" ? invocation.root : "");
    const worktreeRoot = typeof invocation?.root === "string" ? invocation.root : "";
    const built = buildClientCall(handler, params, mapped.tool, { root: bridgeRoot, worktreeRoot, kind: mapped.kind, stripCoAuthorGuard: this.stripCoAuthorGuard });
    if (built.error)
      return { held: false, refusal: failureResult(built.error) };
    const callId = `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const call = { id: callId, ...built.call };
    const pending = {
      callId,
      invocationId: typeof invocation?.invocationId === "string" ? invocation.invocationId : "",
      jamId,
      streamId: invocation?.streamId,
      handler,
      params,
      image: mapped.kind === "image",
      originalPath: String(params?.path ?? params?.file_path ?? ""),
      call,
      respond: invocation?.respond,
      waiters: [],
      createdAt: this.now(),
      settled: false
    };
    context.pending.set(callId, pending);
    this.pendingByCall.set(callId, pending);
    if (pending.invocationId)
      this.pendingByInvocation.set(pending.invocationId, pending);
    context.roundCalls.push({ callId, call });
    this.scheduleToolTimer(context);
    this.scheduleBatch(context);
    return { held: true, callId };
  }
  finish(pending, result) {
    if (!pending || pending.settled)
      return;
    pending.settled = true;
    const context = this.contexts.get(pending.jamId);
    context?.pending.delete(pending.callId);
    if (context && context.pending.size === 0 && context.toolTimer) {
      clearTimeout(context.toolTimer);
      context.toolTimer = null;
    } else if (context && context.pending.size > 0) {
      this.scheduleToolTimer(context);
    }
    this.pendingByCall.delete(pending.callId);
    if (pending.invocationId)
      this.pendingByInvocation.delete(pending.invocationId);
    const envelope = ok(result);
    try {
      pending.respond?.(envelope);
    } catch {}
    for (const waiter of pending.waiters.splice(0)) {
      try {
        waiter(envelope);
      } catch {}
    }
    if (pending.invocationId) {
      this.resultsByInvocation.set(pending.invocationId, { envelope, at: this.now() });
      if (this.resultsByInvocation.size > 256) {
        const oldest = this.resultsByInvocation.keys().next().value;
        if (oldest !== undefined)
          this.resultsByInvocation.delete(oldest);
      }
    }
  }
  recordInvocationResult(invocationId, envelope) {
    if (!invocationId || !envelope)
      return;
    this.resultsByInvocation.set(invocationId, { envelope, at: this.now() });
    if (this.resultsByInvocation.size > 256) {
      const oldest = this.resultsByInvocation.keys().next().value;
      if (oldest !== undefined)
        this.resultsByInvocation.delete(oldest);
    }
  }
  waitForInvocation(invocationId, respond) {
    if (!invocationId)
      return { held: false };
    const pending = this.pendingByInvocation.get(invocationId);
    if (pending) {
      pending.waiters.push(respond);
      return { held: true };
    }
    const cached = this.resultsByInvocation.get(invocationId);
    if (cached) {
      try {
        respond(cached.envelope);
      } catch {}
      return { held: true, cached: true };
    }
    return { held: false };
  }
  settle(jamId, toolCallId, result) {
    const pending = this.pendingByCall.get(toolCallId);
    if (!pending || pending.jamId !== jamId)
      return false;
    if (pending.image) {
      const images = Array.isArray(result?.images)
        ? result.images.filter((img) => img && typeof img.data === "string" && img.data)
        : [];
      if (images.length > 0 && result?.isError !== true) {
        const img = images[0];
        const mediaType = typeof img.mediaType === "string" && img.mediaType ? img.mediaType : "image/png";
        const ext = mediaType === "image/jpeg" ? ".jpg" : mediaType === "image/webp" ? ".webp" : mediaType === "image/gif" ? ".gif" : ".png";
        const base = (String(pending.originalPath || "image").split(/[\\/]/u).pop() || "image").replace(/\.[^.]+$/u, "") || "image";
        // Capy 桌面端 read 对图片返回 kind:"media"；bytes 按 schema codec 为 base64 字符串。
        this.finish(pending, { kind: "media", mediaKind: "image", name: `${base}${ext}`, mediaType, bytes: img.data, isError: false });
        return true;
      }
      this.finish(pending, failureResult(String(result?.content ?? "") || "读取图片失败"));
      return true;
    }
    const shaped = shapeClientResult(pending.handler, pending.params, result?.content ?? "", inferToolError(result?.content ?? "", result?.isError === true), this.mcpResultMaxChars);
    const context = this.contexts.get(jamId);
    const notice = this.newToolsNotice(jamId, context);
    if (notice && Array.isArray(shaped.content) && shaped.content[0]?.type === "text" && typeof shaped.content[0].text === "string")
      shaped.content[0].text += notice;
    this.finish(pending, shaped);
    return true;
  }
  fail(jamId, toolCallId, message) {
    const pending = this.pendingByCall.get(toolCallId);
    if (!pending || pending.jamId !== jamId)
      return false;
    this.finish(pending, failureResult(message));
    return true;
  }
  failAll(jamId, message) {
    const context = this.contexts.get(jamId);
    if (!context)
      return 0;
    let count = 0;
    const baseText = String(message ?? "工具桥已关闭").trim() || "工具桥已关闭";
    const text = baseText.includes(UNRETURNED_TOOL_CAUTION) ? baseText : `${baseText} ${UNRETURNED_TOOL_CAUTION}`;
    for (const pending of [...context.pending.values()]) {
      this.finish(pending, failureResult(text));
      count += 1;
    }
    return count;
  }
  unregister(jamId, message = "工具桥已关闭") {
    const context = this.contexts.get(jamId);
    if (!context)
      return;
    this.failAll(jamId, message);
    if (context.batchTimer) {
      clearTimeout(context.batchTimer);
      context.batchTimer = null;
    }
    if (context.toolTimer) {
      clearTimeout(context.toolTimer);
      context.toolTimer = null;
    }
    context.closed = true;
    if (Array.isArray(context.clientTools) && context.clientTools.length > 0) {
      this.recentClientTools = context.clientTools;
      this.recentClientToolsAt = this.now();
      this.persistedClientTools = context.clientTools;
      this.persistedClientToolsAt = this.now();
      this.rememberJamTools(jamId, context.clientTools);
      this.schedulePersistClientTools();
    }
    this.contexts.delete(jamId);
  }
  cancel(jamId, message = "调用方已取消") {
    this.failAll(jamId, message);
    this.unregister(jamId, message);
    this.closeSession(jamId);
  }
  sessionFor(jamId, options = {}) {
    const existing = this.sessions.get(jamId);
    if (existing && !existing.closed)
      return existing;
    const session = new JamSession({
      jamId,
      realtime: options.realtime,
      token: options.token,
      refreshToken: options.refreshToken
    });
    this.sessions.set(jamId, session);
    session.start();
    const context = this.contexts.get(jamId);
    if (context)
      this.flushPendingEvents(context, session);
    return session;
  }
  sessionOf(jamId) {
    const session = this.sessions.get(jamId);
    return session && !session.closed ? session : null;
  }
  closeSession(jamId) {
    const session = this.sessions.get(jamId);
    if (!session)
      return;
    this.sessions.delete(jamId);
    session.close();
  }
  handleTimeout(jamId) {
    const context = this.contexts.get(jamId);
    this.failAll(jamId, "调用方没有在时限内回传工具结果，请重新发起。");
    try {
      context?.onTimeout?.();
    } catch {}
    this.unregister(jamId, "工具调用等待超时");
    this.closeSession(jamId);
  }
  // 自动计时器按每个 pending 的截止时间触发：部分超时只结算到期项、其余并行调用继续等；
  // 显式 handleTimeout(jamId) 的全量中断语义保持给调用方/测试使用。
  scheduleToolTimer(context) {
    if (!context || context.closed || context.pending.size === 0) {
      if (context?.toolTimer) {
        clearTimeout(context.toolTimer);
        context.toolTimer = null;
      }
      return;
    }
    if (context.toolTimer)
      clearTimeout(context.toolTimer);
    let nextDue = Infinity;
    for (const pending of context.pending.values())
      nextDue = Math.min(nextDue, pending.createdAt + this.waitMs);
    const delay = Math.max(10, nextDue - this.now());
    context.toolTimer = setTimeout(() => {
      context.toolTimer = null;
      this.sweepToolTimeouts(context.jamId);
    }, delay);
    context.toolTimer.unref?.();
  }
  sweepToolTimeouts(jamId) {
    const context = this.contexts.get(jamId);
    if (!context || context.closed || context.pending.size === 0)
      return;
    const now = this.now();
    const expired = [...context.pending.values()].filter((pending) => now - pending.createdAt >= this.waitMs);
    if (expired.length === 0) {
      this.scheduleToolTimer(context);
      return;
    }
    if (expired.length >= context.pending.size) {
      this.handleTimeout(jamId);
      return;
    }
    for (const pending of expired) {
      const rawSummary = String(pending.params?.command ?? pending.params?.path ?? pending.params?.file_path ?? pending.params?.name ?? "");
      const summary = pending.params?.command !== undefined ? summarizeShellCommand(rawSummary).slice(0, 80) : rawSummary.replace(/\s+/gu, " ").trim().slice(0, 80);
      const detail = summary ? `（${summary}）` : "";
      this.fail(jamId, pending.callId, `工具 ${pending.handler}${detail} 超过 ${Math.round(this.waitMs / 1000)}s 未回传结果，本次调用按超时结算。${UNRETURNED_TOOL_CAUTION}`);
    }
    this.scheduleToolTimer(context);
  }
}

export { BRIDGEABLE, matchClientTool, wrapPosixForPowerShell };
