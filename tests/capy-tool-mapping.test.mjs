import test from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { claudeRead, openCodeRead } from "./fixtures/multimodal-read.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import {
  BRIDGEABLE, PROXY_TOOL_NAME, buildClientCall, buildProxyCall, clientReadRefusal, describeClientTool, forcedToolName,
  isBridgeableHandler, isExtraClientTool, isPowerShellTool, matchClientTool, matchImageTool, mcpToolsOf,
  nativeToolCode, parseClientTools, readMediaDeclaration, redirectWorktreePathInCommand, remoteAttachmentReason,
  rewriteCapyTools, rewritePatchPaths, stripCapyCoAuthorGuard, summarizeShellCommand,
} from "../src/capy/application/tool-mapping.mjs";
import {
  DEFAULT_MCP_RESULT_MAX_CHARS, UNRETURNED_TOOL_CAUTION, fail, failureResult, inferToolError,
  ok, shapeClientResult, shapeImageResult, toolTimeoutMessage, truncateToolText,
} from "../src/capy/application/tool-result-shaper.mjs";

const root = resolve("demo-client");
const worktreeRoot = resolve(".capy", "worktrees", "demo");
const guard = "__capy_co_author=demo\r\n# shim\r\nunset __capy_co_author\r\n\r\n";

function tool(name, properties = {}, required = []) {
  return { name, parameters: { type: "object", properties, required } };
}

function callArgs(built) {
  assert.ok(built.call, built.error);
  return JSON.parse(built.call.arguments);
}

test("parseClientTools 兼容嵌套和扁平声明，过滤非函数和空名称", () => {
  const parsed = parseClientTools([
    null, [], { type: "custom", name: "skip" }, { name: " " },
    { type: "function", function: { name: " read ", description: "Read", parameters: { required: ["path"] } } },
    { name: "lookup", parameters: [] },
  ]);
  assert.deepEqual(parsed, [
    { name: "read", description: "Read", parameters: { required: ["path"] } },
    { name: "lookup", description: "", parameters: { type: "object", properties: {} } },
  ]);
  assert.deepEqual(parseClientTools({}), []);
});

test("mcpToolsOf 递归去除 x-mcp-header 标注，保留字段和原声明", () => {
  const item = { type: "string", "x-mcp-header": "scope" };
  const input = tool("lookup", { scope: { oneOf: [item] } }, ["scope"]);
  input.parameters["x-mcp-header"] = "demo";
  const [projected] = mcpToolsOf([input]);
  assert.deepEqual(projected, {
    name: "lookup", description: "lookup",
    inputSchema: { type: "object", properties: { scope: { oneOf: [{ type: "string" }] } }, required: ["scope"] },
  });
  assert.equal(item["x-mcp-header"], "scope");
  assert.equal(input.parameters["x-mcp-header"], "demo");
});

test("额外工具排除原生名和带前缀的代理名，强制选择和可桥接范围保持独立", () => {
  for (const name of ["", "READ", "pwsh", "execute", PROXY_TOOL_NAME, "dsh." + PROXY_TOOL_NAME, "mcp__dsh__" + PROXY_TOOL_NAME])
    assert.equal(isExtraClientTool({ name }), false);
  assert.equal(isExtraClientTool({ name: "lookup" }), true);
  assert.equal(forcedToolName({ function: { name: " read " }, name: "other" }), "read");
  assert.equal(forcedToolName({ name: " lookup " }), "lookup");
  assert.equal(forcedToolName("required"), "");
  assert.equal(isBridgeableHandler("mcp_call"), true);
  assert.equal(isBridgeableHandler("file_read"), true);
  assert.equal(isBridgeableHandler("execute"), false);
});

test("能力表统一图片别名的本地路径、MCP 过滤和原生入口边界", () => {
  assert.deepEqual(BRIDGEABLE, new Set([
    "bash", "shell", "read", "file_read", "write", "file_write", "edit", "apply_patch", "mcp_call",
  ]));
  for (const name of ["read_image", "readimage", "image_read", "view_image", "ViewImage"]) {
    const target = tool(name, { path: { type: "string" } });
    assert.equal(isExtraClientTool(target), false);
    assert.equal(isBridgeableHandler(name), false);
    const image = buildProxyCall(target, { path: "photo.png" }, { clientRoot: root });
    assert.equal(callArgs(image).path, join(root, "photo.png"));
    assert.equal(image.callPlan.mediaMode, "image");
    assert.equal(image.callPlan.resourceScope, "local");
    const remote = { ...target, name: "mcp__other__" + name };
    assert.equal(isExtraClientTool(remote), true);
    const proxied = buildProxyCall(remote, { path: "photo.png" }, { clientRoot: root });
    assert.equal(callArgs(proxied).path, "photo.png");
    assert.equal(proxied.callPlan.resourceScope, "client");
  }
  for (const name of ["glob", "grep", "exec_command", "execute"]) {
    assert.equal(isExtraClientTool({ name }), name !== "execute");
    assert.equal(callArgs(buildProxyCall({ name }, { path: "demo" }, { clientRoot: root })).path,
      name === "execute" ? "demo" : join(root, "demo"));
  }
});

