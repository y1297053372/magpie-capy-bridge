import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { routeInvocation } from "../src/capy/adapters/capy/invocation-router.mjs";
import { createGatewayFetch } from "../src/capy/adapters/host/http-gateway.mjs";
import { parseResponseOptions } from "../src/capy/application/request-options.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import {
  PROXY_TOOL_NAME, buildClientCall, buildProxyCall, matchClientTool, namedClientTool,
  nativeToolCode, parseClientTools,
} from "../src/capy/application/tool-mapping.mjs";

const clientRoot = resolve("demo-client");
const worktree = resolve(".capy", "worktrees", "demo");
const str = { type: "string" };
const schema = properties => ({ type: "object", properties });
const tool = (name, properties = {}) => ({ name, parameters: schema(properties) });

test("F10 代理保留远端业务路径、目录、补丁和嵌套参数，不凭签名或服务名推断本地能力", () => {
  const input = Object.freeze({
    path: "README.md", file_path: "src/main.js", cwd: "repo", workdir: "branch",
    patch: "*** Update File: src/main.js", settings: { path: "tree" },
  });
  for (const name of ["mcp__github__get_file", "remote_repo_read", "repo.read_file", "git__apply_patch",
    "file.read", "file__write", "read:file", "lookup"]) {
    const target = tool(name, { path: str });
    for (const context of [{ clientRoot }, {}]) {
      const built = buildProxyCall(target, input, context, worktree);
      assert.deepEqual(JSON.parse(built.call.arguments), input, name);
      assert.equal(built.originalPath, input.path);
    }
  }
});

test("F10 本机别名仍解析路径、工作目录和补丁，并在解析前拒绝附件及文本读图", () => {
  const context = { clientRoot, attachmentTypes: new Map([["photo", "image/png"]]) };
  const build = (name, input) => buildProxyCall(tool(name), input, context, worktree);
  for (const name of ["read", "readFile", "file_write", "edit_file", "read_image"])
    assert.equal(JSON.parse(build(name, { file_path: "demo" }).call.arguments).file_path, join(clientRoot, "demo"));
  for (const name of ["exec_command", "bash", "PowerShell"])
    assert.deepEqual(JSON.parse(build(name, { cwd: "src", workdir: "/other" }).call.arguments),
      { cwd: join(clientRoot, "src"), workdir: "/other" });
  const patch = JSON.parse(build("applyPatch", { patch: "*** Add File: demo" }).call.arguments).patch;
  assert.equal(patch, "*** Add File: " + join(clientRoot, "demo"));
  assert.match(build("readFile", { path: "screen.png" }).error, /图片工具/u);
  assert.match(build("read_image", { file_id: "photo" }).error, /图片附件/u);
  assert.match(build("read", '{"path":"capy://file"}').error, /远端附件/u);
});

test("名称先拆驼峰再匹配完整词元，保留纯签名的未绑定可选字段限制", () => {
  const properties = { path: str, encoding: str };
  const camel = tool("readTextWithOptions", properties);
  assert.equal(namedClientTool([camel], "read_text_with_options"), camel);
  for (const name of ["readTextWithOptions", "read_text_with_options", "read_editorial"]) {
    const target = tool(name, properties);
    assert.deepEqual(matchClientTool("read", {}, [target]), { kind: "read", tool: target });
  }
  assert.equal(matchClientTool("read", {}, [tool("alpha", properties)]), null);
  assert.equal(matchClientTool("read", {}, [tool("upload", { path: str })]), null);
  for (const [handler, name] of [["read", "thread"], ["shell", "shellfish"], ["write", "output"],
    ["edit", "credit"], ["apply_patch", "dispatch"], ["glob", "global"], ["grep", "xgrepx"]])
    assert.equal(matchClientTool(handler, {}, [tool(name)]), null, name);
  assert.equal(matchClientTool("glob", {}, [tool("localFindFiles")]).kind, "glob");
  assert.equal(matchClientTool("grep", {}, [tool("localSearchContent")]).kind, "grep");
});

