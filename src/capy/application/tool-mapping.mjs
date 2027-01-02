import fs from "node:fs";
import path from "node:path";

export const READ_SHELL_FALLBACK_KIND = "read_shell_fallback";

const FILE_PATH = {
  keys: ["path", "file_path", "filepath", "filename", "file", "target_file", "absolute_path", "filePath", "fileName", "targetFile", "absolutePath"],
  core: true, fallback: "path",
  value: (args, { root }) => mapClientPath(args.path ?? args.file_path ?? args.filePath ?? "", root),
};
const SEARCH_ROOT = {
  keys: ["path", "directory", "cwd", "root", "base_dir", "baseDir"],
  value: (args, { root }) => resolveAgainstRoot(args.path ?? args.directory ?? args.cwd ?? root, root) || undefined,
};

// 只匹配规范化后的完整词元或连续词组，例如 load 不命中 upload。
function terms(...words) {
  return new RegExp(`(?:^|_)(?:${words.join("|")})(?:_|$)`, "u");
}

// 传输、重载和工单工具也可能只有 path 或 path + content，关键词和纯签名都要排除。
const NON_FILE_OPERATIONS = ["upload", "download", "reload", "issue", "issues"];
const IMAGE_NAMES = ["read_image", "readimage", "image_read", "view_image"];
const LOCAL_NAME = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/iu;

// handlers 是设备可交付入口，mappingOnly 仅用于转换。nativeNames 是由原生通道
// 覆盖、不必重复同步到 MCP 的客户端名称，不能据此扩大设备入口或授权改写路径。
// core 是必须能接收字符串的核心字段。fallback 只决定宽松声明的输出键，不作为识别证据。
const CAPABILITY_SPECS = {
  shell: {
    kind: "run", handlers: ["bash", "shell"], mappingOnly: ["powershell"],
    channel: "native", resourceScope: "local", operationEffect: "execute",
    nativeNames: ["bash", "shell", "pwsh", "powershell", "power_shell"],
    aliases: ["execute_command", "exec_command", "shell_command", "run_command", "run_shell_command", "run_terminal_cmd", "shell_exec", "execute_bash", "terminal", "shell", "bash", "pwsh", "powershell", "power_shell", "exec", "command", "execute", "run"],
    hit: terms("exec", "execute", "command", "shell", "bash", "terminal", "pwsh", "powershell"),
    miss: terms("read", "write", "edit", "patch", "list", "glob", "search"),
    powerShell: /^(?:pwsh|power_?shell)$/iu,
    windowsPowerShell: /^exec_command$/iu,
    fields: {
      command: { keys: ["command", "cmd", "shell_command", "script", "input", "code", "command_line", "commandLine", "shellCommand"],
        core: true, fallback: "command", ambiguous: ["input", "code"] },
      description: { keys: ["description"] },
      timeout: { keys: ["timeoutMs", "timeout_ms", "timeoutSeconds", "timeout_seconds", "timeout"], type: "number" },
      cwd: { keys: ["cwd", "workdir", "working_directory", "directory", "workingDirectory", "workDir"] },
    },
    adapt: shellArguments,
  },
  read: {
    kind: "read", handlers: ["read", "file_read"],
    channel: "native", resourceScope: "local", operationEffect: "read", nativeNames: ["read"],
    aliases: ["read_file", "file_read", "view_file", "read_text_file", "open_file", "cat", "read", "view"],
    hit: terms("read", "cat", "view", "open", "load", "head", "tail"),
    miss: terms("write", "save", "create", "edit", "patch", "replace", "delete", "remove", ...NON_FILE_OPERATIONS),
    fields: {
      path: FILE_PATH,
      offset: { keys: ["offset", "start_line", "startLine", "from"], fallback: "offset", type: "number",
        value: args => typeof args.offset === "number" ? args.offset : undefined },
      limit: { keys: ["limit", "lines", "num_lines", "numLines", "count", "to"], fallback: "limit", type: "number",
        value: args => typeof args.limit === "number" ? Math.max(1, Math.min(1e4, args.limit)) : undefined },
    },
  },
  write: {
    kind: "write", handlers: ["write", "file_write"],
    channel: "native", resourceScope: "local", operationEffect: "write", nativeNames: ["write"],
    aliases: ["write_file", "file_write", "create_file", "write_to_file", "save_file", "write_file_content", "write"],
    hit: terms("write", "save", "create", "put"),
    miss: terms("read", "edit", "patch", "replace", "delete", "remove", "list", "append", ...NON_FILE_OPERATIONS),
    fields: {
      path: FILE_PATH,
      content: { keys: ["content", "text", "file_text", "contents", "new_content", "data", "fileContent", "file_content", "newContent"],
        core: true, fallback: "content", value: args => String(args.content ?? "") },
      // 只在目标 Schema 声明了条件字段时透传，避免严格 Schema 客户端收到未知键。
      expected: { keys: ["expected", "expectedSha", "expected_sha", "baseSha", "base_sha"],
        value: args => Object.hasOwn(args, "expected") ? args.expected
          : Object.hasOwn(args, "baseSha") ? args.baseSha : undefined },
    },
  },
  edit: {
    kind: "edit", handlers: ["edit"],
    channel: "native", resourceScope: "local", operationEffect: "edit", nativeNames: ["edit"],
    aliases: ["edit_file", "replace_in_file", "str_replace_editor", "str_replace", "edit", "modify_file"],
    hit: terms("edit", "replace", "modify", "update", "str_replace"),
    miss: terms("read", "write", "create", "delete", "remove", "list"),
    fields: {
      path: FILE_PATH,
      old: { keys: ["old_string", "oldString", "old_text", "oldText", "find", "search", "pattern", "old_str", "old"],
        core: true, fallback: "old_string", value: args => String(args.oldString ?? args.old_string ?? args.old_text ?? args.oldText ?? "") },
      new: { keys: ["new_string", "newString", "new_text", "newText", "replace", "replacement", "replace_with", "new_str", "new"],
        core: true, fallback: "new_string", value: args => String(args.newString ?? args.new_string ?? args.new_text ?? args.newText ?? "") },
      replaceAll: { keys: ["replace_all", "replaceAll"], fallback: "replace_all", type: "boolean",
        declaredDefault: false,
        value: args => args.replaceAll === true || args.replace_all === true ? true : undefined },
      // edit 和 write 共用 Capy 的 expected 条件写入声明。
      expected: { keys: ["expected", "expectedSha", "expected_sha", "baseSha", "base_sha"],
        value: args => Object.hasOwn(args, "expected") ? args.expected
          : Object.hasOwn(args, "baseSha") ? args.baseSha : undefined },
    },
  },
  patch: {
    kind: "patch", handlers: ["apply_patch"],
    channel: "native", resourceScope: "local", operationEffect: "patch", nativeNames: ["apply_patch"],
    aliases: ["apply_patch", "patch_file", "patch"],
    hit: terms("patch", "diff"),
    miss: terms("read", "write", "create", "delete", "remove", "list"),
    fields: {
      patch: { keys: ["patch", "diff", "patch_text", "input", "patchText"], core: true, fallback: "patch",
        ambiguous: ["input"],
        value: (args, { root }) => rewritePatchPaths(patchTextOf(args), root) },
    },
  },
  glob: {
    kind: "glob", handlers: [], mappingOnly: ["glob"], aliases: ["glob", "glob_files", "find_files", "file_glob"],
    channel: "mcp", resourceScope: "local", operationEffect: "read", nativeNames: [],
    hit: terms("glob", "find_files"), miss: terms("grep", "ripgrep", "content", "delete", "remove"),
    fields: {
      pattern: { keys: ["pattern", "glob", "glob_pattern", "globPattern"], core: true, fallback: "pattern",
        ambiguous: ["pattern"], value: args => String(args.pattern ?? args.glob ?? "") },
      path: SEARCH_ROOT,
    },
  },
  grep: {
    kind: "grep", handlers: [], mappingOnly: ["grep"], aliases: ["grep", "ripgrep", "search_files", "search_text"],
    channel: "mcp", resourceScope: "local", operationEffect: "read", nativeNames: [],
    hit: terms("grep", "ripgrep", "search_text", "search_content"), miss: terms("glob", "delete", "remove"),
    fields: {
      pattern: { keys: ["pattern", "regex", "query", "search_pattern", "searchPattern"], core: true, fallback: "pattern",
        ambiguous: ["pattern", "query"], value: args => String(args.pattern ?? args.regex ?? args.query ?? "") },
      path: SEARCH_ROOT,
      include: { keys: ["include", "glob", "file_pattern"], value: args => args.include ?? args.glob },
    },
  },
  execute: {
    kind: "execute", handlers: [], name: "execute", aliases: ["execute"],
    channel: "native", resourceScope: "client", operationEffect: "execute", nativeNames: ["execute"],
    fields: { code: { keys: ["code"], core: true } },
    adapt(handler, args) {
      const code = nativeToolCode(handler, args);
      return code ? { code } : null;
    },
  },
  image_read: {
    kind: "image", handlers: [], mappingOnly: ["image_read", "read_image"],
    channel: "native", resourceScope: "local", operationEffect: "read",
    nativeNames: IMAGE_NAMES, aliases: IMAGE_NAMES,
    fields: {
      path: { ...FILE_PATH, keys: [...FILE_PATH.keys, "image_path", "imagePath"], fallback: "file_path",
        ambiguous: FILE_PATH.keys },
    },
  },
  mcp: {
    kind: "mcp", handlers: ["mcp_call"], channel: "mcp", resourceScope: "client",
    operationEffect: "unknown", nativeNames: [],
  },
};