test("ToolDescriptor 只保存当前名称、签名、输出能力和命名空间的冻结快照", () => {
  const inputSchema = tool("Read", { filePath: { type: "string" } }, ["filePath"]).parameters;
  const target = { name: "Read", inputSchema };
  const capabilities = { tools: { Read: { supportsImages: true } } };
  const descriptor = describeClientTool(target, capabilities);
  assert.ok(Object.isFrozen(descriptor) && Object.isFrozen(descriptor.inputKeys) && Object.isFrozen(descriptor.required));
  assert.equal(descriptor.name, "Read");
  assert.equal(descriptor.normalizedName, "read");
  assert.equal(descriptor.namespace, "");
  assert.equal(descriptor.mediaPathKey, "filePath");
  assert.equal(descriptor.operationEffect, "read");
  inputSchema.required.push("page");
  inputSchema.properties.page = { type: "integer" };
  capabilities.tools.Read.supportsImages = false;
  assert.deepEqual(descriptor.inputKeys, ["filePath"]);
  assert.deepEqual(descriptor.required, ["filePath"]);
  assert.equal(descriptor.mediaDeclaration, "media");
  assert.equal(describeClientTool(target, capabilities).mediaDeclaration, "text");
  assert.equal(describeClientTool({ name: "mcp__demo__Read" }).namespace, "mcp__demo");
  assert.equal(describeClientTool({ name: "repo.read" }).namespace, "repo");
});

test("原生匹配在参数兼容的候选中优先用精确名，其次别名", () => {
  const exact = tool("read", { path: {} });
  const alias = tool("read_file", { file_path: {} });
  assert.deepEqual(matchClientTool("read", {}, [alias, exact]), { tool: exact, kind: "read" });
  assert.equal(matchClientTool("read", {}, [tool("read", { path: { type: "array" } }), alias]).tool, alias);
  assert.equal(matchClientTool("read", {}, [tool("read_image"), tool("mcp__demo__read")]), null);
});

test("多个关键词、规范化别名或重复精确名均拒绝猜测", () => {
  for (const names of [["open_notes", "view_notes"], ["read-file", "read_file"], ["read", "read"]]) {
    const list = names.map(name => tool(name));
    assert.equal(matchClientTool("read", {}, list), null);
    assert.equal(matchClientTool("read", {}, list.reverse()), null);
  }
});

test("MCP 精确匹配优先，去掉服务前缀后仍有歧义就拒绝", () => {
  const list = [tool("save-note"), tool("save_note")];
  assert.equal(matchClientTool("mcp_call", { name: "save-note" }, list).tool, list[0]);
  assert.equal(matchClientTool("mcp_call", { name: "demo:save_note", serverKey: "demo" }, list).tool, list[1]);
  assert.equal(matchClientTool("mcp_call", { name: "save.note" }, list), null);
  const remote = tool("mcp__demo__find");
  assert.deepEqual(matchClientTool("mcp_call", { name: "demo.find" }, [remote]), { tool: remote, kind: "mcp" });
});

test("图片工具要求兼容的路径参数，文本工具不能读图片", () => {
  const image = tool("view_image", { file_path: { type: "string" } });
  const list = [tool("read_image", { query: {} }), image];
  const params = { file_path: "fig.WEBP" };
  assert.deepEqual(matchImageTool(params, list), { tool: image, kind: "image" });
  assert.equal(matchImageTool({ path: "notes.md" }, list), null);
  assert.match(clientReadRefusal("read_file", params, {}), /图片工具/u);
  assert.equal(clientReadRefusal("view_image", params, {}), "");
  assert.deepEqual(callArgs(buildClientCall("read", params, image, { root, kind: "image" })), {
    file_path: join(root, "fig.WEBP"),
  });
});

