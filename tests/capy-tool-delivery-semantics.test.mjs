import assert from "node:assert/strict";
import test from "node:test";
import { PROXY_TOOL_NAME, ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { createToolBridgeLifecycle } from "../src/capy/application/tool-session.mjs";
import { learnToolLimits } from "../src/capy/application/tool-limits.mjs";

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
    hub, pending, replies, register, calls,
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
  test(route + " 交付时按本轮上限封存，语义键、交付参数和提交参数一致", t => {
    const tool = reader();
    tool.parameters.properties.limit.maximum = 30;
    const f = queue(t, tool, route, { path: "demo.txt", limit: 60 });
    const queued = f.pending.plan;
    assert.ok(Object.isFrozen(queued));
    assert.equal(queued.kind, route);
    assert.equal(queued.channel, route === "read" ? "native" : "mcp");
    assert.equal(queued.targetName, "read");
    assert.equal(queued.mediaMode, "text");
    assert.equal(queued.encodedArgs, f.calls[0].arguments);
    const run = { toolLimits: learnToolLimits([
      { role: "tool", name: "read", content: "Error: limit must be at most 20" },
      { role: "tool", name: "read", isError: false, content: "Error: limit must be at most 10" },
    ]) };
    let committed;
    const bridge = createToolBridgeLifecycle({
      hub: f.hub, jamId: jam, run, turn: {},
      finalizeThread(held, failed, calls) { committed = structuredClone(calls); },
    });
    bridge.openSession({ realtime: { async *stream() {} } });
    const ready = f.hub.callsForDelivery(jam, f.calls);
    assert.equal(ready.length, 1);
    const sealed = f.pending.plan;
    assert.ok(Object.isFrozen(sealed));
    assert.notEqual(sealed, queued);
    assert.deepEqual(sealed, { ...queued, encodedArgs: ready[0].arguments });
    assert.equal(JSON.parse(queued.encodedArgs).limit, 60);
    const { value } = bridge.emitHeldCalls(ready, { clearFallbackTimers() {} }).next();
    assert.equal(JSON.parse(value.calls[0].arguments).limit, 20);
    assert.deepEqual(committed, value.calls);
    assert.deepEqual(f.pending.call, value.calls[0]);
    assert.equal(f.pending.deliveryKey.arguments, value.calls[0].arguments);
    assert.equal(f.pending.plan, sealed);
    assert.equal(sealed.encodedArgs, value.calls[0].arguments);
    assert.deepEqual(Object.keys(value.calls[0]).sort(), ["arguments", "id", "name"]);
    assert.equal(f.pending.offered, true);
    assert.deepEqual(f.replies, []);
  });

  test(route + " 声明最大值与封存后的最小值、枚举限制均须满足", t => {
    const high = reader();
    high.parameters.properties.limit.maximum = 30;
    queue(t, high, route, { path: "demo.txt", limit: 60 }).reject();
    for (const bounds of [{ minimum: 25 }, { exclusiveMinimum: 20 }, { enum: [60] }]) {
      const tool = reader();
      Object.assign(tool.parameters.properties.limit, bounds);
      const f = queue(t, tool, route, { path: "demo.txt", limit: 60 });
      const original = f.pending.plan;
      const bridge = createToolBridgeLifecycle({
        hub: f.hub, jamId: jam, run: { toolLimits: new Map([["read.limit", 20]]) }, turn: {},
        finalizeThread: assert.fail,
      });
      bridge.openSession({ realtime: { async *stream() {} } });
      f.reject();
      assert.equal(f.pending.plan, original);
      assert.equal(JSON.parse(original.encodedArgs).limit, 60);
      assert.equal(bridge.heldToolEmitted, false);
    }
  });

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

test("交付复核只接受原计划的目标及调用编号，事件参数不能替换封存输入", t => {
  const f = queue(t, reader());
  const { plan, callId } = f.pending;
  const fake = { id: callId, name: "other", arguments: '{"path":"other.txt","limit":2}' };
  const [call] = f.hub.callsForDelivery(jam, [fake], calls => {
    assert.equal(calls[0].arguments, plan.encodedArgs);
    return calls;
  });
  assert.equal(call.name, plan.targetName);
  assert.equal(call.arguments, plan.encodedArgs);
  for (const change of [{ name: "other" }, { id: "unrelated" }]) {
    const g = queue(t, reader());
    const queued = g.pending.plan;
    assert.deepEqual(g.hub.callsForDelivery(jam, g.calls, ([item]) => [{ ...item, ...change }]), []);
    assert.equal(g.pending.completion.settlementReason, "declaration_changed");
    assert.equal(g.pending.plan, queued);
  }
});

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

test("框架路径封存后不再满足 const 时只拒绝受影响的调用", t => {
  const tool = reader();
  const path = "F:/demo/.capy/worktrees/jam/AGENTS.md";
  tool.parameters.properties.path.const = path;
  const f = queue(t, tool, "read", { path, limit: 5 });
  // 另一项通过明确指名的工具交付，约束独立。
  const lookup = { name: "lookup", parameters: { type: "object", properties: {} } };
  f.register([tool, lookup]);
  const valid = f.hub.hold(jam, { handler: "mcp_call", params: { name: "lookup", arguments: {} } });
  const bridge = createToolBridgeLifecycle({
    hub: f.hub, jamId: jam, run: { emptyFrameworkFile: "F:/empty.md" }, turn: {},
    finalizeThread(held, failed, calls) { assert.deepEqual(calls.map(call => call.id), [valid.callId]); },
  });
  bridge.openSession({ realtime: { async *stream() {} } });
  const ready = f.hub.callsForDelivery(jam, [...f.calls, ...f.hub.flushHeld(jam)]);
  assert.equal(f.pending.completion.settlementReason, "declaration_changed");
  assert.equal(f.pending.completion.offered, false);
  assert.equal(f.replies.length, 1);
  const { value } = bridge.emitHeldCalls(ready, { clearFallbackTimers() {} }).next();
  assert.deepEqual(value.calls.map(call => call.id), [valid.callId]);
  assert.deepEqual(f.hub.contextOf(jam).offeredCallIds, new Set([valid.callId]));
});

test("独立交付封存时再次复核，禁止用限幅后的非法枚举值登记交付", t => {
  const tool = reader();
  tool.parameters.properties.limit.enum = [60];
  const f = queue(t, tool, "read", { path: "demo.txt", limit: 60 });
  const ready = f.hub.callsForDelivery(jam, f.calls);
  assert.equal(ready.length, 1);
  const bridge = createToolBridgeLifecycle({
    hub: f.hub, jamId: jam, run: { toolLimits: new Map([["read.limit", 20]]) }, turn: {},
    finalizeThread: assert.fail,
  });
  assert.throws(() => bridge.emitHeldCalls(ready, { clearFallbackTimers() {} }).next(), { kind: "invalid_request" });
  assert.equal(f.pending.completion.settlementReason, "declaration_changed");
  assert.equal(f.pending.completion.offered, false);
  assert.equal(f.hub.hasPending(jam), false);
  assert.equal(f.replies.length, 1);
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