export const BRIDGEABLE = new Set();
const PROXY_NATIVE_NAMES = new Set();
const LOCAL_PATH_TOOL_NAMES = new Set();
const SPECS_BY_ALIAS = new Map();
const SPECS_BY_HANDLER = new Map();
const SPECS_BY_KIND = new Map();
for (const spec of Object.values(CAPABILITY_SPECS)) {
  for (const handler of spec.handlers) BRIDGEABLE.add(handler);
  for (const handler of [...spec.handlers, ...(spec.mappingOnly ?? [])]) SPECS_BY_HANDLER.set(handler, spec);
  for (const name of spec.nativeNames) PROXY_NATIVE_NAMES.add(name);
  for (const name of spec.aliases ?? []) SPECS_BY_ALIAS.set(name, spec);
  SPECS_BY_KIND.set(spec.kind, spec);
}
// execute 也是历史 Shell 别名，专用协议优先，不能据此改写代理实参中的路径。
for (const [name, spec] of SPECS_BY_ALIAS) {
  if (spec.resourceScope === "local") LOCAL_PATH_TOOL_NAMES.add(name);
}

const REQUIRED_NONEMPTY = /(path|file|command|cmd|old|patch|query|name)/iu;

function normalizeName(value) {
  return String(value ?? "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

export const PROXY_TOOL_NAME = "capy_bridge_call";
// Capy 仅在新 run 开始时同步一次 MCP 工具列表。之后动态加载的工具通过固定代理按名调用
// 或用 describe 查询参数，两种操作都只使用当前 context.clientTools。
export const PROXY_TOOL_DEFINITION = {
  name: PROXY_TOOL_NAME,
  description: "Call or describe any client tool currently available in this session, including tools unlocked or loaded dynamically after the session started (for example dynamically loaded MCP or session tools) that may not appear in your tool list yet.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact client tool name, for example mcp__github__search_code." },
      describe: { type: "boolean", description: "Set true to return the target tool's description and inputSchema without executing it." },
      arguments: { type: "object", description: "Arguments matching the target tool's inputSchema (required when calling)." }
    },
    required: ["name"]
  }
};

export function isProxyToolName(name) {
  const value = String(name ?? "").trim();
  return value === PROXY_TOOL_NAME || value.endsWith(`.${PROXY_TOOL_NAME}`) || value.endsWith(`__${PROXY_TOOL_NAME}`);
}

// MCP 同步和解锁通知使用同一套过滤条件。代理名由桥保留，不能再投影同名客户端工具。
export function isExtraClientTool(tool) {
  return Boolean(tool?.name) && !isProxyToolName(tool.name) && !PROXY_NATIVE_NAMES.has(normalizeName(tool.name));
}

function isCapyWorktree(root) {
  return String(root ?? "").replaceAll("\\", "/").toLowerCase().includes("/.capy/worktrees/");
}