const [dshRead, dshReadImage] = parseClientTools([
  {
    ...tool("read", { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, ["file_path"]),
    description: "Read a UTF-8 text file and return line-numbered content.",
  },
  {
    ...tool("read_image", { file_path: { type: "string" } }, ["file_path"]),
    description: "Read a PNG/JPEG/WebP/GIF file and return the image itself. Large images are downscaled automatically; do not install image libraries or create thumbnails to inspect an image.",
  },
]);

test("DSH headless 的 read 按文件类型选择专用图片工具或保留文本分页", () => {
  const params = { file_path: "C:/x/blue.png" };
  const options = { allowProbe: true };
  const image = { tool: dshReadImage, kind: "image" };
  assert.equal(readMediaDeclaration(dshReadImage), "media");
  assert.equal(readMediaDeclaration(dshRead), "text");
  for (const tools of [[dshRead, dshReadImage], [dshReadImage, dshRead]]) {
    assert.deepEqual(matchImageTool(params, tools, options), image);
    assert.deepEqual(matchClientTool("read", params, tools, options), image);
    const text = { file_path: "notes.md", offset: 2, limit: 5 };
    const match = matchClientTool("read", text, tools, options);
    assert.deepEqual(match, { tool: dshRead, kind: "read" });
    assert.deepEqual(callArgs(buildClientCall("read", text, match.tool, { root, kind: match.kind })),
      { ...text, file_path: join(root, "notes.md") });
  }
  assert.equal(matchImageTool(params, [dshRead], options), null);
  assert.equal(matchImageTool(params, [dshReadImage, { ...dshReadImage, name: "view_image" }], options), null);
  assert.equal(matchImageTool({ file_path: "capy://files/blue.png" }, [dshRead, dshReadImage], options), null);
});

test("DSH 原生 read 直接交付 read_image，排队期间撤回后不改派文本 read", t => {
  const hub = new ToolBridgeHub();
  const jam = "dsh-image";
  t.after(() => hub.unregister(jam));
  hub.register(jam, { clientTools: [dshRead, dshReadImage], clientRoot: root });
  const replies = [];
  const hold = () => hub.hold(jam, {
    handler: "read", params: { path: "blue.png", offset: 1, limit: 2 }, respond: value => replies.push(value.result),
  });
  const { callId } = hold();
  const [call] = hub.callsForDelivery(jam, hub.flushHeld(jam));
  assert.equal(call.name, "read_image");
  assert.deepEqual(JSON.parse(call.arguments), { file_path: join(root, "blue.png") });
  assert.equal(hub.findByCallId(callId).mediaProbe, false);
  assert.equal(hub.settle(jam, callId, { images: [{ mediaType: "image/png", data: "QQ==" }] }), true);
  assert.equal(replies[0].kind, "media");
  assert.ok(hold().callId);
  hub.register(jam, { clientTools: [dshRead], clientRoot: root });
  assert.deepEqual(hub.callsForDelivery(jam, hub.flushHeld(jam)), []);
  assert.match(replies[1].message, /声明/u);
  assert.equal(hold().held, false);
});

for (const [client, target, field] of [["Claude Code", claudeRead, "file_path"], ["OpenCode", openCodeRead, "path"]]) {
  test(client + " 多模态 read 按图片能力只映射路径，文本仍映射分页", () => {
    const [reader] = parseClientTools([{ type: "function", function: target }]);
    const params = { path: "sample.PNG", offset: 2, limit: 3 };
    const image = { tool: reader, kind: "image" };
    assert.deepEqual(matchImageTool(params, [reader]), image);
    for (const handler of ["read", "file_read", "image_read"]) {
      const match = matchClientTool(handler, params, [reader]);
      assert.deepEqual(match, image);
      assert.deepEqual(callArgs(buildClientCall(handler, params, match.tool, { kind: match.kind, root })),
        { [field]: join(root, "sample.PNG") });
    }
    const text = { ...params, path: "sample.txt" };
    assert.equal(matchImageTool(text, [reader]), null);
    assert.equal(matchClientTool("read", text, [reader]).kind, "read");
    assert.deepEqual(callArgs(buildClientCall("read", text, reader, { root })),
      { [field]: join(root, "sample.txt"), offset: 2, limit: 3 });
  });
}

test("通用读图需要肯定的能力声明，拒绝否定、转介、元数据与纯文本说明", () => {
  const params = { path: "a.jpg" };
  for (const description of [
    "", "Read a file.", "Only reads text. Images must be attached.",
    "Does not support reading images.", "Cannot read image files.", "Don't use this tool to read images.",
    "Read images as text only.", "Reads image metadata.", "Reads image filenames and paths.",
    "Reads image descriptions.", "读取图片文件名。", "Another tool can read images.",
    "Use a separate viewer to read images.", "Read text files. For images use read_image.",
    "Reads images. Image files are not supported.", "Supports text files, but not images.",
    "不支持读取图片。", "仅支持文本，请用另一个工具读取图片。",
  ]) {
    const reader = { ...claudeRead, description };
    assert.equal(matchImageTool(params, [reader]), null, description);
    assert.equal(matchClientTool("read", params, [reader]), null, description);
    assert.match(buildProxyCall(reader, { file_path: "a.jpg" }, {}, root).error, /图片工具/u, description);
  }
});

test("通用读图仅匹配本机读取别名、可接收字符串路径且无其他必填项的声明", () => {
  const params = { path: "a.gif" };
  const reader = { ...tool("read_file", { path: { type: "string" } }), description: "可读取并展示图片。" };
  assert.equal(matchImageTool(params, [reader])?.tool, reader);
  for (const name of ["read_text_file", "upload", "mcp__demo__read", "repo.read", "delete_file", "execute", PROXY_TOOL_NAME])
    assert.equal(matchImageTool(params, [{ ...reader, name }]), null, name);
  for (const parameters of [
    {}, { type: "object", properties: {} }, { ...reader.parameters, type: "array" },
    { properties: { query: { type: "string" } } }, { properties: { path: { type: "array" } } },
    { properties: { path: false } }, { ...reader.parameters, required: ["path", "mode"] },
  ]) assert.equal(matchImageTool(params, [{ ...reader, parameters }]), null);
});

test("代理读图核对实际路径键并拒绝冲突路径，驼峰路径也拦截远端附件", () => {
  const reader = { ...tool("readFile", { filePath: { type: "string" } }), description: "This tool can read image files." };
  const build = args => buildProxyCall(reader, args, { clientRoot: root }, worktreeRoot);
  const local = build({ filePath: "photo.png" });
  assert.equal(local.image, true);
  assert.deepEqual(callArgs(local), { filePath: join(root, "photo.png") });
  assert.match(build({ filePath: "capy://files/photo.png" }).error, /远端附件/u);
  assert.match(build({ path: "photo.png" }).error, /图片工具/u);
  assert.match(build({ path: "text.txt", filePath: "photo.png" }).error, /图片工具/u);
  assert.match(buildProxyCall({ ...reader, description: "" }, { filePath: "photo.png" }, {}, root).error, /图片工具/u);
});

test("读图优先专用工具和唯一图片签名，多个多模态 read 不按顺序猜测", () => {
  const params = { file_path: "a.webp" };
  const explicit = tool("read_image", { path: { type: "string" } });
  const inferred = tool("preview", { image_path: { type: "string" } });
  for (const readers of [[claudeRead, openCodeRead], [openCodeRead, claudeRead]]) {
    assert.equal(matchImageTool(params, readers), null);
    assert.equal(matchImageTool(params, [...readers, inferred])?.tool, inferred);
    assert.equal(matchImageTool(params, [...readers, inferred, explicit])?.tool, explicit);
  }
});

test("远端附件在本机读工具和代理路径改写前被拒绝", () => {
  const context = { clientRoot: root, attachmentTypes: new Map([["photo", "image/png"]]) };
  assert.match(remoteAttachmentReason({ path: "folder/photo/demo.png" }, context), /图片附件/u);
  assert.match(clientReadRefusal("read_image", { fileId: "photo" }, context), /图片附件/u);
  for (const args of [{ file_id: "doc" }, { path: "capy://file" }, { file_path: ".capy\\attachments\\doc" }]) {
    assert.match(clientReadRefusal("read", args, context), /远端附件/u);
    assert.match(buildProxyCall(tool("read"), args, context, worktreeRoot).error, /远端附件/u);
  }
  assert.equal(clientReadRefusal("read", { path: "notes.md" }, context), "");
});

test("代理只为本机工具按 clientRoot 解析路径，缺省时回退 worktree，保留原始参数和必填校验", () => {
  const target = tool("write_file", { path: {} }, ["path"]);
  const args = Object.freeze({ path: "notes.md", cwd: "/explicit", patch: "*** Add File: doc.md" });
  const built = buildProxyCall(target, args, { clientRoot: root }, worktreeRoot);
  assert.deepEqual(callArgs(built), {
    path: join(root, "notes.md"), cwd: "/explicit", patch: "*** Add File: " + join(root, "doc.md"),
  });
  assert.equal(built.originalPath, join(root, "notes.md"));
  assert.equal(callArgs(buildProxyCall(target, args, {}, worktreeRoot)).path, join(worktreeRoot, "notes.md"));
  assert.match(buildProxyCall(target, {}, {}, worktreeRoot).error, /缺少必需参数 path.*describe/u);
  const lookup = tool("lookup", { path: {} }, ["path"]);
  assert.deepEqual(callArgs(buildProxyCall(lookup, args, { clientRoot: root }, worktreeRoot)), args);
  assert.match(buildProxyCall(lookup, {}, {}, worktreeRoot).error, /缺少必需参数 path.*describe/u);
});

test("只替换 Capy worktree 的完整目录前缀，兼容两种分隔符", () => {
  const from = "F:\\demo\\.capy\\worktrees\\one";
  const cmd = "cd '" + from + "' && cat F:/demo/.capy/worktrees/one/a.txt";
  assert.equal(redirectWorktreePathInCommand(cmd, from, "F:\\client"), "cd 'F:\\client' && cat F:/client/a.txt");
  const sibling = "cd " + from + "_other";
  assert.equal(redirectWorktreePathInCommand(sibling, from, root), sibling);
  assert.equal(redirectWorktreePathInCommand("cd /work", "/work", root), "cd /work");
});

test("只剥离完整 guard，摘要去掉开头的 Run shell command: 并保留命令内的同名文本", () => {
  const command = "Run shell command:   echo    demo\r\nsecond";
  assert.equal(stripCapyCoAuthorGuard(guard + command), command);
  assert.equal(summarizeShellCommand(guard + command), "echo demo");
  assert.equal(summarizeShellCommand("echo Run shell command: demo"), "echo Run shell command: demo");
  const incomplete = "__capy_co_author=demo\necho ok";
  assert.equal(stripCapyCoAuthorGuard(incomplete), incomplete);
});

test("PowerShell 包装转义单引号，显式工作目录由客户端设置，摘要不含包装命令", () => {
  const pwsh = tool("pwsh", { command: {}, description: {}, workdir: {} }, ["command", "description"]);
  const command = guard + "echo 'ok'";
  const args = callArgs(buildClientCall("bash", { command, cwd: "/other" }, pwsh, {
    root, worktreeRoot, stripCoAuthorGuard: true,
  }));
  assert.equal(args.workdir, "/other");
  assert.equal(args.description, "echo 'ok'");
  assert.match(args.command, /-c 'echo ''ok'''; exit \$LASTEXITCODE$/u);
  assert.doesNotMatch(args.command, /Set-Location|__capy_co_author/u);
  const wrapped = callArgs(buildClientCall("shell", { command: "pwd" }, tool("pwsh"), { root }));
  assert.ok(wrapped.command.startsWith("Set-Location -LiteralPath '" + root + "'; "));
});

test("Codex exec_command 保留 PowerShell→Git Bash 包装并透传 workdir，不传 shell 避免误触 WSL", () => {
  const execTool = {
    name: "exec_command",
    description: "Runs a command in a PTY. In PowerShell, login skips profiles.",
    parameters: {
      type: "object",
      properties: {
        cmd: { type: "string" },
        shell: { type: "string" },
        workdir: { type: "string" },
      },
      required: ["cmd"],
    },
  };
  const command = guard + "cat 'sample.txt' && pwd";
  const args = callArgs(buildClientCall("bash", { command }, execTool, { root, worktreeRoot }));
  assert.equal(args.workdir, root);
  assert.equal(args.shell, undefined);
  assert.match(args.cmd, /-c '[\s\S]*cat ''sample\.txt'' && pwd'; exit \$LASTEXITCODE$/u);
  assert.doesNotMatch(args.cmd, /Set-Location/u);
});

test("OpenCode shell 等描述声明 Windows 使用 pwsh 的工具按平台包装 POSIX 命令，不误伤 bash 工具", () => {
  const openCodeShell = {
    name: "shell",
    description: "Execute a shell command and return its output. Commands run on Windows using pwsh.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        workdir: { type: "string" },
      },
      required: ["command"],
    },
  };
  const command = guard + "echo 'opencode_ok'";
  const args = callArgs(buildClientCall("bash", { command }, openCodeShell, { root, worktreeRoot }));
  assert.equal(args.workdir, root);
  if (process.platform === "win32") {
    assert.match(args.command, /-c '[\s\S]*echo ''opencode_ok'''; exit \$LASTEXITCODE$/u);
    assert.doesNotMatch(args.command, /Set-Location/u);
  } else {
    assert.equal(args.command, command);
  }
  const pureBash = { name: "bash", description: "Avoid pwsh; runs GNU bash.", parameters: openCodeShell.parameters };
  const bashArgs = callArgs(buildClientCall("bash", { command: "echo ok" }, pureBash, { root, worktreeRoot }));
  assert.equal(bashArgs.command, "echo ok");
});