test("传输、重载和工单工具不承接本机读写，仍可通过 MCP 按名调用", () => {
  for (const name of ["download", "downloadFile", "upload", "reload_config", "reloadConfig", "create_issue", "githubCreateIssue"]) {
    for (const properties of [{ path: str }, { path: str, content: str }]) {
      const target = tool(name, properties);
      for (const handler of ["read", "file_read", "write", "file_write"]) {
        assert.equal(matchClientTool(handler, {}, [target]), null, name + " → " + handler);
        const described = { ...target, description: handler + " a file" };
        assert.equal(matchClientTool(handler, {}, [described]), null, name + " → " + handler);
      }
      assert.deepEqual(matchClientTool("mcp_call", { name }, [target]), { tool: target, kind: "mcp" });
    }
  }
  for (const [name, handler] of [["load_text", "read"], ["create_file", "write"]])
    assert.equal(matchClientTool(handler, {}, [tool(name)]).kind, handler);
});

test("解析扁平和嵌套 inputSchema，parameters 优先，powershell 仅选择可转换的命令工具", () => {
  const inputSchema = schema({ command: str });
  const parameters = schema({ code: str });
  const [pwsh, nested, execute] = parseClientTools([
    { name: "pwsh", inputSchema },
    { type: "function", function: { name: "nested", inputSchema } },
    { name: "execute", inputSchema, parameters },
  ]);
  assert.deepEqual([pwsh.parameters, nested.parameters, execute.parameters], [inputSchema, inputSchema, parameters]);
  const params = { command: "Get-Location" };
  assert.equal(nativeToolCode("powershell", params), "");
  assert.equal(matchClientTool("powershell", params, [execute]), null);
  const match = matchClientTool("powershell", params, [execute, pwsh]);
  assert.equal(match.tool, pwsh);
  assert.deepEqual(JSON.parse(buildClientCall("powershell", params, match.tool).call.arguments), params);
  assert.equal(matchClientTool("bash", params, [execute]).kind, "execute");
});

test("常驻代理分别解码两层字符串 arguments，错误和超限都只结算一次且不入队", t => {
  const hub = new ToolBridgeHub();
  const jam = "jam_proxy";
  const replies = [];
  hub.register(jam, { clientRoot, clientTools: [tool("remote_repo_read")] });
  t.after(() => hub.unregister(jam));
  const proxy = args => hub.hold(jam, {
    handler: "mcp_call", params: { name: PROXY_TOOL_NAME, arguments: args },
    respond: envelope => replies.push(envelope.result),
  });
  const name = "remote_repo_read";
  const input = { path: "src/main.js", nested: { items: [1, false] } };
  for (const args of [JSON.stringify({ name, arguments: input }), { name, arguments: JSON.stringify(input) },
    JSON.stringify({ name, arguments: JSON.stringify(input) })]) {
    const { callId } = proxy(args);
    assert.ok(callId);
    assert.deepEqual(hub.flushHeld(jam), [{ id: callId, name, arguments: JSON.stringify(input) }]);
    assert.equal(hub.settle(jam, callId, { content: "ok" }), true);
    assert.equal(replies.pop().isError, false);
  }
  const oversized = JSON.stringify({ name, padding: "字".repeat(350_000) });
  for (const value of ["{", "", "[]", "null", "1", '"string"', [], false, null, oversized]) {
    for (const args of [value, { name, arguments: value }]) {
      assert.equal(proxy(args).immediate, true);
      assert.equal(replies.length, 1);
      const failure = replies.pop();
      assert.equal(failure.kind, "failure");
      assert.equal(failure.isError, true);
      assert.match(failure.message, value === oversized ? /arguments.*上限/u : /arguments.*JSON/u);
      assert.equal(hub.hasPending(jam), false);
      assert.deepEqual(hub.flushHeld(jam), []);
    }
  }
});