export function redirectWorktreePathInCommand(command, worktreeRoot, clientRoot) {
  const text = String(command ?? "");
  const from = String(worktreeRoot ?? "").trim();
  const to = String(clientRoot ?? "").trim();
  if (!text || !from || !to || from === to)
    return text;
  // 只重定向 Capy 自动创建的临时 worktree 目录（含 .capy/worktrees），不碰用户自定义路径。
  if (!isCapyWorktree(from))
    return text;
  const forwardFrom = from.replaceAll("\\", "/");
  const forwardTo = to.replaceAll("\\", "/");
  const replaceRoot = (line, source, dest) => line.replaceAll(source, (match, offset) => {
    const after = line[offset + match.length];
    return !after || /[\\/\s'";|&()<>]/u.test(after) ? dest : match;
  });
  const out = replaceRoot(text, from, to);
  return forwardFrom !== from ? replaceRoot(out, forwardFrom, forwardTo) : out;
}

export const FILE_DELIVERY_ALIAS = "present";
const DELIVERY_FLAGS = ["file_delivery", "deliver_file", FILE_DELIVERY_ALIAS, "fileDelivery", "deliverFile"];
const OUTPUT_FIELDS = [
  "outputSchema", "output_schema", "resultSchema", "result_schema", "capabilities", "output",
  "outputMedia", "output_media", "mediaOutput", "media_output", "outputTypes", "output_types",
  "mediaTypes", "media_types", "supportsImages", "supports_images", "canReadImages", "can_read_images",
  "imageOutput", "image_output",
];

// 这些字段只在当前请求的执行面生效，不进入工具提示词、哈希、发现清单或落盘 JSON。
const EXECUTION_FIELDS = [...OUTPUT_FIELDS, ...DELIVERY_FLAGS];
function copyOutputFields(target, source) {
  for (const key of EXECUTION_FIELDS) {
    if (Object.hasOwn(source, key)) Object.defineProperty(target, key, { value: source[key] });
  }
}

// 协议解析只保留标准 function 字段。按已通过解析的唯一原名补回输出声明，
// 避免 Responses 过滤非 function 工具后按数组下标错配。
export function restoreToolOutputFields(tools, rawTools) {
  if (!tools?.length || !Array.isArray(rawTools)) return;
  const sources = new Map();
  for (const entry of rawTools) {
    if (entry?.type !== "function") continue;
    const fn = entry.function && typeof entry.function === "object" && !Array.isArray(entry.function)
      ? entry.function : entry;
    if (typeof fn.name !== "string") continue;
    const name = fn.name.trim();
    sources.set(name, sources.has(name) ? null : fn);
  }
  for (const { function: fn } of tools) {
    const source = sources.get(fn.name);
    if (source) copyOutputFields(fn, source);
  }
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
    const parameters = fn.parameters ?? fn.inputSchema;
    const parsed = {
      name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: parameters && typeof parameters === "object" && !Array.isArray(parameters)
        ? parameters
        : { type: "object", properties: {} }
    };
    copyOutputFields(parsed, fn);
    out.push(parsed);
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


function propertiesOf(tool) {
  const parameters = tool?.parameters ?? tool?.inputSchema;
  if (!parameters || typeof parameters !== "object")
    return null;
  const properties = parameters.properties;
  return properties && typeof properties === "object" && !Array.isArray(properties) ? properties : null;
}

// 匹配和构造参数使用同一份键顺序。声明缺失时只对原有名称匹配开放默认值。
function bindFields(spec, props, defaults = false) {
  const keys = {};
  for (const [name, field] of Object.entries(spec.fields)) {
    const key = props && field.keys.find(key => Object.hasOwn(props, key));
    keys[name] = key ?? (defaults ? field.fallback : undefined);
  }
  return keys;
}

function acceptsType(schema, expected = "string") {
  const type = schema?.type;
  if (schema === false) return false;
  if (!type) return true;
  const types = Array.isArray(type) ? type : [type];
  return types.includes(expected) || (expected === "number" && types.includes("integer"));
}

// execute 接收桥生成的代码，不能把其他只有 code 字段的工具当成这个协议。
function targetSpec(tool, spec) {
  return tool.name === CAPABILITY_SPECS.execute.name ? CAPABILITY_SPECS.execute : spec;
}

function acceptsNativeArgs(tool, spec) {
  const props = propertiesOf(tool);
  if (!props || !Object.keys(props).length)
    return (tool.parameters ?? tool.inputSchema)?.additionalProperties !== false;
  const target = targetSpec(tool, spec);
  const keys = bindFields(target, props);
  return Object.entries(target.fields).every(([name, field]) =>
    !field.core || (keys[name] && acceptsType(props[keys[name]], field.type)));
}

// 纯签名推断只接受可完整解释的声明。不能因写入、删除或搜索工具也有 path 就当作读取，
// 也不能把通用 input/code、单独的 pattern 或未声明参数的工具猜成某种能力。
function matchesSignature(tool, spec) {
  const props = propertiesOf(tool);
  if (!props || targetSpec(tool, spec) !== spec) return false;
  const parameters = tool.parameters ?? tool.inputSchema;
  const { required } = parameters;
  if (!acceptsType(parameters, "object")) return false;
  const name = normalizeName(tool.name);
  const description = normalizeName(tool.description);
  if (spec.miss?.test(name) || spec.miss?.test(description) || /delete|remove|unlink|rename|truncate/u.test(name + "_" + description))
    return false;
  const keys = bindFields(spec, props);
  const bound = new Set(Object.values(keys).filter(Boolean));
  if (Object.keys(props).some(key => !bound.has(key))) return false;
  if (Array.isArray(required) && required.some(key => !bound.has(key))) return false;
  return Object.entries(spec.fields).every(([name, field]) => {
    const key = keys[name];
    if (!key) return !field.core;
    return !field.ambiguous?.includes(key) && acceptsType(props[key], field.type);
  });
}

// 精确命中优先。去前缀或规范化后有多个候选时，不按客户端数组顺序猜测。
export function namedClientTool(tools, name, alternatives = []) {
  const exact = tools.filter((tool) => tool.name === name);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const aliases = tools.filter((tool) => alternatives.includes(tool.name));
  if (aliases.length) return aliases.length === 1 ? aliases[0] : null;
  const keys = new Set([name, ...alternatives].map(normalizeName).filter(Boolean));
  const folded = tools.filter((tool) => keys.has(normalizeName(tool.name)));
  return folded.length === 1 ? folded[0] : null;
}

function matchMcpTool(params, clientTools) {
  const name = typeof params?.name === "string" ? params.name.trim() : "";
  if (!name) return null;
  const serverKey = typeof params?.serverKey === "string" ? params.serverKey.trim() : "";
  const variants = [];
  if (serverKey) {
    for (const prefix of [`${serverKey}.`, `${serverKey}__`, `${serverKey}:`]) {
      if (name.startsWith(prefix)) variants.push(name.slice(prefix.length));
    }
  }
  const generic = /^(?:client|dsh)\.(.+)$/iu.exec(name);
  if (generic) variants.push(generic[1]);
  const dot = name.indexOf(".");
  if (dot > 0) {
    const server = name.slice(0, dot);
    const tool = name.slice(dot + 1);
    // 单下划线形式交给规范化匹配，不能压过其他同样规范化的名字。
    variants.push(`mcp__${server}__${tool}`, `${server}__${tool}`);
  }
  const tool = namedClientTool(clientTools, name, variants);
  return tool ? { tool, kind: "mcp" } : null;
}

function hasDeclaredIndependentReadTool(clientTools) {
  return clientTools.some((tool) => CAPABILITY_SPECS.read.aliases.includes(normalizeName(tool.name)));
}

function readShellFallback(clientTools) {
  // 先复用完整 shell 能力匹配，保证 exec_command/shell_command 的命令键、cwd
  // 和 Windows PowerShell 包装规则与普通 bash 调用完全一致。
  const shell = matchClientTool("bash", {}, clientTools);
  // 回退只对明确声明为 object 的命令 Schema 开放。缺少顶层类型且没有必填字段的
  // 旧式宽松声明无法证明命令参数形状，继续走原有拒绝路径，避免误把任意工具当 shell。
  return (shell?.tool?.parameters ?? shell?.tool?.inputSchema)?.type === "object"
    ? { tool: shell.tool, kind: READ_SHELL_FALLBACK_KIND }
    : null;
}

export function matchClientTool(handler, params, clientTools, options = {}) {
  if (!Array.isArray(clientTools) || clientTools.length === 0)
    return null;
  if (handler === "mcp_call") return matchMcpTool(params, clientTools);
  const spec = SPECS_BY_HANDLER.get(handler);
  if (!spec) return null;
  if (spec === CAPABILITY_SPECS.image_read) return selectImageTool(params, clientTools, options);
  if (spec === CAPABILITY_SPECS.read && CAPABILITY_SPECS.image_read.fields.path.keys.some(key => isImagePath(params?.[key])))
    return matchImageTool(params, clientTools, options);
  const candidates = clientTools.filter(tool =>
    !/^mcp__/iu.test(tool.name) && !isProxyToolName(tool.name) && !isImageToolName(tool.name)
    && (tool.name !== CAPABILITY_SPECS.execute.name || BRIDGEABLE.has(handler))
    && acceptsNativeArgs(tool, spec));
  const select = matches => matches.length === 1
    ? { tool: matches[0], kind: targetSpec(matches[0], spec).kind }
    : null;
  const exact = candidates.filter(tool => tool.name === handler);
  if (exact.length) return select(exact);
  for (const alias of spec.aliases) {
    const matches = candidates.filter(tool => normalizeName(tool.name) === alias);
    if (matches.length) return select(matches);
  }
  const keywords = candidates.filter(tool => {
    const name = normalizeName(tool.name);
    if (spec.miss.test(name)) return false;
    const description = normalizeName(tool.description);
    return spec.hit.test(name) || (!spec.miss.test(description) && spec.hit.test(description));
  });
  if (keywords.length) return select(keywords);
  const inferred = candidates.filter(tool => matchesSignature(tool, spec));
  if (inferred.length) return select(inferred);
  if (spec === CAPABILITY_SPECS.read && candidates.length === 0 && !hasDeclaredIndependentReadTool(clientTools))
    return readShellFallback(clientTools);
  return select(candidates.filter(tool => tool.name === CAPABILITY_SPECS.execute.name));
}

const IMAGE_PATH = /\.(?:png|jpe?g|webp|gif)$/iu;
const IMAGE_TOOL_NAMES = new Set(CAPABILITY_SPECS.image_read.aliases);
const GENERIC_READ_NAMES = new Set(["read", "read_file", "file_read", "view", "view_file", "open_file"]);
const READER_NAME = terms("reader");
const READ_PATH_KEYS = ["path", "file_path", "filePath"];
const MEDIA_FLAGS = new Set(["supportsImages", "supports_images", "canReadImages", "can_read_images",
  "imageOutput", "image_output", "mediaOutput", "media_output", "outputMedia", "output_media",
  "images", "image", "media"]);
const OUTPUT_STRUCTURE = ["outputTypes", "output_types", "mediaTypes", "media_types", "contentTypes", "content_types",
  "output", "outputSchema", "output_schema", "result", "resultSchema", "result_schema", "content", "text",
  "oneOf", "anyOf", "allOf", "items", "prefixItems", "properties", "schema", "type", "format",
  "mediaType", "media_type", "contentMediaType", "enum", "const"];
const IMAGE_READ_CLAIM = /^(?:reads?|displays?|views?|shows?|supports?(?: reading)?)\s+(?:(?:text(?: files?)?|files?)(?:,\s*(?:including\s+)?|\s+(?:and|including)\s+))?(?:an? )?images?\b/iu;
const IMAGE_READ_CLAIM_ZH = /^(?:本工具|该工具)?(?:可(?:以)?|支持)?(?:支持|读取|查看|展示|显示)(?:并(?:展示|显示))?(?:图片|图像)/u;
const TEXT_FILE_READ_CLAIM = /^reads? (?:an? )?(?:(?:utf-?\d+|plain) )?text files?\b/iu;
const IMAGE_ATTRIBUTE = "(?:metadata|descriptions?|(?:file ?)?names?|paths?|urls?)";
const TEXT_ENCODING = "(?:utf[- ]?\\d+|base[- ]?64|ascii|unicode|hex(?:adecimal)?)";
const TEXT_FORMAT = `(?:(?:plain )?(?:text|string)s?|${TEXT_ENCODING}(?:[- ]encoded)?(?: (?:text|string)s?)?)`;
const TEXT_RESULT = `(?:${TEXT_FORMAT}(?: files?)?|${IMAGE_ATTRIBUTE})`;
const ENCODED_TEXT_OUTPUT = new RegExp(`\\b(?:returns?|outputs?|provides?) (?:only )?(?:an? )?`
  + `${TEXT_ENCODING}(?:[- ]encoded)? (?:text|strings?)\\b`, "iu");
const OUTPUT_ACTION = "(?:reads?|returns?|supports?|outputs?)";
const TEXT_ONLY = new RegExp(`\\b(?:text[- ]only|only ${OUTPUT_ACTION} ${TEXT_RESULT}`
  + `|${OUTPUT_ACTION} (?:only ${TEXT_RESULT}|${TEXT_RESULT} only))\\b|纯文本|仅(?:支持|限)?(?:读取)?文本`, "iu");

// 否定须指向读图能力或图片输出。安装依赖、生成缩略图等操作建议不声明输出类型。
const IMAGE_ACTION = "(?:read|view|show|display|return|output|process|handle)";
const IMAGE_OBJECT = "(?:images?|pictures?|photos?)(?: files?)?";
const IMAGE_READ_DENIALS = [
  new RegExp("(?:\\b(?:not|never|cannot|unable to)|n['’]t) (?:use this tool to )?"
    + `(?:support(?: reading| viewing| displaying| returning)?|use this tool for|${IMAGE_ACTION}(?: or ${IMAGE_ACTION})?) `
    + `(?:an? |any |the )?${IMAGE_OBJECT}\\b`, "iu"),
  new RegExp(`\\b${IMAGE_OBJECT}(?: output| reading)? (?:(?:is|are) )?`
    + "(?:unsupported|(?:not|never|cannot be|(?:is|are)n['’]t|can['’]t be) (?:supported|read|viewed|shown|displayed|returned|processed|handled))\\b", "iu"),
  new RegExp(`\\b(?:no|not|without|except|excluding|unsupported) (?:support for )?${IMAGE_OBJECT}(?: support(?:ed)?| output)?(?:$|[,():])`, "iu"),
  /(?:不(?:能|可|支持)?|无法|禁止|请勿)(?:使用本工具)?(?:读取|查看|展示|显示|处理|返回|输出)?(?:图片|图像)|(?:图片|图像)(?:文件)?(?:不支持|无法读取)/u,
  // 仅返回文字或图片属性。输入路径的使用说明不属于输出声明。
  new RegExp(`\\b${IMAGE_OBJECT} (?:(?:are |is )?(?:returned|read|encoded|converted|provided) )?`
    + `(?:and (?:returns?|outputs?) (?:them|it) )?(?:as|in|to|into) (?:an? )?${TEXT_FORMAT}\\b`, "iu"),
  new RegExp(`\\b(?:returns?|outputs?|provides?) (?:only )?(?:an? )?${TEXT_FORMAT}\\b`, "iu"),
  /(?:图片|图像)(?:文件)?(?:仅)?(?:以|作为|转为|转换为|编码为|返回为)\s*(?:文本|字符串|utf[- ]?\d+|base[- ]?64|ascii)|以\s*(?:文本|字符串|utf[- ]?\d+|base[- ]?64|ascii)\s*(?:文本|字符串)?(?:形式)?(?:返回|读取|输出)(?:图片|图像)/iu,
  new RegExp(`${IMAGE_READ_CLAIM.source}(?: files?)? ${IMAGE_ATTRIBUTE}\\b`, "iu"),
  new RegExp(`\\b(?:${IMAGE_ACTION}s?|provides?|extracts?|supports?(?: reading)?) (?:only )?(?:an? |the )?`
    + `(?:${IMAGE_OBJECT} ${IMAGE_ATTRIBUTE}|${IMAGE_ATTRIBUTE} (?:of|for|from|to))\\b`, "iu"),
  new RegExp(`^${IMAGE_OBJECT} ${IMAGE_ATTRIBUTE}(?: only)?$`, "iu"),
  /(?:图片|图像)(?:元数据|路径|文件名|描述)/u,
  // 转介其他工具不能给当前工具授权。
  /(?:^|\b(?:for|to read|to view) images?(?: files?)?[:,]? )(?:please )?(?:use|try|call) (?:read_image|image_read|view_image|(?:an? |the )?(?:separate|different|another|image) (?:tool|viewer|reader))\b/iu,
  /\banother tool can read images?\b/iu,
  /另用|请(?:改)?使?用(?:其他|另一个)工具/u,
];
const MEDIA_WORD = /^(?:image(?:\/[\w.+*-]+|_url|s)?|output_image|media|multimodal|图片|图像)$/iu;
const TEXT_WORD = /^(?:text(?:\/[\w.+*-]+|[-_ ]only)?|plain_text|string|output_text|no[-_ ]images?|unsupported|纯文本|文本)$/iu;

function mergeCapabilityState(states) {
  const values = states.filter(Boolean);
  if (values.includes("media")) return "media";
  if (values.includes("text")) return "text";
  return "";
}

// 只解析明确的输出/媒体字段和 JSON Schema 结构。普通描述文本仍走旧的兼容规则，
// 但任意业务字段或工具名称不会单独授权图片回传。
function mediaStateOf(value, depth = 0, flag = false) {
  if (depth > 8 || value === undefined || value === null) return "";
  // JSON Schema 的 true 只表示不限制该值，不能充当媒体授权。
  if (typeof value === "boolean") return flag ? (value ? "media" : "text") : "";
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return "";
    if (flag && /^(?:false|no|none|unsupported)$/iu.test(text)) return "text";
    if (flag && /^(?:true|yes|supported)$/iu.test(text)) return "media";
    if (MEDIA_WORD.test(text)) return "media";
    if (TEXT_WORD.test(text)) return "text";
    return "";
  }
  if (Array.isArray(value)) return mergeCapabilityState(value.map(item => mediaStateOf(item, depth + 1)));
  if (typeof value !== "object") return "";
  const states = [];
  for (const key of MEDIA_FLAGS) {
    if (!Object.hasOwn(value, key)) continue;
    const state = mediaStateOf(value[key], depth + 1, true);
    if (state === "text" && typeof value[key] !== "object") return "text";
    states.push(state);
  }
  for (const key of OUTPUT_STRUCTURE) {
    if (Object.hasOwn(value, key)) states.push(mediaStateOf(value[key], depth + 1));
  }
  return mergeCapabilityState(states);
}

function explicitMediaStateOfTool(tool) {
  const values = [];
  for (const key of OUTPUT_FIELDS) {
    if (Object.hasOwn(tool ?? {}, key)) values.push(mediaStateOf(tool[key], 0, MEDIA_FLAGS.has(key)));
  }
  return values.includes("text") ? "text" : mergeCapabilityState(values);
}

function namedCapabilityOf(capabilities, tool, media = false) {
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return undefined;
  const maps = [capabilities.tools, capabilities.toolCapabilities, capabilities.tool_capabilities,
    ...media ? [capabilities.outputCapabilities, capabilities.output_capabilities, capabilities.media,
      capabilities.readMedia, capabilities.read_media] : [], capabilities];
  for (const map of maps) {
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    if (Object.hasOwn(map, tool.name)) return map[tool.name];
  }
  const key = normalizeName(tool.name);
  if (media && GENERIC_READ_NAMES.has(key)) return capabilities.readMedia ?? capabilities.read_media;
}

function descriptionMediaState(description, fallback = "") {
  if (typeof description !== "string") return fallback;
  let state = fallback;
  for (const part of description.split(/[.!?;\r\n。！？；]+/u)) {
    const sentence = part.trim().replace(/\s+/gu, " ");
    if (TEXT_ONLY.test(sentence) || ENCODED_TEXT_OUTPUT.test(sentence)) return "text";
    const claim = sentence.replace(/^[\s*•-]*(?:(?:this (?:tool|reader)|it)\s+)?(?:can\s+)?(?:also\s+)?/iu, "");
    // 通用读取只声明读取文本文件时不探测。后面的肯定读图声明仍可补充能力。
    if (!state && TEXT_FILE_READ_CLAIM.test(claim)) state = "text";
    if (!/\b(?:images?|pictures?|photos?)\b|图片|图像/iu.test(sentence)) continue;
    if (IMAGE_READ_DENIALS.some(rule => rule.test(claim))) return "text";
    if (IMAGE_READ_CLAIM.test(claim) || IMAGE_READ_CLAIM_ZH.test(claim)) state = "media";
  }
  return state;
}

// 结构化输出证据与兼容描述分开核对。撤回明确授权后，旧描述不能为排队调用补证。
function mediaEvidence(tool, clientCapabilities, dedicated = isDedicatedImageReader(tool)) {
  const requested = mediaStateOf(namedCapabilityOf(clientCapabilities, tool, true), 0, true);
  const declared = explicitMediaStateOfTool(tool);
  // 否定是硬约束。其余证据按请求、工具输出、专用名称/签名、受限描述依次使用。
  if (requested === "text" || declared === "text" || /(?:^|_)text(?:_|$)/u.test(normalizeName(tool.name)))
    return { declaration: "text", source: "explicit" };
  if (requested || declared) return { declaration: requested || declared, source: "explicit" };
  return { declaration: descriptionMediaState(tool.description, dedicated ? "media" : ""), source: "description" };
}

export function readMediaDeclaration(tool, clientCapabilities) {
  return mediaEvidence(tool, clientCapabilities).declaration;
}

function hasImageReadSignature(tool) {
  const spec = CAPABILITY_SPECS.image_read;
  return LOCAL_NAME.test(tool.name) && !isProxyToolName(tool.name)
    && acceptsNativeArgs(tool, spec) && matchesSignature(tool, spec);
}

function isDedicatedImageReader(tool) {
  return isImageToolName(tool.name) || hasImageReadSignature(tool);
}

// 通用读取必须能只传一个字符串路径。分页可选，未知路径别名、额外必填项、
// 远端服务名及写入类工具都不能凭媒体输出字段获得本机读取权限。
function genericReadName(tool) {
  const name = normalizeName(tool.name);
  if (!LOCAL_NAME.test(tool.name)
    || isProxyToolName(tool.name) || isImageToolName(tool.name) || name === "execute"
    || CAPABILITY_SPECS.read.miss.test(name) || /delete|remove|unlink|rename|truncate/u.test(name)) return false;
  if (GENERIC_READ_NAMES.has(name) || CAPABILITY_SPECS.read.hit.test(name) || READER_NAME.test(name)) return true;
  const description = normalizeName(tool.description);
  if (CAPABILITY_SPECS.read.miss.test(description)) return false;
  const keys = bindFields(CAPABILITY_SPECS.read, propertiesOf(tool));
  return CAPABILITY_SPECS.read.hit.test(description)
    || Boolean((keys.offset || keys.limit) && matchesSignature(tool, CAPABILITY_SPECS.read));
}

export function mediaReadPathKey(tool) {
  const props = propertiesOf(tool);
  const parameters = tool.parameters ?? tool.inputSchema;
  if (!props || !acceptsType(parameters, "object")) return;
  const paths = CAPABILITY_SPECS.image_read.fields.path.keys.filter(key => Object.hasOwn(props, key));
  const [key] = paths;
  if (paths.length !== 1 || !READ_PATH_KEYS.includes(key) || !props[key] || !acceptsType(props[key])) return;
  const { required = [] } = parameters;
  if (!Array.isArray(required) || required.some(name => name !== key)) return;
  if (genericReadName(tool)) return key;
}

export function readMediaCandidate(clientTools, clientCapabilities) {
  let candidate;
  for (const tool of clientTools) {
    const pathKey = mediaReadPathKey(tool);
    if (!pathKey) continue;
    if (candidate) return null;
    candidate = { tool, pathKey };
  }
  if (!candidate) return null;
  const { tool } = candidate;
  if (clientTools.some(other => other !== tool && other.name === tool.name)) return null;
  return { ...candidate, ...mediaEvidence(tool, clientCapabilities) };
}

const READ_MEDIA_REFUSAL = "客户端 Read 的图片输出能力未被当前会话明确确认，不能安全读取图片。请直接提供图片附件，或使用客户端声明的图片工具。";

// 绑定和探测均在最新声明上重选唯一目标，排队后不可更名、换路径键或增加歧义。
// 只有复核原探测调用时才允许 probing 状态再次通过。
export function readMediaDecision(params, clientTools, options = {}) {
  if (!isImagePath(params?.path ?? params?.file_path ?? params?.filePath)
    || CAPABILITY_SPECS.image_read.fields.path.keys.filter(key => params[key] != null).length !== 1
    || !Array.isArray(clientTools) || remoteAttachmentReason(params, options)) return null;
  const candidate = readMediaCandidate(clientTools, options.clientCapabilities);
  if (!candidate) return null;
  const { tool, pathKey: key, declaration, source } = candidate;
  const bound = options.readMediaCapability;
  if (declaration === "text" || ["withdrawn", "text"].includes(bound?.state)
    || (bound?.toolName && (tool.name !== bound.toolName || key !== bound.pathKey)))
    return { refusal: READ_MEDIA_REFUSAL };
  if (bound?.state === "probing") {
    if (!options.allowProbe) return { refusal: READ_MEDIA_REFUSAL };
  } else {
    if (bound?.source === "explicit" && (source !== "explicit" || declaration !== "media"))
      return { refusal: READ_MEDIA_REFUSAL };
    if (bound?.source === "description" && declaration !== "media") return { refusal: READ_MEDIA_REFUSAL };
    if (declaration === "media" || bound?.state === "media") return { tool, kind: "image" };
  }
  if (options.allowProbe === true && propertiesOf(tool)[key]?.type)
    return { tool, kind: "read", mediaMode: "probe" };
  return null;
}

export function isImageToolName(name) {
  return IMAGE_TOOL_NAMES.has(normalizeName(name));
}

export function isImagePath(value) {
  return typeof value === "string" && IMAGE_PATH.test(value.trim());
}

export function remoteAttachmentReason(params, context) {
  const paths = CAPABILITY_SPECS.image_read.fields.path.keys
    .filter(key => params[key] != null).map(key => String(params[key]).trim().replaceAll("\\", "/"));
  const id = params.fileId || params.file_id || paths.flatMap(raw => raw.split("/"))
    .find(part => part && context.attachmentTypes?.has(part));
  if (id && /^image\//iu.test(context.attachmentTypes?.get(id) ?? ""))
    return "这是已传入会话的图片附件，请直接查看消息中的图片。不要用本地文件工具反复读取附件编号。";
  if (id || paths.some(raw => /(?:^|\/)\.capy\/(?:attachments|files)\//iu.test(raw) || /^capy:\/\//iu.test(raw)))
    return "这是远端附件，无法确认本机路径。请查看会话附件，或请用户提供可访问的本地文件路径。";
  return "";
}

// MCP 指名调用不能改派其他工具。用同一份声明同时决定是否允许读取和如何结算结果。
export function checkClientRead(tool, args, context, descriptor = describeClientTool(tool, context?.clientCapabilities)) {
  const { normalizedName: key, dedicatedImage: image } = descriptor;
  if (!CAPABILITY_SPECS.read.aliases.includes(key) && !image && !genericReadName(tool)) return { image: false };
  const reason = remoteAttachmentReason(args, context);
  if (reason) return { refusal: reason };
  if (image) return descriptor.mediaDeclaration === "text"
    ? { refusal: READ_MEDIA_REFUSAL } : { image };
  const paths = CAPABILITY_SPECS.image_read.fields.path.keys.filter(name => args[name] != null);
  if (!paths.some(name => isImagePath(args[name]))) return { image };
  if (paths.length !== 1 || paths[0] !== descriptor.mediaPathKey) return { refusal: READ_MEDIA_REFUSAL };
  const listedTools = Array.isArray(context?.clientTools) ? context.clientTools : [tool];
  const decision = readMediaDecision(args, listedTools, {
    clientCapabilities: context?.clientCapabilities,
    readMediaCapability: context?.readMediaCapability,
    allowProbe: context?.allowReadMediaProbe === true || context?.readMediaCapability?.state === "unknown",
  });
  if (decision?.tool === tool)
    return { image: decision.kind === "image", mediaProbe: decision.mediaMode === "probe" };
  return { refusal: decision?.refusal ?? "请使用客户端声明的图片工具，不能用文本工具读取图片。" };
}

export function clientReadRefusal(name, args, context) {
  return checkClientRead({ name }, args, context).refusal ?? "";
}

function selectImageTool(params, clientTools, options) {
  const spec = CAPABILITY_SPECS.image_read;
  const named = clientTools.filter(tool => isImageToolName(tool.name) && acceptsNativeArgs(tool, spec));
  const dedicated = named.length ? named : clientTools.filter(hasImageReadSignature);
  if (dedicated.length) return dedicated.length === 1
    && readMediaDeclaration(dedicated[0], options.clientCapabilities) === "media"
    ? { tool: dedicated[0], kind: spec.kind } : null;
  const negotiated = readMediaDecision(params, clientTools, options);
  return negotiated?.tool ? negotiated : null;
}

export function matchImageTool(params, clientTools, options = {}) {
  const raw = params?.path ?? params?.file_path ?? params?.filePath;
  if (typeof raw !== "string" || !isImagePath(raw) || remoteAttachmentReason(params, options)
    || CAPABILITY_SPECS.image_read.fields.path.keys.filter(key => params[key] != null).length !== 1)
    return null;
  if (!Array.isArray(clientTools) || clientTools.length === 0)
    return null;
  return selectImageTool(params, clientTools, options);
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

function shellDialectOf(tool) {
  const name = String(tool?.name ?? "");
  const spec = CAPABILITY_SPECS.shell;
  if (spec.powerShell.test(name)) return "powershell";
  if (/\b(?:bash|posix|sh)\b/iu.test(name)) return "posix";
  const description = String(tool?.description ?? "");
  // 不把排除的方言当成执行环境。Windows 下 exec_command 的历史默认值仅在没有方言证据时使用。
  const affirmed = description.replace(/\b(?:not|no|without|avoid|instead of|rather than|never|doesn['’]t)\s+(?:(?:use|using|run|running|support|in|on|with)\s+)*(?:windows\s+)?(?:powershell|pwsh|bash|posix|sh)\b/giu, "");
  if (/\b(?:powershell|pwsh)\b/iu.test(affirmed))
    return process.platform === "win32" || !/\bon windows\b/iu.test(affirmed) ? "powershell" : "posix";
  if (/\b(?:bash|posix|sh)\b/iu.test(affirmed) || /\b(?:powershell|pwsh)\b/iu.test(description)) return "posix";
  return process.platform === "win32" && spec.windowsPowerShell.test(name) ? "powershell" : "posix";
}

export function isPowerShellTool(tool) {
  return shellDialectOf(tool) === "powershell";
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

function guardCapabilityState(value, depth = 0) {
  if (depth > 6 || value === undefined || value === null) return "";
  if (typeof value === "boolean") return value ? "supported" : "unsupported";
  if (typeof value === "string") {
    const text = value.trim().toLowerCase().replaceAll("-", "_");
    if (/^(?:unsupported|unparseable|cannot_parse|cannot_handle|false|no|none)$/u.test(text)) return "unsupported";
    if (/^(?:supported|parseable|can_parse|can_handle|true|yes)$/u.test(text)) return "supported";
    return "";
  }
  if (typeof value !== "object" || Array.isArray(value)) return "";
  for (const key of ["parseable", "canParse", "can_parse", "supports", "supported", "accepts", "understands"])
    if (Object.hasOwn(value, key)) {
      const state = guardCapabilityState(value[key], depth + 1);
      if (state) return state;
    }
  return "";
}

// 请求字段优先于宿主的全局兜底。只有明确的支持/不支持声明才覆盖 fallback，
// 没有声明时继续使用 MAGPIE_CAPY_STRIP_COAUTHOR_GUARD 的现有值。
export function coAuthorGuardPolicy(capabilities, fallback = false) {
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return Boolean(fallback);
  const values = [];
  for (const key of ["coAuthorGuard", "co_author_guard", "coauthorGuard", "coauthor_guard",
    "supportsCoAuthorGuard", "supports_co_author_guard", "canParseCoAuthorGuard", "can_parse_co_author_guard"])
    if (Object.hasOwn(capabilities, key)) values.push(capabilities[key]);
  for (const parent of ["guard", "guards", "tool", "tools", "command", "commands"]) {
    const value = capabilities[parent];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const key of ["coAuthorGuard", "co_author_guard", "coauthorGuard", "coauthor_guard"])
        if (Object.hasOwn(value, key)) values.push(value[key]);
    }
  }
  for (const value of values) {
    const state = guardCapabilityState(value);
    if (state === "unsupported") return true;
    if (state === "supported") return false;
  }
  return Boolean(fallback);
}

// 当前请求可全局覆盖客户端默认值，也可只为一个精确命名的工具声明能力。
export function toolGuardPolicy(tool, context) {
  const local = coAuthorGuardPolicy(tool.capabilities, context.guardPolicy);
  const request = coAuthorGuardPolicy(context.clientCapabilities, local);
  return coAuthorGuardPolicy(namedCapabilityOf(context.clientCapabilities, tool), request);
}

function deliveryFlag(value) {
  if (typeof value === "string") return DELIVERY_FLAGS.includes(value) || undefined;
  if (Array.isArray(value)) return value.some(key => DELIVERY_FLAGS.includes(key)) || undefined;
  if (!value || typeof value !== "object") return;
  const flags = DELIVERY_FLAGS.filter(key => Object.hasOwn(value, key)).map(key => value[key]);
  if (flags.includes(false)) return false;
  if (flags.includes(true)) return true;
}

function fileDeliveryOf(tool, capabilities) {
  const named = namedCapabilityOf(capabilities, tool);
  return deliveryFlag(named) ?? deliveryFlag(named?.capabilities)
    ?? deliveryFlag(tool.capabilities) ?? deliveryFlag(tool);
}

// 只从本轮允许的精确原名中选择。显式声明优先，兼容名不能消除重名或同级歧义。
export function selectFileDeliveryTool(clientTools, toolChoice, clientCapabilities) {
  if (!Array.isArray(clientTools) || toolChoice === "none") return null;
  const forced = forcedToolName(toolChoice);
  const declared = [];
  const aliases = [];
  for (const tool of clientTools) {
    if (typeof tool?.name !== "string" || !/^[\p{L}\p{N}_.:/-]{1,128}$/u.test(tool.name)
      || isProxyToolName(tool.name) || (forced && forced !== tool.name)) continue;
    const flag = fileDeliveryOf(tool, clientCapabilities);
    if (flag === true) declared.push(tool);
    else if (flag !== false && tool.name === FILE_DELIVERY_ALIAS) aliases.push(tool);
  }
  const candidates = declared.length ? declared : aliases;
  if (candidates.length !== 1) return null;
  const [selected] = candidates;
  return clientTools.filter(tool => tool?.name === selected.name).length === 1 ? selected : null;
}

// ToolDescriptor 只保留值快照，不冻结调用方的 Schema，也不把请求能力写入发现清单。
export function describeClientTool(tool, capabilities, guardFallback = false) {
  const name = String(tool.name ?? "");
  const normalizedName = normalizeName(name);
  const namespace = /^(.*)(?:__|[.:/])[^.:/]+$/u.exec(name)?.[1] ?? "";
  const local = isLocalPathTool(name);
  const spec = local || name === CAPABILITY_SPECS.execute.name ? SPECS_BY_ALIAS.get(normalizedName) : undefined;
  const parameters = tool.parameters ?? tool.inputSchema;
  const dedicatedImage = isDedicatedImageReader(tool);
  const { declaration, source } = mediaEvidence(tool, capabilities, dedicatedImage);
  return Object.freeze({
    name, normalizedName, namespace,
    resourceScope: spec?.resourceScope ?? "client", operationEffect: spec?.operationEffect ?? "unknown",
    inputKeys: Object.freeze(Object.keys(propertiesOf(tool) ?? {})),
    required: Object.freeze(Array.isArray(parameters?.required) ? parameters.required.filter(key => typeof key === "string") : []),
    dedicatedImage, mediaPathKey: mediaReadPathKey(tool), mediaDeclaration: declaration, mediaSource: source,
    shellDialect: shellDialectOf(tool),
    guardPolicy: toolGuardPolicy(tool, { clientCapabilities: capabilities, guardPolicy: guardFallback }),
    fileDelivery: fileDeliveryOf(tool, capabilities),
  });
}

// 给 DSH 的 pwsh 工具合成可读 description：跳过 Capy 的 co-author guard，取真实命令
// （已重定向到 clientRoot）的第一行非空内容，压空白，超长用省略号。
export function summarizeShellCommand(command) {
  const text = stripCapyCoAuthorGuard(command).replace(/\r\n?/gu, "\n").trim()
    .replace(/^Run shell command:\s*/u, "");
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
export function wrapPosixForPowerShell(command, options = {}) {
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
export function sanitizeCapySpoolPath(filePath) {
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

export function mapClientPath(value, root) {
  return sanitizeCapySpoolPath(resolveAgainstRoot(String(value ?? ""), root));
}

export function patchTextOf(args) {
  return args.patchText ?? args.patch ?? args.diff ?? args.input ?? "";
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

function commandTimeoutMs(args) {
  const ms = args.timeoutMs ?? args.timeout_ms;
  if (Number.isFinite(ms) && ms >= 0)
    return ms;
  const seconds = Number(args.timeoutSeconds ?? args.timeout_seconds);
  if (seconds > 0 && Number.isFinite(seconds * 1000))
    return seconds * 1000;
  // 无单位的旧字段兼容两种上游形状。显式单位不参与此推断。
  if (Number.isFinite(args.timeout) && args.timeout >= 0)
    return args.timeout <= 3600 ? args.timeout * 1000 : args.timeout;
}

function shellArguments(handler, args, tool, options, keys) {
  let command = String(args.command ?? args.cmd ?? args.script ?? "");
  const requestedCwd = args.cwd ?? args.workdir;
  const posixHandler = handler === "bash" || handler === "shell";
  const powerShell = posixHandler && (options.descriptor?.shellDialect ?? shellDialectOf(tool)) === "powershell";
  const { cwd: cwdKey, timeout: timeoutKey } = keys;
  const effectiveRoot = requestedCwd !== undefined ? resolveAgainstRoot(requestedCwd, options.root) : options.root;
  let resolvedCwd = effectiveRoot;
  if (requestedCwd !== undefined && isCapyWorktree(options.worktreeRoot) && options.root && options.worktreeRoot !== options.root) {
    const rel = path.relative(options.worktreeRoot, resolveAgainstRoot(requestedCwd, options.worktreeRoot));
    if (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))
      resolvedCwd = rel === "" ? options.root : resolveAgainstRoot(rel, options.root);
  }
  if (options.worktreeRoot && options.root && options.worktreeRoot !== options.root)
    command = redirectWorktreePathInCommand(command, options.worktreeRoot, options.root);
  // description 取重定向后、包装前的真实命令，不再展示 Capy worktree 路径或 guard。
  const summary = summarizeShellCommand(command);
  // 客户端工具支持 workdir/cwd 时直接交给它设置工作目录；否则在包装命令里 Set-Location。
  // 注意：不能给 Codex exec_command 传 `shell: "...\\bash.exe"`，Windows 下 Codex 会将其解析为
  // `C:\Windows\system32\bash.exe`（WSL）而非 Git Bash；继续走 wrapPosixForPowerShell 显式调用 Git Bash。
  if (powerShell && command.trim())
    command = wrapPosixForPowerShell(command, { root: cwdKey ? "" : resolvedCwd });
  const out = { [keys.command]: command };
  // 仅给声明了 description 的工具补齐描述，优先使用调用方传来的文案。
  if (keys.description) {
    const given = typeof args.description === "string" ? args.description.trim() : "";
    const description = given || summary || "Run shell command on the client";
    // worktree 本身作为执行根时只缩短卡片上的路径，不改实际命令。
    const displayRoot = options.root && options.root !== options.worktreeRoot ? options.root : ".";
    out.description = redirectWorktreePathInCommand(description, options.worktreeRoot, displayRoot);
  }
  const timeout = commandTimeoutMs(args);
  if (timeoutKey && timeout !== undefined)
    out[timeoutKey] = /seconds$/iu.test(timeoutKey) ? timeout / 1000 : timeout;
  if (resolvedCwd && cwdKey)
    out[cwdKey] = resolvedCwd;
  return out;
}

function shellQuote(value) {
  return `'${String(value ?? "").replaceAll("'", "'\\''")}'`;
}

function readRangeValue(value, fallback, maximum = 10_000) {
  const number = Number(value);
  if (!Number.isFinite(number))
    return fallback;
  return Math.max(1, Math.min(maximum, Math.trunc(number)));
}

function readShellCommand(params, options) {
  const rawPath = params.path ?? params.file_path ?? params.filePath ?? params.filepath ?? params.filename ?? params.file ?? "";
  let filePath = mapClientPath(rawPath, options.root);
  if (options.worktreeRoot && options.root && options.worktreeRoot !== options.root)
    filePath = redirectWorktreePathInCommand(filePath, options.worktreeRoot, options.root);
  const offset = readRangeValue(params.offset ?? params.start_line ?? params.startLine ?? params.from, 1);
  const limit = readRangeValue(params.limit ?? params.lines ?? params.num_lines ?? params.numLines ?? params.count, 2_000);
  // 通过 argv 传路径，脚本本身只读文件。单引号由 shellQuote 编码，路径中的命令字符不会
  // 变成 shell 语法。Node 的 UTF-8 解码在 Windows Git Bash、Linux 和 macOS 上一致。
  const script = "const fs=require('node:fs');const p=process.argv[1];const start=Number(process.argv[2]);const limit=Number(process.argv[3]);const text=fs.readFileSync(p,'utf8');const lines=text.split(/\\r?\\n/u);process.stdout.write(lines.slice(start-1,start-1+limit).join('\\n'));";
  return `node -e ${shellQuote(script)} -- ${shellQuote(filePath)} ${offset} ${limit}`;
}

function readShellArguments(params, tool, options) {
  const keys = bindFields(CAPABILITY_SPECS.shell, propertiesOf(tool), true);
  return shellArguments("bash", { command: readShellCommand(params, options) }, tool, options, keys);
}

// 只改原生 shell 或明确指名的本地 shell 工具。先于 execute 编码、目录重定向
// 和 PowerShell 包装选择一次命令，原调用及其防重签名始终不变。
function selectShellCommand(handler, args, tool, strip) {
  const native = handler === "bash" || handler === "shell";
  if (!native && !(handler === "mcp_call" && isLocalPathTool(tool.name)
    && CAPABILITY_SPECS.shell.aliases.includes(normalizeName(tool.name)))) return { args };
  const keys = native ? ["command", "cmd", "script"] : CAPABILITY_SPECS.shell.fields.command.keys;
  const key = keys.find(name => typeof args?.[name] === "string");
  if (!key) return { args };
  const command = stripCapyCoAuthorGuard(args[key]);
  if (command === args[key]) return { args };
  return { args: strip ? { ...args, [key]: command } : args, guardedCommand: true };
}

function prepareArguments(handler, params, tool, options) {
  const raw = handler === "mcp_call" ? params?.arguments : params;
  const args = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return selectShellCommand(handler, args, tool, options.stripCoAuthorGuard);
}

export function buildArguments(handler, params, tool, options = {}) {
  return mapArguments(handler, prepareArguments(handler, params, tool, options).args, tool, options);
}

function mapArguments(handler, args, tool, options) {
  const kind = options.kind ?? (handler === "mcp_call" ? "mcp" : SPECS_BY_HANDLER.get(handler)?.kind);
  if (kind === "mcp") return args;
  if (kind === READ_SHELL_FALLBACK_KIND)
    return readShellArguments(args, tool, options);
  const spec = targetSpec(tool, SPECS_BY_KIND.get(kind));
  if (!spec || (spec.name && tool.name !== spec.name)) return args;
  const props = propertiesOf(tool);
  const keys = bindFields(spec, props, true);
  if (spec.adapt) return spec.adapt(handler, args, tool, options, keys);
  const out = {};
  for (const [name, field] of Object.entries(spec.fields)) {
    const key = keys[name];
    if (!key) continue;
    const value = field.value(args, options);
    if (value !== undefined) out[key] = value;
    else if (props && Object.hasOwn(props, key)) {
      const schemaDefault = props[key]?.default;
      if (schemaDefault !== undefined && typeof schemaDefault !== "object") out[key] = schemaDefault;
      else if (field.declaredDefault !== undefined && acceptsType(props[key], field.type)) out[key] = field.declaredDefault;
    }
  }
  // Capy 的 limit 是行数。目标 to 是一基闭区间的末行，先对行数限幅再换算。
  if (spec === CAPABILITY_SPECS.read && keys.limit === "to" && out.to !== undefined) {
    const start = out[keys.offset] ?? 1;
    const end = start + (out.to - 1);
    if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end)) return null;
    if (keys.offset === "from") out.from = start;
    out.to = end;
  }
  return out;
}

function missingRequired(args, { required }) {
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

// 结果整形和再次选择只用原始标量。MCP 的嵌套实参只留一份编码值，不持有外部可变引用。
function encodedClientCall(handler, params, args, descriptor, kind, mediaMode, guardedCommand) {
  const spec = SPECS_BY_HANDLER.get(handler) ?? CAPABILITY_SPECS.mcp;
  const named = spec === CAPABILITY_SPECS.mcp;
  const input = named ? args : params;
  const originalPath = String(input?.path ?? input?.file_path ?? input?.filePath ?? input?.image_path ?? input?.imagePath ?? "");
  const snapshot = Object.freeze(Object.fromEntries(Object.entries(params ?? {})
    .filter(([, value]) => value == null || ["string", "number", "boolean"].includes(typeof value))));
  const shellFallback = kind === READ_SHELL_FALLBACK_KIND;
  const callPlan = Object.freeze({
    handler, targetName: descriptor.name, kind,
    channel: spec.channel,
    resourceScope: named ? descriptor.resourceScope : spec.resourceScope,
    operationEffect: named ? descriptor.operationEffect : spec.operationEffect,
    mediaMode: mediaMode ?? (kind === "image" ? "image" : "text"),
    shellFallback, shellDialect: kind === "run" || shellFallback ? descriptor.shellDialect : undefined,
    guardPolicy: descriptor.guardPolicy, guardedCommand: guardedCommand === true,
    encodedArgs: JSON.stringify(args), originalPath, params: snapshot,
  });
  return { call: { name: callPlan.targetName, arguments: callPlan.encodedArgs }, callPlan,
    ...guardedCommand ? { guardedCommand: true } : {} };
}

export function buildClientCall(handler, params, tool, options = {}) {
  const descriptor = describeClientTool(tool, options.clientCapabilities, options.stripCoAuthorGuard);
  const kind = options.kind ?? (handler === "mcp_call" ? "mcp" : targetSpec(tool, SPECS_BY_HANDLER.get(handler))?.kind);
  const prepared = prepareArguments(handler, params, tool, { stripCoAuthorGuard: descriptor.guardPolicy });
  // 探测保留 read 结果语义，输入仅发送图片路径，不传文本分页参数。
  const args = mapArguments(handler, prepared.args, tool, {
    ...options, descriptor, kind: options.mediaMode === "probe" && kind === "read" ? "image" : kind,
  });
  if (!args)
    return { error: `无法把 ${handler} 映射到客户端工具 ${tool.name}。本次调用未执行，请按客户端声明的参数格式调用可用工具。` };
  const missing = missingRequired(args, descriptor);
  if (missing)
    return { error: `调用 ${tool.name} 缺少必需参数 ${missing}。本次调用未执行，请按工具声明补齐参数后再调用。` };
  return encodedClientCall(handler, params, args, descriptor, kind, options.mediaMode, prepared.guardedCommand);
}

// 代理信封和目标参数各允许一次字符串解码。省略参数兼容无参工具，显式非法值不能降为空调用。
const PROXY_ARGUMENTS_MAX_BYTES = 1024 * 1024;
export function parseProxyArguments(input = {}) {
  if (typeof input === "string") {
    if (input.length > PROXY_ARGUMENTS_MAX_BYTES || Buffer.byteLength(input) > PROXY_ARGUMENTS_MAX_BYTES)
      return { error: "代理 arguments 超过 1 MiB 上限，本次调用未执行。" };
    try {
      input = JSON.parse(input);
    } catch {
      return { error: "代理 arguments 不是有效的 JSON，本次调用未执行。" };
    }
  }
  if (!input || typeof input !== "object" || Array.isArray(input)
      || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null))
    return { error: "代理 arguments 必须是 JSON 对象，本次调用未执行。" };
  return { args: input };
}

// 代理只能按本机能力的完整别名改写路径。带服务前缀的名称、关键词和签名推断都不能授权改写。
function isLocalPathTool(name) {
  const key = normalizeName(name);
  return LOCAL_NAME.test(name) && LOCAL_PATH_TOOL_NAMES.has(key);
}

// 先判断原始附件标识，再解析本地路径，不改写调用者的对象。
export function buildProxyCall(tool, input, context, worktreeRoot, requestedName = tool.name) {
  const parsed = parseProxyArguments(input);
  if (parsed.error) return parsed;
  const descriptor = describeClientTool(tool, context.clientCapabilities, context.guardPolicy);
  const prepared = selectShellCommand("mcp_call", parsed.args, tool, descriptor.guardPolicy);
  const args = { ...prepared.args };
  const checked = checkClientRead(tool, args, context, descriptor);
  const { refusal, image } = checked;
  if (refusal)
    return { error: refusal };
  if (descriptor.resourceScope === "local") {
    const root = context.clientRoot || (typeof worktreeRoot === "string" ? worktreeRoot : "");
    for (const key of [...READ_PATH_KEYS, "workdir", "cwd"]) {
      if (key === "filePath" && !image && !checked.mediaProbe) continue;
      if (typeof args[key] === "string" && args[key].trim())
        args[key] = READ_PATH_KEYS.includes(key)
          ? mapClientPath(args[key], root)
          : resolveAgainstRoot(args[key], root);
    }
    if (typeof args.patch === "string")
      args.patch = rewritePatchPaths(args.patch, root);
  }
  const missing = missingRequired(args, descriptor);
  if (missing)
    return { error: `调用 ${tool.name} 缺少必需参数 ${missing}。本次调用未执行，请先用 describe=true 查询参数结构，在 arguments 中补齐后再调用。` };
  try {
    const mode = checked.mediaProbe ? "probe" : image ? "image" : "text";
    const built = encodedClientCall("mcp_call", { name: requestedName }, args, descriptor, "proxy", mode, prepared.guardedCommand);
    return {
      ...built,
      image,
      mediaProbe: checked.mediaProbe === true,
      originalPath: built.callPlan.originalPath
    };
  } catch {
    return { error: "代理 arguments 无法编码为 JSON，请检查参数值和嵌套深度。本次调用未执行。" };
  }
}

export function patchPaths(patchText) {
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
