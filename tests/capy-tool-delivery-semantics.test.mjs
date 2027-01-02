import assert from "node:assert/strict";
import test from "node:test";
import { PROXY_TOOL_NAME, ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";

const jam = "delivery";
const string = () => ({ type: "string" });
const reader = (name = "read") => ({
  name, description: "Reads text", parameters: {
    type: "object", required: ["path", "limit"], additionalProperties: false,
    properties: { path: string(), limit: { type: ["integer", "null"] }, unused: string() },
  },
});

function queue(t, tool, route = "read", args = { path: "demo.txt", limit: 5 }, target = tool.name) {
  const hub = new ToolBridgeHub();
  t.after(() => hub.cancel(jam));
  const replies = [];
  const register = (clientTools, options) => hub.register(jam, { clientTools, ...options });
  register([tool], { clientRoot: "root", toolChoice: "auto" });
  const named = { name: target, arguments: args };
  const params = route === "proxy" ? { name: PROXY_TOOL_NAME, arguments: named } : route === "mcp" ? named : args;
  const { callId } = hub.hold(jam, {
    handler: ["mcp", "proxy"].includes(route) ? "mcp_call" : route, params,
    respond: ({ result }) => replies.push(result),
  });
  assert.ok(callId);
  const pending = hub.findByCallId(callId);
  const calls = hub.flushHeld(jam);
  const original = structuredClone(calls);
  const deliver = () => hub.callsForDelivery(jam, calls);
  return {
    register, calls,
    accept() {
      const ready = deliver();
      assert.deepEqual(ready, original);
      assert.equal(ready[0], pending.call);
      assert.deepEqual(replies, []);
    },
    reject() {
      assert.deepEqual(deliver(), []);
      assert.equal(pending.completion.settlementReason, "declaration_changed");
      assert.equal(pending.completion.offered, false);
      assert.equal(hub.hasPending(jam), false);
      assert.deepEqual(deliver(), []);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].kind, "failure");
    },
  };
}

for (const route of ["read", "mcp", "proxy"]) {
  test(route + " 排队后说明、示例、未用可选项和顺序变化仍交付原调用", t => {
    const f = queue(t, reader(), route);
    const tool = reader();
    tool.description = "Updated help";
    Object.assign(tool.parameters, {
      title: "Reader", description: "more details", examples: [{ path: "other" }],
      required: ["limit", "path"],
      properties: {
        page: { type: "number" }, limit: { type: ["null", "integer"], title: "Count" },
        path: { ...string(), description: "new docs", examples: ["other"] },
      },
    });
    f.register([tool]);
    f.accept();
  });

  for (const [label, mutate] of [
    ["实参类型", tool => { tool.parameters.properties.limit.type = "string"; }],
    ["仍能容纳实参的类型变化", tool => { tool.parameters.properties.limit.type = "number"; }],
    ["已用字段变为可选", tool => { tool.parameters.required.pop(); }],
    ["新增必填字段", tool => { tool.parameters.required.push("extra"); }],
    ["枚举不再接受实参", tool => { tool.parameters.properties.limit.enum = [1, 2]; }],
    ["同名重复", (tool, f) => f.register([tool, structuredClone(tool)])],
    ["改名", (tool, f) => f.register([reader("read_file")])],
    ["目录变化", (tool, f) => f.register([tool], { clientRoot: "other" })],
    ["明确清空目录", (tool, f) => f.register([tool], { clientRoot: "" })],
    ["auto 改为 required", (tool, f) => f.register([tool], { toolChoice: "required" })],
    ["改为强制同名工具", (tool, f) => f.register([tool], { toolChoice: { function: { name: tool.name } } })],
  ]) {
    test(route + " 排队后拒绝" + label + "，只结算一次", t => {
      const tool = reader();
      const f = queue(t, tool, route);
      mutate(tool, f);
      f.reject();
    });
  }
}

test("原生同级候选冲突、优先级更高的工具和 Shell 方言变化不接管旧调用", t => {
  for (const next of [reader("ReadFile"), reader("read")]) {
    const original = reader("read_file");
    const f = queue(t, original);
    f.register([original, next]);
    f.reject();
  }
  const tool = { name: "run_command", parameters: { properties: { command: string() } } };
  const f = queue(t, tool, "bash", { command: "echo ok" });
  tool.description = "PowerShell";
  f.reject();
});

test("纯签名工具允许新增未使用的可选键，不能借投影绕过其他同级候选", t => {
  const target = name => ({ name, parameters: {
    type: "object", properties: { path: string() }, required: ["path"],
  } });
  const tool = target("alpha");
  const f = queue(t, tool, "read", { path: "demo.txt" });
  tool.parameters.properties.locale = string();
  f.accept();
  f.register([tool, target("beta")]);
  f.reject();
  const original = target("alpha");
  const second = queue(t, original, "read", { path: "demo.txt" });
  second.register([original, target("beta")]);
  second.reject();
});

test("重核对目录中新增的远端附件标识，排队路径不能转为本机读取", t => {
  const tool = reader();
  const f = queue(t, tool);
  f.register([tool], { attachmentTypes: new Map([["demo.txt", "text/plain"]]) });
  f.reject();
});

test("原生图片同级候选不按声明顺序任选，指名代理只核对原目标", t => {
  const image = name => ({ name, parameters: { properties: { path: string() }, required: ["path"] } });
  const tool = image("read_image");
  for (const route of ["read", "proxy"]) {
    const f = queue(t, tool, route, { path: "demo.png" });
    f.register([tool, image("view_image")]);
    if (route === "read") f.reject();
    else f.accept();
  }
});

for (const route of ["proxy", "mcp"]) {
  test(route + " 原请求名规范化匹配出现歧义或新的精确目标时拒绝重派", t => {
    for (const name of ["ReadFile", "read-file"]) {
      const tool = reader("read_file");
      const f = queue(t, tool, route, undefined, "read-file");
      f.register([tool, reader(name)]);
      f.reject();
    }
  });

  test(route + " 嵌套列表中的 description 实参仍受类型、required 和额外属性约束", t => {
    const row = { type: "object", properties: { description: string() }, required: ["description"] };
    const tool = { name: "lookup", parameters: { properties: { rows: { type: "array", items: row } } } };
    const input = { rows: [{ description: "sample" }] };
    const f = queue(t, tool, route, input);
    row.properties.description.title = "help";
    row.properties.other = string();
    f.accept();
    row.properties.description.type = "integer";
    f.reject();
    row.properties.description = string();
    queue(t, tool, route, { rows: [{}] }).reject();
    row.additionalProperties = false;
    queue(t, tool, route, { rows: [{ description: "ok", extra: true }] }).reject();
  });
}
