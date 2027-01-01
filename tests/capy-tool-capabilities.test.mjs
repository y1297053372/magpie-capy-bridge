import test from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import {
  PROXY_TOOL_DEFINITION, PROXY_TOOL_NAME, buildClientCall, buildProxyCall, isExtraClientTool,
  matchClientTool, matchImageTool, parseClientTools,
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
