import test from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import {
  PROXY_TOOL_DEFINITION, PROXY_TOOL_NAME, buildArguments, buildClientCall, buildProxyCall, coAuthorGuardPolicy,
  describeClientTool, isExtraClientTool, matchClientTool, matchImageTool, parseClientTools, readMediaDeclaration,
} from "../src/capy/application/tool-mapping.mjs";

const root = resolve("client");
const worktreeRoot = resolve(".capy", "worktrees", "test");
const str = { type: "string" };
const int = { type: "integer" };

function tool(name, properties, required = Object.keys(properties)) {
  return { name, parameters: { type: "object", properties, required, additionalProperties: false } };
}

function argsOf(result) {
  assert.ok(result.call, result.error);
  return JSON.parse(result.call.arguments);
}

const opaque = parseClientTools([
  tool("alpha", { script: str, workingDirectory: str, timeout_seconds: { type: "number" } }),
  tool("beta", { filePath: { type: ["string", "null"] }, startLine: int, numLines: int }),
  tool("gamma", { filename: str, file_text: str }),
  tool("delta", { target_file: str, find: str, replacement: str, replaceAll: { type: "boolean" } }),
  tool("epsilon", { glob_pattern: str, base_dir: str }),
  tool("zeta", { regex: str, directory: str, include: str }),
  tool("eta", { image_path: str }),
]);

for (const [handler, params, name, kind, expected] of [
  ["shell", { command: "pwd", timeoutMs: 2500 }, "alpha", "run",
    { script: "pwd", workingDirectory: root, timeout_seconds: 2.5 }],
  ["file_read", { path: "notes", offset: 3, limit: 20000 }, "beta", "read",
    { filePath: join(root, "notes"), startLine: 3, numLines: 10000 }],
  ["file_write", { path: "notes", content: "text" }, "gamma", "write",
    { filename: join(root, "notes"), file_text: "text" }],
  ["edit", { file_path: "notes", oldString: "one", newString: "two", replace_all: true }, "delta", "edit",
    { target_file: join(root, "notes"), find: "one", replacement: "two", replaceAll: true }],
  ["glob", { pattern: "**/*.ts", path: "src" }, "epsilon", "glob",
    { glob_pattern: "**/*.ts", base_dir: join(root, "src") }],
  ["grep", { pattern: "foo.*", include: "*.md" }, "zeta", "grep",
    { regex: "foo.*", directory: root, include: "*.md" }],
  ["image_read", { path: "pic.png" }, "eta", "image", { image_path: join(root, "pic.png") }],
]) {
  test("未知客户端仅凭 Schema 识别并转换 " + handler, () => {
    const target = opaque.find(item => item.name === name);
    for (const list of [opaque, [...opaque].reverse()]) {
      const match = matchClientTool(handler, params, list);
      assert.deepEqual(match, { tool: target, kind });
      if (kind === "image") assert.deepEqual(matchImageTool(params, list), match);
      const built = buildClientCall(handler, Object.freeze(params), match.tool, { kind, root, worktreeRoot });
      assert.equal(built.call?.name, name);
      assert.deepEqual(argsOf(built), expected);
    }
  });
}

test("路径签名不能混用读写、图片、删除、未知必填参数和远端 MCP 声明", () => {
  const candidates = [
    ...opaque.filter(item => item.name !== "beta"),
    tool("delete_item", { path: str }), tool("mcp__demo__beta", { path: str }),
    tool(PROXY_TOOL_NAME, { path: str }), tool("view_image", { path: str }),
    tool("iota", { path: { type: "array" } }), tool("kappa", { path: str, scope: str }),
    tool("lambda", { path: str }, ["path", "account"]),
  ];
  assert.equal(matchClientTool("read", {}, candidates), null);
  assert.equal(matchImageTool({ path: "a.png" }, [opaque[1]]), null);
  assert.equal(matchImageTool({ path: "a.md" }, opaque), null);
  assert.equal(matchClientTool("bash", {}, [tool("theta", { code: str })]), null);
  assert.equal(matchClientTool("glob", {}, [tool("theta", { pattern: str })]), null);
  assert.equal(matchClientTool("grep", {}, [tool("theta", { pattern: str })]), null);
});