for (const bridged of [true, false]) {
  for (const reverse of [false, true]) {
    const route = bridged ? "桥接" : "设备直执行";
    test(route + (reverse ? "逆序" : "正序") + "结算，单个 ULID 可认领，多个同内容来源阻断写入", async t => {
      const root = mkdtempSync(join(tmpdir(), "capy-m1-outputs-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const hub = new ToolBridgeHub();
      const jamId = "jam_outputs";
      const scope = "offline-device";
      hub.register(jamId, { clientRoot: root, clientTools: [tool("bash"), tool("write"), tool("read")] });
      t.after(() => hub.unregister(jamId));
      const deps = {
        invocations: hub.invocations, invocationScope: scope, outputOwnerKnown: true,
        toolBridge: bridged ? hub : undefined, defaultRoot: root, worktreeBase: root, capability: "files",
      };
      const content = "字".repeat(1365) + "\n"; // 恰好 4096 字节
      const ids = ["01" + "A".repeat(24), "01" + "B".repeat(24)];
      if (reverse) ids.reverse();
      function source(invocationId) {
        const held = hub.hold(jamId, { scope, invocationId, handler: "bash", params: { command: "echo synthetic" } });
        assert.equal(hub.flushHeld(jamId)[0].id, held.callId);
        assert.equal(hub.settle(jamId, held.callId, { content }), true);
      }
      async function write(label, extra = {}) {
        const path = "~/.capy/tool-outputs/jam_outputs_call_" + label + ".log";
        const pending = hub.invocations.pending.size;
        const result = await routeInvocation(deps, {
          jamId, invocationId: "save-" + label, handler: bridged ? "write" : "file_write", params: { path, content, ...extra },
        });
        assert.equal(result.deferred, false);
        assert.deepEqual(hub.flushHeld(jamId), []);
        assert.equal(hub.invocations.pending.size, pending);
        assert.deepEqual(readdirSync(root), []);
        return result.response.payload;
      }
      source(ids[0]);
      const first = await write("first");
      assert.equal(first.status, "succeeded");
      assert.equal(first.result.bytes, 4096);
      assert.equal(hub.invocations.outputs.files.size, 1);
      source(ids[1]);
      const refused = await write("ambiguous");
      assert.equal(refused.status, "failed");
      assert.equal(refused.error.code, "MachineServer.FileError");
      assert.equal(refused.error.isError, true);
      assert.match(refused.error.message, /未写入.*多个.*来源/u);
      assert.deepEqual(await write("ambiguous"), refused);
      const conflict = await write("conflict", { file_path: "other.log" });
      assert.equal(conflict.error.isError, true);
      assert.match(conflict.error.message, /path 与 file_path 不一致/u);
      const { entry } = hub.invocations.begin(jamId, { scope, invocationId: "call_pending", handler: "read", params: {} });
      assert.deepEqual(await write("pending"), refused);
      hub.invocations.release(entry);
      assert.equal(hub.invocations.pending.size, 0);
      assert.equal(hub.invocations.outputs.files.size, 1);
      const [file] = hub.invocations.outputs.files.values();
      assert.equal(file.origin.key, JSON.stringify([scope, jamId, ids[0]]));
      assert.equal(file.text, content);
      // 有唯一、正文一致的精确编号时，无需借助 ULID 猜测。
      source("call_exact");
      assert.equal((await write("exact")).status, "succeeded");
      assert.equal(hub.invocations.outputs.files.size, 2);
    });
  }
}

const invalid400 = { kind: "invalid_request", status: 400 };

function samplingGateway(events) {
  const offline = () => assert.fail("离线网关不应发起网络请求");
  return createGatewayFetch({
    getAuth: async () => ({ access: "fixture", refresh: { clientJwt: "fixture", sessionId: "session", orgId: "org" } }),
    loadCatalogFor: async () => ({ models: [{ id: "demo", name: "Demo" }] }),
    chat: {
      async *stream() {
        yield { type: "delta", text: "sample" };
        yield { type: "done", finishReason: "stop" };
      },
    },
    ids: { ulid: () => "fixture" },
    clock: { now: () => 5000 },
    logger: {
      event(name, fields) {
        if (name === "unsupported_parameter_ignored") events.push(fields);
      },
    },
    fetchImpl: offline, attachmentFetch: offline,
  });
}

function assertCleanOutput(raw, responses, stream) {
  assert.doesNotMatch(raw, /unsupported_parameter_ignored|ignoredParameters|temperature|top_p|"compat"/u);
  if (!stream) {
    const body = JSON.parse(raw);
    const text = responses
      ? body.output.flatMap(item => item.content ?? []).map(part => part.text).join("")
      : body.choices[0].message.content;
    assert.equal(text, "sample");
    return;
  }
  const frames = raw.split(/\r?\n/u)
    .filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
    .map(line => JSON.parse(line.slice(6)));
  if (responses) {
    assert.equal(frames.at(-1).type, "response.completed");
    assert.equal(frames.filter(frame => frame.type === "response.output_text.delta").map(frame => frame.delta).join(""), "sample");
  } else {
    assert.match(raw, /data: \[DONE\]\s*$/u);
    assert.equal(frames.map(frame => frame.choices?.[0]?.delta?.content ?? "").join(""), "sample");
  }
}

for (const [route, endpoint] of [["chat", "chat/completions"], ["responses", "responses"]]) {
  test(route + " 网关采样兼容只记日志，JSON 与 SSE 正文保持干净，严格模式和非法值流前返回 400", async () => {
    const responses = route === "responses";
    const input = responses ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] };
    const previous = process.env.MAGPIE_CAPY_STRICT_PARAMS;
    try {
      for (const stream of [false, true]) {
        const events = [];
        const gateway = samplingGateway(events);
        const send = sampling => gateway("https://example.test/v1/" + endpoint, {
          method: "POST", body: JSON.stringify({ model: "demo", ...input, stream, ...sampling }),
        });
        delete process.env.MAGPIE_CAPY_STRICT_PARAMS;
        const valid = { temperature: 0.2, top_p: 0.9 };
        const response = await send(valid);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type"), stream ? /text\/event-stream/u : /application\/json/u);
        assertCleanOutput(await response.text(), responses, stream);
        assert.deepEqual(events, Object.keys(valid).map(parameter => ({ route, parameter, policy: "compat" })));

        for (const strict of [false, true]) {
          if (strict) process.env.MAGPIE_CAPY_STRICT_PARAMS = "1";
          const invalid = [{ temperature: 2.5 }, { temperature: true }];
          if (strict) invalid.push({ temperature: 0.2 }, { top_p: 0.9 });
          for (const sampling of invalid) {
            const rejected = await send(sampling);
            assert.equal(rejected.status, 400);
            assert.match(rejected.headers.get("content-type"), /application\/json/u);
            const { error } = await rejected.json();
            assert.equal(error.code, "invalid_request");
            assert.ok(error.message.includes(Object.keys(sampling)[0]));
          }
        }
        assert.equal(events.length, 2);
      }
    } finally {
      if (previous === undefined) delete process.env.MAGPIE_CAPY_STRICT_PARAMS;
      else process.env.MAGPIE_CAPY_STRICT_PARAMS = previous;
    }
  });
}