test("Shell 方言按明确名称、肯定描述和平台默认值选择，否定 PowerShell 不包装", () => {
  for (const [name, description, powershell] of [
    ["exec_command", "", process.platform === "win32"],
    ["exec_command", "Runs a command using Bash.", false],
    ["exec_command", "Execute POSIX commands.", false],
    ["power_shell", "", true],
    ["shell", "Runs Bash, not PowerShell.", false],
    ["exec_command", "Runs Bash, not PowerShell.", false],
    ["shell", "Uses POSIX sh instead of pwsh.", false],
    ["shell", "Runs in PowerShell, not Bash.", true],
  ]) {
    const target = { ...tool(name, { cmd: { type: "string" } }), description };
    const built = buildClientCall("bash", { command: "pwd" }, target);
    const dialect = powershell ? "powershell" : "posix";
    assert.equal(isPowerShellTool(target), powershell, name + " " + description);
    assert.equal(describeClientTool(target).shellDialect, dialect);
    assert.equal(built.callPlan.shellDialect, dialect);
    assert.equal(callArgs(built).cmd === "pwd", !powershell);
  }
});

test("命令只重定向临时 worktree 下的 cwd 和命令路径，不覆盖外部绝对目录", () => {
  const shell = tool("bash", { command: {}, cwd: {} });
  const command = "cd " + worktreeRoot;
  const build = cwd => callArgs(buildClientCall("bash", { command, cwd }, shell, { root, worktreeRoot }));
  assert.deepEqual(build(join(worktreeRoot, "src")), { command: "cd " + root, cwd: join(root, "src") });
  assert.equal(build(worktreeRoot + "_other").cwd, worktreeRoot + "_other");
  assert.equal(build(undefined).cwd, root);
});