test("覆盖写不能借名称、描述或纯签名选中追加工具，仍允许显式 MCP 追加", () => {
  const args = { path: "notes", content: "line" };
  const write = tool("write_file", { path: str, content: str });
  for (const candidate of [
    tool("append_file", { path: str, content: str }),
    tool("appendFile", { filePath: str, text: str }),
    { ...tool("alpha", { path: str, content: str }), description: "Append content to file" },
  ]) {
    for (const handler of ["write", "file_write"]) {
      assert.equal(matchClientTool(handler, args, [candidate]), null);
      assert.equal(matchClientTool(handler, args, [candidate, write]).tool, write);
    }
    assert.equal(matchClientTool("mcp_call", { name: candidate.name }, [candidate]).tool, candidate);
  }
});

test("起止行采用一基闭区间，数量字段仍传原分页大小", () => {
  const range = tool("read_file", { path: str, from: int, to: int });
  const args = { path: "notes", offset: 20, limit: 5 };
  for (const handler of ["read", "file_read"]) {
    assert.deepEqual(argsOf(buildClientCall(handler, args, range)), { path: "notes", from: 20, to: 24 });
    assert.deepEqual(argsOf(buildClientCall(handler, { path: "notes", limit: 1 }, range)),
      { path: "notes", from: 1, to: 1 });
    assert.equal(argsOf(buildClientCall(handler, { ...args, limit: 20000 }, range)).to, 10019);
    assert.ok(buildClientCall(handler, { ...args, offset: Number.MAX_SAFE_INTEGER }, range).error);
    for (const key of ["limit", "count", "numLines"]) {
      const page = tool("read", { path: str, offset: int, [key]: int });
      assert.deepEqual(argsOf(buildClientCall(handler, args, page)), { path: "notes", offset: 20, [key]: 5 });
    }
  }
});

test("纯签名推断核对可选字段类型，不能给不兼容的工具发送错误参数", () => {
  const mismatches = [
    ["shell", { command: str, description: int }],
    ["read", { path: str, startLine: { type: "array" } }],
    ["write", { file: str, content: { type: ["null", "object"] } }],
    ["edit", { path: str, oldText: str, newText: str, replaceAll: str }],
  ];
  for (const [handler, fields] of mismatches)
    assert.equal(matchClientTool(handler, {}, [tool("theta", fields, [])]), null);
});

test("多个等价签名不能按顺序猜测，精确名称和历史别名仍优先", () => {
  const other = tool("theta", { path: str });
  const alias = tool("read_file", { file_path: str });
  const exact = tool("read", { path: str });
  for (const list of [[opaque[1], other], [other, opaque[1]]]) {
    assert.equal(matchClientTool("read", {}, list), null);
    assert.equal(matchClientTool("read", {}, [...list, alias]).tool, alias);
    assert.equal(matchClientTool("read", {}, [alias, ...list, exact]).tool, exact);
  }
});

test("无法推断的工具由常驻代理按声明透传，保留嵌套值且只结算一次", t => {
  assert.doesNotMatch(JSON.stringify(PROXY_TOOL_DEFINITION), /dsh|bcdp_/iu);
  const target = tool("omega", { query: str, settings: { type: "object" } });
  const input = Object.freeze({ query: "a:b", settings: { values: [0, false, null, ""] } });
  assert.equal(isExtraClientTool(target), true);
  for (const handler of ["bash", "read", "write", "edit", "glob", "grep"])
    assert.equal(matchClientTool(handler, {}, [target]), null);
  const hub = new ToolBridgeHub();
  const jam = "proxy";
  t.after(() => hub.unregister(jam));
  hub.register(jam, { clientTools: [target], clientRoot: root });
  const replies = [];
  const held = hub.hold(jam, {
    handler: "mcp_call", params: { name: PROXY_TOOL_NAME, arguments: { name: target.name, arguments: input } },
    respond: response => replies.push(response),
  });
  const calls = hub.callsForDelivery(jam, hub.flushHeld(jam));
  assert.deepEqual(calls, [{ id: held.callId, name: target.name, arguments: JSON.stringify(input) }]);
  assert.equal(hub.settle(jam, held.callId, { content: "ok" }), true);
  assert.equal(hub.settle(jam, held.callId, { content: "duplicate" }), false);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].result.content[0].text, "ok");
});