test("兼容模式列出全部忽略项，按路由和参数限频，校验失败及默认值不发事件", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const events = [];
  const logger = { event: (name, fields) => events.push([name, fields]) };
  const body = { temperature: 0, top_p: 0.5, presence_penalty: -2, frequency_penalty: 2 };
  const parse = (input, responses = false) => parseResponseOptions(input, { responses, logger });
  assert.deepEqual(parse({ temperature: 1, top_p: 1, presence_penalty: 0, frequency_penalty: 0 }).ignoredParameters, []);
  assert.throws(() => parse({ ...body, stop: [1] }), invalid400);
  assert.equal(events.length, 0);
  for (let i = 0; i < 2; ++i) assert.deepEqual(parse(body).ignoredParameters, Object.keys(body));
  const event = (route, parameter) => ["unsupported_parameter_ignored", { route, parameter, policy: "compat" }];
  assert.deepEqual(events, Object.keys(body).map(name => event("chat", name)));
  assert.deepEqual(parse({ temperature: 0.1 }, true).ignoredParameters, ["temperature"]);
  assert.deepEqual(events[4], event("responses", "temperature"));
  t.mock.timers.tick(60_000);
  parse({ temperature: 0.2 });
  assert.deepEqual(events[5], event("chat", "temperature"));
  const broken = { event() { throw new Error("offline"); } };
  assert.deepEqual(parseResponseOptions(body, { logger: broken }).ignoredParameters, Object.keys(body));
});

test("采样参数非法值与非采样限制在两种策略下都返回 400，环境开关恢复严格模式", () => {
  const previous = process.env.MAGPIE_CAPY_STRICT_PARAMS;
  try {
    for (const strict of ["0", "1"]) {
      process.env.MAGPIE_CAPY_STRICT_PARAMS = strict;
      for (const responses of [false, true]) {
        const parse = body => parseResponseOptions(body, { responses, strictParams: false });
        for (const body of [{ temperature: true }, { top_p: {} }, { temperature: 2.01 }, { top_p: -0.01 },
          { n: 2 }, { seed: 0 }, { logprobs: true }, { top_logprobs: 0 }, { logit_bias: { 1: 0 } }])
          assert.throws(() => parse(body), invalid400);
        const body = { temperature: 0.2, top_p: 0 };
        if (strict === "1") assert.throws(() => parse(body), invalid400);
        else assert.deepEqual(parse(body).ignoredParameters, ["temperature", "top_p"]);
        assert.throws(() => parseResponseOptions(body, { responses, strictParams: true }), invalid400);
        assert.deepEqual(parse({ temperature: 1, top_p: 1 }).ignoredParameters, []);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_CAPY_STRICT_PARAMS;
    else process.env.MAGPIE_CAPY_STRICT_PARAMS = previous;
  }
});