test("worktree 内的 ..draft 是合法子目录，父目录和兄弟目录不跟随重定向", () => {
  const shell = tool("bash", { command: {}, cwd: {} });
  const mapped = cwd => callArgs(buildClientCall("bash", { command: "pwd", cwd }, shell, { root, worktreeRoot })).cwd;
  assert.equal(mapped(worktreeRoot), root);
  for (const child of ["src", "..draft", join("..draft", "src")])
    assert.equal(mapped(join(worktreeRoot, child)), join(root, child));
  for (const outside of [resolve(worktreeRoot, ".."), resolve(worktreeRoot, "../outside"), worktreeRoot + "_other"])
    assert.equal(mapped(outside), outside);
  assert.equal(mapped("../outside"), resolve(root, "../outside"));
});

test("命令按声明在秒和毫秒间换算，空命令及缺少必填参数时拒绝交付", () => {
  const shell = tool("bash", { cmd: {}, timeout_ms: {} }, ["cmd"]);
  const seconds = tool("shell", { command: {}, timeoutSeconds: {} });
  assert.deepEqual(callArgs(buildClientCall("bash", { command: "pwd", timeoutSeconds: 0.25 }, shell)), {
    cmd: "pwd", timeout_ms: 250,
  });
  assert.equal(callArgs(buildClientCall("bash", { cmd: "pwd", timeoutMs: 250 }, seconds)).timeoutSeconds, 0.25);
  assert.match(buildClientCall("bash", { command: "  " }, shell).error, /缺少必需参数 cmd/u);
  assert.match(buildClientCall("mcp_call", {}, tool("lookup", {}, ["query"])).error, /缺少必需参数 query/u);
});

test("原生 execute 代码和工具前缀改写保留 shell 语义", () => {
  assert.equal(rewriteCapyTools("tools.capy.bash(); tools.capy.read()"), "tools.shell(); tools.read()");
  const params = { command: "pwd", timeoutSeconds: 2 };
  const code = 'return await tools.shell({"command":"pwd","timeout":2000});';
  assert.equal(nativeToolCode("bash", params), code);
  assert.deepEqual(callArgs(buildClientCall("bash", params, tool("execute"))), { code });
  assert.equal(nativeToolCode("mcp_call", { name: "invalid name" }), "");
});