test("exec_command 经 PowerShell 显式调用 Git Bash，绝不传 shell", () => {
  const target = tool("exec_command", { cmd: str, workdir: str, shell: str }, ["cmd"]);
  if (process.platform !== "win32") target.description = "PowerShell";
  const params = { command: "echo 'ok'", cwd: "/explicit" };
  const match = matchClientTool("bash", params, [target]);
  assert.equal(match.kind, "run");
  const args = argsOf(buildClientCall("bash", params, match.tool, { root, worktreeRoot, kind: match.kind }));
  assert.equal(args.shell, undefined);
  assert.equal(Object.hasOwn(args, "shell"), false);
  assert.equal(args.workdir, params.cwd);
  assert.match(args.cmd, /-c 'echo ''ok'''; exit \$LASTEXITCODE$/u);
  assert.doesNotMatch(args.cmd, /Set-Location/u);
});

test("pwsh 的必填 description 使用重定向、去 guard 后的命令，保留外部 cwd", () => {
  const target = tool("pwsh", { description: str, command: str, cwd: str });
  const command = "__capy_co_author=x\nunset __capy_co_author\ncd " + worktreeRoot + "\npwd";
  const build = extra => argsOf(buildClientCall("bash", { command, ...extra }, target,
    { root, worktreeRoot, stripCoAuthorGuard: true }));
  const mapped = build({ cwd: join(worktreeRoot, "src") });
  assert.equal(mapped.description, "cd " + root);
  assert.equal(mapped.cwd, join(root, "src"));
  assert.ok(mapped.command.includes(root));
  assert.ok(!mapped.command.includes(worktreeRoot));
  assert.doesNotMatch(mapped.command, /__capy_co_author/u);
  const external = resolve("external");
  assert.equal(build({ cwd: external }).cwd, external);
  assert.equal(build({ description: "Custom" }).description, "Custom");
});

test("原生读取按客户端目录或工作树解析路径，代理不凭纯签名改写路径", t => {
  const hub = new ToolBridgeHub();
  const target = tool("theta", { path: str });
  for (const [jam, clientRoot] of [["local", root], ["remote", ""]]) {
    hub.register(jam, { clientTools: [target], clientRoot });
    t.after(() => hub.unregister(jam));
    for (const path of ["doc.md", resolve("elsewhere", "doc.md")]) {
      const params = Object.freeze({ path });
      const expected = { path: resolve(clientRoot || worktreeRoot, path) };
      const { callId } = hub.hold(jam, { handler: "read", root: worktreeRoot, params, respond() {} });
      const [call] = hub.callsForDelivery(jam, hub.flushHeld(jam));
      assert.deepEqual(JSON.parse(call.arguments), expected);
      assert.equal(hub.settle(jam, callId, { content: "ok" }), true);
      assert.deepEqual(argsOf(buildProxyCall(target, params, { clientRoot }, worktreeRoot)), params);
      assert.deepEqual(argsOf(buildProxyCall(tool("read_file", { path: str }), params, { clientRoot }, worktreeRoot)), expected);
    }
  }
});

test("Read 能力优先使用显式输出声明，纯文本声明直接拒绝", () => {
  const media = tool("generic_reader", { path: str }, ["path"]);
  media.outputSchema = { type: "object", properties: { content: { type: "image" } } };
  assert.equal(readMediaDeclaration(media), "media");
  assert.equal(matchClientTool("read", { path: "photo.png" }, [media], { allowProbe: true }).kind, "image");
  const text = { ...media, outputSchema: { type: "string" } };
  assert.equal(readMediaDeclaration(text), "text");
  assert.equal(matchClientTool("read", { path: "photo.png" }, [text], { allowProbe: true }), null);
});

test("图片工具别名和严格图片签名不因安装、缩略图或查看建议失去图片能力", () => {
  const params = { path: "photo.png" };
  for (const reader of [
    ...["read_image", "readimage", "view_image", "image_read"].map(name => tool(name, { path: str })),
    tool("preview", { image_path: str }),
  ]) {
    for (const description of [
      "", "Do not install image libraries.", "No thumbnails are needed to inspect an image.",
      "Read images without installing image libraries.", "Images are not downscaled.",
      "No image libraries are required.", "Do not pass relative image paths.",
      "Do not use a separate tool to inspect an image.", "查看图片时请勿安装图片库或生成缩略图。",
    ]) {
      const target = { ...reader, description };
      assert.equal(readMediaDeclaration(target), "media", reader.name + " " + description);
      assert.deepEqual(matchImageTool(params, [target]), { tool: target, kind: "image" });
    }
  }
});

test("专用和通用读取均拒绝明确否定、转介、文本化和图片元数据，不能改为探测", () => {
  for (const name of ["read_image", "Read"]) {
    for (const description of [
      "Only reads text.", "Reads plain text only.", "Returns only text.", "Does not support images.",
      "Cannot read images.", "Cannot read or display images.", "Does not support viewing images.",
      "Cannot return images.", "Doesn't process image files.", "Never display images.",
      "Reads images. Image files are not supported.", "Supports text files, but not images.",
      "Reads images as text.", "Returns image metadata.", "Returns image paths.", "Returns image filenames.",
      "Returns only metadata for images.", "Displays image descriptions.", "Supports reading image paths.",
      "Reads text files and image metadata.", "Supports text files, image paths, and PDFs.",
      "Reads images and returns only file names.", "Reads images. Returns metadata only.", "No images supported.",
      "For images use read_image.", "Use a separate viewer to read images.", "不支持读取图片。", "读取图片文件名。",
    ]) {
      const reader = { ...tool(name, { path: str }), description };
      assert.equal(readMediaDeclaration(reader), "text", name + " " + description);
      assert.equal(matchImageTool({ path: "photo.png" }, [reader], { allowProbe: true }), null, description);
    }
  }
});

test("专用工具不能覆盖结构化输出和本次请求的否定，通用 Read 不凭操作建议授权", () => {
  const image = tool("read_image", { path: str });
  const params = { path: "photo.png" };
  const denied = { tools: { read_image: { supportsImages: false } } };
  assert.equal(readMediaDeclaration(image, denied), "text");
  assert.equal(matchImageTool(params, [image], { clientCapabilities: denied, allowProbe: true }), null);
  assert.equal(matchImageTool(params, [{ ...image, outputSchema: { type: "string" } }]), null);

  const advice = "Do not install image libraries to inspect an image.";
  const reader = { ...tool("Read", { path: str }), description: advice };
  assert.equal(readMediaDeclaration(reader), "");
  assert.equal(matchImageTool(params, [reader]), null);
  assert.equal(matchImageTool(params, [reader], { allowProbe: true })?.mediaMode, "probe");
  for (const claim of ["Reads images.", "Reads text files and images."]) {
    const declared = { ...reader, description: claim + " " + advice };
    assert.equal(matchImageTool(params, [declared])?.kind, "image");
  }
});

test("图片文本化描述否决专用名称、严格签名和通用 Read 探测", () => {
  for (const description of [
    "Reads images as UTF-8 text.", "Reads images as Base64 text.", "Reads images as ASCII.",
    "Reads images. Returns Base64 text.", "Reads images and returns them as ASCII text.",
    "Returns image files as a base64-encoded string.", "Images are returned as UTF8.",
    "Reads images and returns a Unicode string.", "Converts pictures into plain text.",
    "读取图片，以 Base64 文本形式返回图片。", "图像转换为 ASCII 字符串。",
  ]) {
    for (const target of [tool("Read", { path: str }), tool("read_image", { path: str }), tool("preview", { image_path: str })]) {
      const reader = { ...target, description };
      assert.equal(readMediaDeclaration(reader), "text", description);
      assert.equal(describeClientTool(reader).mediaDeclaration, "text");
      assert.equal(matchImageTool({ path: "photo.png" }, [reader], { allowProbe: true }), null);
      const args = target.name === "preview" ? { image_path: "photo.png" } : { path: "photo.png" };
      assert.match(buildProxyCall(reader, args, { allowReadMediaProbe: true }).error, /图片输出能力/u);
    }
  }
});