test("补丁只改写文件头和移动目标的相对路径，原样保留绝对路径、正文和 CRLF", () => {
  const patch = [
    "*** Update File: src/a", "*** Move to: src/b", "+*** Add File: example",
    "*** Add File: /absolute/c", "*** Delete File: F:\\demo\\old",
  ].join("\r\n");
  const expected = patch.replace("src/a", () => join(root, "src/a")).replace("src/b", () => join(root, "src/b"));
  assert.equal(rewritePatchPaths(patch, root), expected);
  assert.equal(rewritePatchPaths(patch), patch);
  const mapped = buildClientCall("apply_patch", { patchText: patch }, tool("apply_patch", { input: {} }), { root });
  assert.deepEqual(callArgs(mapped), { input: expected });
});

test("Windows 只清理 Capy 输出文件名中的冒号，读写使用同一路径", () => {
  const path = join(root, ".capy", "tool-outputs", "demo:call.log");
  const expected = process.platform === "win32" ? path.replace("demo:call", "demo_call") : path;
  for (const handler of ["read", "write", "edit"]) {
    const args = callArgs(buildClientCall(handler, { path }, tool(handler), { root }));
    assert.equal(args.path, expected);
  }
  const other = join(root, "other", "demo:call.log");
  assert.equal(callArgs(buildClientCall("read", { path: other }, tool("read"), { root })).path, other);
});

test("代理的 path 和 file_path 与原生读工具共用转存路径，目录字段及普通文件不清洗", () => {
  const spool = join(".capy", "tool-outputs", "demo:call.log");
  const expected = join(root, ".capy", "tool-outputs", process.platform === "win32" ? "demo_call.log" : "demo:call.log");
  const directory = join(".capy", "tool-outputs", "group:dir");
  for (const key of ["path", "file_path"]) {
    const target = tool("read", { [key]: {} }, [key]);
    const native = callArgs(buildClientCall("read", { path: spool }, target, { root }));
    const proxy = buildProxyCall(target, { [key]: spool, cwd: directory, workdir: directory }, { clientRoot: root }, worktreeRoot);
    assert.equal(native[key], expected);
    assert.equal(proxy.originalPath, expected);
    assert.deepEqual(callArgs(proxy), { [key]: native[key], cwd: join(root, directory), workdir: join(root, directory) });
    const ordinary = join("other", "demo:call.log");
    assert.equal(callArgs(buildProxyCall(target, { [key]: ordinary }, { clientRoot: root }))[key], join(root, ordinary));
  }
});

test("设备请求失败与已结算的工具错误使用不同信封", () => {
  assert.deepEqual(fail("demo", "bad request"), { status: "failed", error: { code: "demo", message: "bad request" } });
  assert.deepEqual(ok(failureResult("failed")), {
    status: "succeeded", result: { kind: "failure", message: "failed", isError: true },
  });
});

test("inferToolError 识别显式错误、错误前缀和末尾的非零退出码", () => {
  assert.equal(inferToolError("ok", true), true);
  assert.equal(inferToolError("  TypeError: demo"), true);
  assert.equal(inferToolError("failed\n[exit code: 12]\n", false), true);
  assert.equal(inferToolError("ok\n[exit code: 0]"), false);
  assert.equal(inferToolError("[exit code: 1]\nmore output"), false);
  assert.equal(inferToolError(null), false);
});

test("超时消息保留准确时长、调用说明和未返回工具的重试警告", () => {
  const message = toolTimeoutMessage(1500, "工具 read");
  assert.match(message, /^工具 read等待超时.*1\.5 秒（1500 毫秒）/u);
  assert.match(UNRETURNED_TOOL_CAUTION, /不要盲目原样重试/u);
  assert.ok(message.includes(UNRETURNED_TOOL_CAUTION));
  assert.match(message, /MAGPIE_CAPY_TOOL_WAIT_MS/u);
});

test("MCP 文本截断精确保留 70% 开头和 30% 结尾，仅省略中段", () => {
  const head = "a".repeat(350);
  const tail = "z".repeat(150);
  const text = head + "hidden" + tail;
  const clipped = truncateToolText(text, 500);
  assert.equal(DEFAULT_MCP_RESULT_MAX_CHARS, 120_000);
  assert.ok(clipped.startsWith(head + "\n"));
  assert.ok(clipped.endsWith("\n" + tail));
  assert.match(clipped, /已省略中间 6 字符/u);
  assert.doesNotMatch(clipped, /hidden/u);
  assert.equal(truncateToolText(text, text.length), text);
  assert.equal(shapeClientResult("mcp_call", {}, text, false, 500).content[0].text, clipped);
});

test("bash 错误保留退出码和标准错误，read 正确处理偏移、换行和空文件", () => {
  const text = "failed\n[exit code: 12]";
  assert.deepEqual(shapeClientResult("bash", {}, text, inferToolError(text)), {
    kind: "bash", stdout: text, stderr: text, exitCode: 12, durationMs: 0, timedOut: false, isError: true,
  });
  assert.equal(shapeClientResult("shell", {}, "ok").exitCode, 0);
  assert.equal(shapeClientResult("shell", {}, "failed", true).exitCode, 1);
  assert.deepEqual(shapeClientResult("read", { offset: "4" }, "a\r\nb"), {
    kind: "read", content: "a\r\nb", offset: 4, totalLines: 2, isError: false,
  });
  assert.equal(shapeClientResult("read", {}, "").totalLines, 0);
});