test("严格图片签名在指名 MCP 和代理中共用输出约束，交付前撤回时不改派", t => {
  const target = tool("preview", { image_path: str });
  const args = { image_path: "photo.png" };
  for (const name of ["mcp__demo__preview", "repo.preview", "demo__preview"]) {
    const remote = { ...target, name };
    assert.equal(matchImageTool({ path: "photo.png" }, [remote]), null);
    assert.equal(buildProxyCall(remote, args, {}).callPlan.mediaMode, "text");
  }
  for (const proxy of [false, true]) {
    const hub = new ToolBridgeHub();
    const jam = "strict-image";
    t.after(() => hub.cancel(jam));
    const named = { name: target.name, arguments: args };
    const params = proxy ? { name: PROXY_TOOL_NAME, arguments: named } : named;
    const hold = () => hub.hold(jam, { handler: "mcp_call", params });
    hub.register(jam, { clientTools: [target] });
    const pending = hub.findByCallId(hold().callId);
    assert.equal(pending.plan.mediaMode, "image");
    assert.equal(pending.plan.originalPath, args.image_path);
    hub.register(jam, { clientTools: [{ ...target, description: "Reads images as Base64 text." }] });
    assert.deepEqual(hub.callsForDelivery(jam, hub.flushHeld(jam)), []);
    assert.equal(pending.completion.settlementReason, "declaration_changed");
    assert.equal(hold().callId, undefined);
    assert.equal(hub.hasPending(jam), false);
  }
});

test("请求、工具输出和读图名称共享声明优先级，任何结构化否定均不降级探测", () => {
  const target = { ...tool("Read", { path: str }), description: "Reads images." };
  const request = supportsImages => ({ tools: { Read: { supportsImages } } });
  for (const [fields, capabilities, expected] of [
    [{ supportsImages: true }, request(false), "text"],
    [{ outputTypes: ["text"] }, request(true), "text"],
    [{ description: "Read text files." }, request(true), "media"],
    [{ outputTypes: ["image"] }, undefined, "media"],
    [{ outputTypes: ["text"] }, undefined, "text"],
  ]) {
    const reader = { ...target, ...fields };
    const descriptor = describeClientTool(reader, capabilities);
    assert.equal(descriptor.mediaSource, "explicit");
    assert.equal(descriptor.mediaDeclaration, expected);
    const match = matchClientTool("read", { path: "file.png" }, [reader],
      { clientCapabilities: capabilities, allowProbe: true });
    assert.equal(match?.kind, expected === "media" ? "image" : undefined);
  }
});

test("没有声明时只允许结构唯一的 Read 探测，不能按顺序猜测或复用任意工具", () => {
  const reader = tool("read", { path: str, offset: int }, ["path"]);
  const match = matchClientTool("read", { path: "photo.png" }, [reader], { allowProbe: true });
  assert.deepEqual(match, { tool: reader, kind: "read", mediaMode: "probe" });
  assert.equal(matchClientTool("read", { path: "photo.png" }, [reader, tool("read_file", { path: str })], { allowProbe: true }), null);
  assert.equal(matchClientTool("read", { path: "photo.png" }, [tool("upload", { path: str })], { allowProbe: true }), null);
  assert.equal(matchClientTool("read", { path: "photo.png" }, [reader]), null, "探测必须由当前 jam 显式开启");
});

test("edit 仅在客户端工具声明了 replace_all 时补全默认 false，未声明时不注入多余字段", () => {
  const withReplaceAll = tool("Edit", {
    file_path: str, old_string: str, new_string: str, replace_all: { type: "boolean", default: false },
  }, ["file_path", "old_string", "new_string"]);
  const minimalEdit = tool("Edit", {
    file_path: str, old_string: str, new_string: str,
  }, ["file_path", "old_string", "new_string"]);
  const params = { path: "a.txt", oldString: "old", newString: "new" };
  assert.deepEqual(buildArguments("edit", params, withReplaceAll), {
    file_path: "a.txt", old_string: "old", new_string: "new", replace_all: false,
  });
  assert.deepEqual(buildArguments("edit", params, minimalEdit), {
    file_path: "a.txt", old_string: "old", new_string: "new",
  });
});

test("co-author guard 请求能力优先于全局兜底，缺少声明时保留宿主默认", () => {
  assert.equal(coAuthorGuardPolicy({ coAuthorGuard: { supported: false } }, false), true);
  assert.equal(coAuthorGuardPolicy({ co_author_guard: { parseable: true } }, true), false);
  assert.equal(coAuthorGuardPolicy({}, true), true);
  assert.equal(coAuthorGuardPolicy({}, false), false);
});

test("通用 Read 输出字段优先于旧文案，显式否定不能绕回描述或结构探测", () => {
  const params = { path: "photo.png" };
  const read = tool("Read", { file_path: str, pages: str }, ["file_path"]);
  const choose = (entry, clientCapabilities) => matchClientTool("file_read", params,
    parseClientTools([{ type: "function", function: { ...read, ...entry } }]), { allowProbe: true, clientCapabilities });
  for (const declaration of [
    { supports_images: false }, { output: ["text/plain"] }, { capabilities: { imageOutput: false } },
    { supportsImages: "false" }, { outputSchema: { type: "object", properties: { text: { type: "string" } } } },
    { outputSchema: { type: "object", properties: { content: { type: "string" } } } },
    { outputTypes: ["text", "image"], supportsImages: false },
  ]) assert.equal(choose({ description: "Reads images.", ...declaration }), null);
  for (const declaration of [
    { output: ["text", "image/png"] }, { supportsImages: true }, { capabilities: { outputMedia: true } },
    { outputSchema: { type: "string", contentMediaType: "image/jpeg" } },
    { result_schema: { anyOf: [{ type: "string" }, { properties: { type: { const: "image" } } }] } },
  ]) assert.equal(choose({ description: "Read a file.", ...declaration })?.kind, "image");
  assert.equal(choose({ description: "Reads images." }, { tools: { Read: { output: "text" } } }), null);
  assert.equal(choose({}, { tools: { Read: { output: ["text", "image"] } } })?.kind, "image");
  assert.equal(choose({}, { tools: { Read: { outputSchema: { type: "string" } } } }), null);
  assert.equal(choose({ outputSchema: true, capabilities: { acceptsImages: true } })?.mediaMode, "probe");
  assert.equal(choose({}, { tools: { Other: { output: "image" } } })?.mediaMode, "probe");
});

test("结构探测拒绝路径歧义、必填分页、非读取工具、远端引用与明确文本能力", () => {
  const options = { allowProbe: true, attachmentTypes: new Map([["remote", "image/png"]]) };
  const read = tool("fileReader", { filePath: str, offset: int, pages: str }, ["filePath"]);
  const match = (reader, params = { path: "local.jpg", offset: 3 }) => matchClientTool("read", params, [reader], options);
  assert.equal(match(read)?.mediaMode, "probe");
  for (const reader of [
    tool("read", { path: str, offset: int }), tool("read", { path: str, mode: str }),
    tool("read", { path: str, filename: str }, ["path"]), tool("read", { path: str, filePath: str }, ["path"]),
    tool("read", { path: int }), tool("read", { path: false }), tool("read", { path: {} }),
    ...["upload", "removeFile", "mcp__other__read", "repo.read", "read_text_file", "execute", "mkdir"]
      .map(name => tool(name, { path: str })),
    ...["Only reads text.", "Reads plain text only.", "Does not support images.", "Reads image metadata.",
      "For images use read_image.", "不支持读取图片。"].map(description => ({ ...read, description })),
  ]) assert.equal(match(reader), null, reader.name + " " + reader.description);
  for (const params of [
    { filePath: "capy://files/photo.png" }, { path: "remote/photo.png" }, { path: "photo.png", file_id: "unknown" },
    { path: "photo.png", filePath: "danger.png" }, { path: "photo.png", file_path: "capy://files/demo" },
    { filename: "image.png" }, { filePath: "photo.png", image_path: "capy://files/demo" },
  ]) assert.equal(match(read, params), null);
});