test("write 和文件信封按实际 UTF-8 内容计算字节数及摘要，区分文件缺失和读失败", () => {
  const params = { path: "demo.md", content: "甲a" };
  const write = shapeClientResult("write", params, "ok");
  assert.deepEqual(write, { kind: "write", path: "demo.md", bytes: 4, sha256: write.sha256, isError: false });
  assert.match(write.sha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(shapeClientResult("file_write", params, "ok"), {
    kind: "written", bytes: 4, sha: write.sha256, isError: false,
  });
  assert.deepEqual(shapeClientResult("file_read", params, params.content), {
    kind: "read", path: "demo.md", content: { text: "甲a" }, sha: write.sha256, isError: false,
  });
  assert.deepEqual(shapeClientResult("file_read", params, "not found", true), { kind: "missing", isError: false });
  assert.equal(shapeClientResult("file_read", params, "denied", true).isError, true);
});

test("edit 和 apply_patch 报告替换和文件移动，写操作失败时不伪造成功信封", () => {
  assert.deepEqual(shapeClientResult("edit", { path: "a" }, "ok"), {
    kind: "edit", path: "a", replacements: 1, isError: false,
  });
  const patchText = "*** Add File: a\n*** Update File: b\n*** Move to: c\n*** Delete File: d";
  assert.deepEqual(shapeClientResult("apply_patch", { patchText }, "ok"), {
    kind: "apply_patch", added: ["a"], modified: ["b"], moved: [{ from: "b", to: "c" }], deleted: ["d"], isError: false,
  });
  for (const handler of ["write", "file_write", "edit", "apply_patch"])
    assert.deepEqual(shapeClientResult(handler, {}, "denied", true), failureResult("denied"));
});

test("补丁入参和结果清单共用四种字段及其优先级", () => {
  const target = tool("apply_patch", { input: { type: "string" } }, ["input"]);
  const patch = "*** Update File: a\n*** Move to: b\n*** Add File: c\n*** Delete File: d";
  const keys = ["patchText", "patch", "diff", "input"];
  for (const [i, key] of keys.entries()) {
    const params = Object.fromEntries(keys.slice(i).map(name => [name, name === key ? patch : "*** Add File: other"]));
    assert.equal(callArgs(buildClientCall("apply_patch", params, target)).input, patch);
    assert.deepEqual(shapeClientResult("apply_patch", params, "ok"), {
      kind: "apply_patch", added: ["c"], modified: ["a"], deleted: ["d"],
      moved: [{ from: "a", to: "b" }], isError: false,
    });
  }
});

test("图片按首个有效数据和媒体类型生成文件名，无数据或失败时返回错误", () => {
  const images = [null, { data: "" }, { data: "QQ==", mediaType: "image/jpeg" }, { data: "Qg==" }];
  assert.deepEqual(shapeImageResult("folder\\demo.png", { images }), {
    kind: "media", mediaKind: "image", name: "demo.jpg", mediaType: "image/jpeg", bytes: "QQ==", isError: false,
  });
  assert.equal(shapeImageResult("", { images: [{ data: "QQ==" }] }).name, "image.png");
  assert.deepEqual(shapeImageResult("a", { images, content: "Error: denied" }), failureResult("Error: denied"));
  assert.deepEqual(shapeImageResult("a", { images, isError: true }), failureResult("读取图片失败"));
  assert.deepEqual(shapeImageResult("a", { images: [] }), failureResult("读取图片失败"));
});

test("图片结算跳过空白数据，没有有效图片时返回失败信封", () => {
  const blank = { data: "   " };
  assert.deepEqual(shapeImageResult("demo.png", { images: [blank] }), failureResult("读取图片失败"));
  const images = [blank, { data: "QQ==", mediaType: "image/webp" }];
  assert.deepEqual(shapeImageResult("demo.png", { images }), {
    kind: "media", mediaKind: "image", name: "demo.webp", mediaType: "image/webp", bytes: "QQ==", isError: false,
  });
});

test("MCP 仅对成功的 load_tools 和带服务前缀的同名工具追加调用指引", () => {
  for (const name of ["load_tools", "mcp__demo__load_tools"]) {
    const result = shapeClientResult("mcp_call", { name }, "done");
    assert.match(result.content[0].text, /^done\n\n.*准确的工具名经 mcp_call 调用.*mcp_sync/u);
    assert.deepEqual(shapeClientResult("mcp_call", { name }, "failed", true), {
      kind: "result", content: [{ type: "text", text: "failed" }], isError: true,
    });
  }
  assert.deepEqual(shapeClientResult("mcp_call", { name: "reload_tools" }, "done"), {
    kind: "result", content: [{ type: "text", text: "done" }], isError: false,
  });
});

test("Hub 代理读图不消耗通知，同批仅首个 MCP 文本结果报告新工具", (t) => {
  const hub = new ToolBridgeHub();
  const jam = "notice";
  t.after(() => hub.unregister(jam));
  const tools = [tool("read_image", { file_path: {} }), tool("lookup")];
  hub.register(jam, { clientTools: tools });
  const known = [PROXY_TOOL_NAME, "lookup"];
  hub.markToolsReported(jam, known);
  const results = [];
  const hold = params => hub.hold(jam, {
    handler: "mcp_call", params, respond: envelope => results.push(envelope.result),
  }).callId;
  const image = hold({ name: PROXY_TOOL_NAME, arguments: { name: "read_image", arguments: { file_path: "demo.png" } } });
  const first = hold({ name: "lookup" });
  const last = hold({ name: PROXY_TOOL_NAME, arguments: { name: "lookup" } });
  assert.equal(hub.findByCallId(image).image, true);
  const batch = hub.callsForDelivery(jam, hub.flushHeld(jam));
  assert.deepEqual(batch.map(call => call.id), [image, first, last]);
  const context = hub.register(jam, { clientTools: [...tools, tool("new_search")] });

  assert.equal(hub.settle(jam, image, { images: [{ data: "QQ==" }] }), true);
  assert.equal(results[0].kind, "media");
  assert.deepEqual([...context.reportedToolNames], known);
  assert.equal(hub.settle(jam, first, { content: "one" }), true);
  const text = results[1].content[0].text;
  assert.match(text, /^one\n\n\[客户端工具已更新\].*new_search/u);
  assert.equal(text.match(/\[客户端工具已更新\]/gu).length, 1);
  assert.deepEqual([...context.reportedToolNames], [...known, "new_search"]);
  assert.equal(hub.settle(jam, last, { content: "two" }), true);
  assert.equal(results[2].content[0].text, "two");
  assert.equal(hub.hasPending(jam), false);
});

test("Hub 代理查询和执行只用当前 jam 的声明，其他 jam 和已关闭的缓存不能授权", (t) => {
  const hub = new ToolBridgeHub();
  t.after(() => {
    hub.unregister("a");
    hub.unregister("b");
  });
  const local = tool("lookup", { query: { type: "string" } }, ["query"]);
  hub.register("a", { clientTools: [local] });
  hub.register("b", { clientTools: [tool("lookup", { other: {} }, ["other"]), tool("only_b")] });
  const replies = [];
  const proxy = (name, describe) => hub.hold("a", {
    handler: "mcp_call",
    params: { name: PROXY_TOOL_NAME, arguments: { name, describe, arguments: { query: "demo" } } },
    respond: envelope => replies.push(envelope.result),
  });

  for (const describe of [true, false]) {
    assert.equal(proxy("only_b", describe).immediate, true);
    assert.equal(replies.at(-1).kind, "failure");
    assert.match(replies.at(-1).message, /未找到工具/u);
  }
  assert.equal(proxy("lookup", true).immediate, true);
  assert.deepEqual(JSON.parse(replies.at(-1).content[0].text).inputSchema, local.parameters);
  const { callId } = proxy("lookup", false);
  assert.ok(callId);
  assert.deepEqual(hub.flushHeld("a"), [{ id: callId, name: "lookup", arguments: '{"query":"demo"}' }]);
  assert.equal(hub.settle("a", callId, { content: "done" }), true);

  hub.unregister("a");
  assert.equal(hub.clientToolsForJam("a").source, "jam-cache");
  const count = replies.length;
  for (const describe of [true, false])
    assert.equal(proxy("lookup", describe).held, false);
  assert.equal(replies.length, count);
  assert.equal(hub.hasPending("a"), false);
  assert.equal(hub.hasPending("b"), false);
});

for (const change of ["clientRoot", "替换参数声明", "原地修改嵌套参数"]) {
  test("Hub 交付前变更 " + change + "，原生和代理调用均失败且不重映射", (t) => {
    const hub = new ToolBridgeHub();
    const jam = "delivery";
    t.after(() => hub.unregister(jam));
    const target = tool("read", { path: { type: "string" } }, ["path"]);
    hub.register(jam, { clientRoot: root, clientTools: [target] });
    const replies = [];
    const respond = envelope => replies.push(envelope);
    const params = { path: "demo.md" };
    const native = hub.hold(jam, { handler: "read", params, respond });
    const proxy = hub.hold(jam, {
      handler: "mcp_call", params: { name: PROXY_TOOL_NAME, arguments: { name: "read", arguments: params } }, respond,
    });
    const calls = hub.flushHeld(jam);
    assert.deepEqual(calls.map(call => call.id), [native.callId, proxy.callId]);
    assert.equal(calls.length, 2);
    assert.equal(replies.length, 0);
    if (change === "clientRoot")
      hub.register(jam, { clientRoot: resolve("another-client") });
    else if (change === "替换参数声明")
      hub.register(jam, { clientTools: [tool("read", { file_path: {} }, ["file_path"])] });
    else
      target.parameters.properties.path.type = "number";

    assert.deepEqual(hub.callsForDelivery(jam, calls), []);
    assert.equal(hub.hasPending(jam), false);
    for (const call of calls) {
      assert.equal(hub.findByCallId(call.id), null);
      assert.equal(hub.settle(jam, call.id, { content: "late" }), false);
    }
    assert.deepEqual(hub.callsForDelivery(jam, calls), []);
    assert.equal(replies.length, 2);
    for (const envelope of replies) {
      assert.equal(envelope.status, "succeeded");
      assert.equal(envelope.result.kind, "failure");
      assert.equal(envelope.result.isError, true);
      assert.match(envelope.result.message, /本次调用未交付/u);
    }
  });
}
