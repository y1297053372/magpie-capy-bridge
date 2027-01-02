import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { InvocationRegistry } from "../src/capy/application/invocations.mjs";
import { NativeToolGuard } from "../src/capy/application/native-tool-guard.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { parseClientTools, selectFileDeliveryTool } from "../src/capy/application/tool-mapping.mjs";
import { JamRootRegistry } from "../src/capy/adapters/capy/machine-path.mjs";
import {
  RECOVERY_ALLOWED_HANDLERS,
  recoveryDecision,
  routeInvocation,
  routeMcpSync
} from "../src/capy/adapters/capy/invocation-router.mjs";

function makeDeps(root, contexts = new Map()) {
  const marks = [];
  const bridge = {
    contextOf: (jamId) => contexts.get(jamId),
    clientToolsForJam: (jamId) => contexts.get(jamId)?.toolsInfo ?? { tools: [], source: "none", ageMs: -1 },
    latestClientToolsInfo: () => ({ tools: [{ name: "global_tool" }], source: "recent", ageMs: 4 }),
    markToolsReported: (jamId, names, serverKey) => marks.push({ jamId, names, serverKey }),
    hold: () => ({ held: false })
  };
  return {
    invocations: new InvocationRegistry(),
    invocationScope: "scope-r2",
    outputOwnerKnown: true,
    toolBridge: bridge,
    worktreeBase: root,
    defaultRoot: root,
    roots: new JamRootRegistry(),
    linkedRoots: [],
    capability: "files",
    marks,
    responseIsOpen: () => true
  };
}

async function invoke(deps, id, jamId, handler, params = {}) {
  const replies = [];
  const target = { streamId: id };
  const result = await routeInvocation(deps, {
    path: "/v1/invocations",
    method: "POST",
    headers: jamId ? { "x-capy-thread": jamId } : {},
    record: { invocationId: `inv_${id}`, handler, params },
    streamId: id,
    target,
    respond: (status, payload) => replies.push({ status, payload })
  });
  return { result, replies, target };
}

function fileRouter(t) {
  const hub = new ToolBridgeHub();
  const jam = "private-jam";
  const logs = [];
  const deps = {
    ...makeDeps(os.tmpdir()), toolBridge: hub, invocations: hub.invocations,
    nativeToolGuard: new NativeToolGuard(id => id === "recovery"),
    logger: { event(name, fields) { logs.push({ name, fields }); } },
  };
  deps.nativeToolGuard.block(jam, "private-guard");
  t.after(() => hub.unregister(jam));
  return { deps, hub, jam, logs };
}

test("selectFileDeliveryTool 优先精确能力，强制选择、撤回、重名和同级歧义均受当前请求限制", () => {
  const present = { name: "present" };
  const ship = { name: "send_report", capabilities: { file_delivery: true } };
  const other = { name: "share", capabilities: ["deliver_file"] };
  const tools = [present, ship, other];
  assert.equal(selectFileDeliveryTool([present]), present);
  assert.equal(selectFileDeliveryTool([present, ship]), ship);
  assert.equal(selectFileDeliveryTool([other, present]), other);
  assert.equal(selectFileDeliveryTool(tools, "auto"), null);
  assert.equal(selectFileDeliveryTool(tools, "none"), null);
  assert.equal(selectFileDeliveryTool(tools, { name: "absent" }), null);
  for (const tool of tools)
    assert.equal(selectFileDeliveryTool(tools, { function: { name: tool.name } }), tool);
  assert.equal(selectFileDeliveryTool([ship, { name: ship.name }, present]), null);
  assert.equal(selectFileDeliveryTool([present], "auto", { tools: { present: { file_delivery: false } } }), null);
  assert.equal(selectFileDeliveryTool([ship], "auto", { tools: { send_report: { deliver_file: false } } }), null);
  assert.equal(selectFileDeliveryTool([{ name: "deliver_file" }, { name: "represent" }]), null);
  assert.equal(selectFileDeliveryTool([{ name: "bad\nname", capabilities: ["present"] }]), null);
  assert.equal(selectFileDeliveryTool([{ name: "capy_bridge_call", capabilities: ["file_delivery"] }]), null);
});

for (const handler of ["files_stage", "files_upload"]) {
  test(handler + " 仅提示当前工具或请求显式声明的交付工具，仍不执行或泄露参数", async t => {
    const { deps, hub, jam, logs } = fileRouter(t);
    let id = 400;
    const request = async () => {
      const { replies } = await invoke(deps, ++id, jam, handler, { files: [{ path: "private-path" }] });
      assert.equal(replies[0].payload.error.code, "MachineServer.Unavailable");
      return replies[0].payload.error.message;
    };
    for (const flag of ["file_delivery", "deliver_file", "present"]) {
      const tools = parseClientTools([{ name: "send_report", capabilities: { [flag]: true } }, { name: "present" }]);
      hub.register(jam, { clientTools: tools, toolChoice: "auto" });
      const direct = await request();
      assert.match(direct, /不要重复.*send_report.*成功后.*不带 files 的 message_user/u);
      assert.doesNotMatch(direct, /present|private-/u);
      const clientTools = [{ name: "send_report" }];
      const clientCapabilities = { tools: { send_report: { [flag]: true } } };
      hub.register(jam, { clientTools, clientCapabilities });
      assert.match(await request(), /send_report/u);
      hub.register(jam, { clientTools, clientCapabilities, toolChoice: "none" });
      assert.doesNotMatch(await request(), /send_report|message_user/u);
      hub.register(jam, { toolChoice: "auto" });
      assert.doesNotMatch(await request(), /send_report|message_user/u);
    }
    assert.equal(hub.hasPending(jam), false);
    assert.doesNotMatch(JSON.stringify(logs), /send_report|private-/u);
  });

  test(handler + " 始终拒绝，不读文件、不上传、不转工具，重复 POST 和 GET 只取原拒绝", async t => {
    const { deps, hub, jam, logs } = fileRouter(t);
    const params = { files: [{ path: "private-path", url: "private-url", headers: { demo: "private-header" } }] };
    hub.register(jam, { clientTools: [{ name: "present" }] });
    deps.capability = "full";
    const forbidden = () => assert.fail("native file delivery must not execute");
    const spies = [
      t.mock.method(fs, "openSync", forbidden), t.mock.method(fs, "readFileSync", forbidden),
      t.mock.method(fs.promises, "readFile", forbidden), t.mock.method(globalThis, "fetch", forbidden),
      t.mock.method(hub, "hold", forbidden), t.mock.method(deps.invocations, "toolOutput", forbidden),
    ];
    const post = async id => (await invoke(deps, id, jam, handler, params)).replies[0].payload;
    const first = await post(101);
    assert.equal(first.status, "failed");
    assert.equal(first.result, undefined);
    assert.equal(first.error.code, "MachineServer.Unavailable");
    assert.match(first.error.message, /不支持原生附件上传.*不要重复.*present.*成功后.*不带 files 的 message_user/u);
    hub.register(jam, { clientTools: [] });
    assert.deepEqual(await post(101), first);
    const get = headers => routeInvocation(deps, { path: "/v1/invocations/inv_101", method: "GET", headers });
    assert.deepEqual((await get({ "x-capy-thread": jam })).response, { status: 200, payload: first });
    assert.equal((await get({ "x-capy-thread": "other" })).response.status, 404);
    const conflict = await invoke(deps, 101, jam, handler, { files: [] });
    assert.equal(conflict.replies[0].status, 409);
    assert.match(hub.host, /^[a-f0-9]{8}$/u);
    assert.deepEqual(logs, [{ name: "machine_invocation_refused",
      fields: { host: hub.host, phase: "file_delivery", handler, code: "MachineServer.Unavailable", streamId: 101 } }]);
    const next = await post(102);
    assert.equal(next.status, "failed");
    assert.doesNotMatch(next.error.message, /present|private-/u);
    assert.equal(logs.length, 2);
    assert.doesNotMatch(JSON.stringify(logs), /private-|inv_101/u);
    assert.equal(hub.hasPending(jam), false);
    for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
  });

  test(handler + " 只向归属一致的活动桥提示唯一且允许使用的 present，恢复首轮优先", async t => {
    const { deps, hub, jam, logs } = fileRouter(t);
    let id = 200;
    const request = async (thread = jam) => {
      const reply = (await invoke(deps, ++id, thread, handler)).replies[0].payload;
      assert.equal(reply.status, "failed");
      return reply.error.message;
    };
    const generic = async thread => {
      const text = await request(thread);
      assert.match(text, /不支持原生附件上传/u);
      assert.doesNotMatch(text, /present|message_user|private-/u);
    };
    const clientTools = [{ name: "present" }];
    await generic();
    const context = hub.register(jam, { clientTools });
    context.invocationScope = "other-scope";
    await generic();
    context.invocationScope = deps.invocationScope;
    deps.outputOwnerKnown = false;
    await generic();
    deps.outputOwnerKnown = true;
    await generic("other");
    await generic("");
    const mismatched = await invoke(deps, ++id, jam, handler, { jamId: "other" });
    assert.doesNotMatch(mismatched.replies[0].payload.error.message, /present/u);
    assert.match(await request(), /present/u);
    hub.register(jam, { clientTools, recoveryTextOnly: true });
    assert.match(await request(), /恢复首轮/u);
    assert.match(await request("recovery"), /恢复首轮/u);
    assert.equal(logs.at(-1).fields.phase, "recovery");
    for (const toolChoice of ["none", { function: { name: "other" } }]) {
      hub.register(jam, { clientTools, toolChoice });
      await generic();
    }
    hub.register(jam, { clientTools: [...clientTools, ...clientTools], toolChoice: "auto" });
    await generic();
    hub.register(jam, { clientTools: [{ name: "represent" }, { name: "mcp_present" }] });
    await generic();
    hub.register(jam, { clientTools });
    hub.unregister(jam);
    assert.equal(hub.clientToolsForJam(jam).source, "jam-cache");
    assert.equal(hub.latestClientToolsInfo().tools[0].name, "present");
    await generic();
    deps.toolBridge = undefined;
    await generic();
  });
}

test("设备 message_user 和未知 handler 仍走原守卫，拒绝日志只含枚举和数字流号", async t => {
  const { deps, hub, jam, logs } = fileRouter(t);
  hub.register(jam, { clientTools: [{ name: "present" }] });
  for (const [index, handler] of ["message_user", "private-handler", "files_upload_private"].entries()) {
    const { replies } = await invoke(deps, 300 + index, jam, handler, { text: "private-body" });
    assert.deepEqual(replies[0].payload,
      { status: "failed", error: { code: "MachineServer.Unavailable", message: "private-guard" } });
  }
  assert.deepEqual(logs.map(l => l.fields.handler), ["message_user", "unknown", "unknown"]);
  assert.ok(logs.every(l => l.name === "machine_invocation_refused" && l.fields.phase === "machine"));
  assert.doesNotMatch(JSON.stringify(logs), /private-/u);
});

test("recoveryTextOnly uses one allow table and rejects every execution path", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "capy-r2-router-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contexts = new Map([[
    "jam_recovery",
    { recoveryTextOnly: true, toolsInfo: { tools: [], source: "context", ageMs: 0 } }
  ]]);
  const deps = makeDeps(root, contexts);
  assert.deepEqual([...RECOVERY_ALLOWED_HANDLERS], ["worktree_ensure", "worktree_list", "mcp_sync"]);
  for (const [index, handler] of ["read", "write", "edit", "apply_patch", "file_read", "file_write", "bash", "shell", "mcp_call", "capy_bridge_call", "execute"].entries()) {
    const decision = recoveryDecision(deps, "jam_recovery", handler);
    assert.equal(decision.status, "failed", handler);
    assert.equal(decision.error.code, "MachineServer.Unavailable", handler);
    const response = await invoke(deps, 100 + index, "jam_recovery", handler);
    assert.equal(response.replies.at(-1).payload.error.code, "MachineServer.Unavailable", handler);
  }
  for (const [index, [handler, params]] of [
    ["worktree_ensure", {}],
    ["worktree_list", {}],
    ["mcp_sync", { servers: [{ serverKey: "recovery_server" }] }]
  ].entries()) {
    const response = await invoke(deps, 200 + index, "jam_recovery", handler, params);
    assert.equal(response.replies.at(-1).payload.status, "succeeded", handler);
  }
});

test("mcp_sync isolates jam context, permits same-jam cache, and forwards serverKey", () => {
  const contexts = new Map([
    ["jam_a", { toolsInfo: { tools: [{ name: "client_a" }], source: "context", ageMs: 0 } }],
    ["jam_b", { toolsInfo: { tools: [{ name: "client_b" }], source: "context", ageMs: 0 } }]
  ]);
  const deps = makeDeps(os.tmpdir(), contexts);
  const a = routeMcpSync(deps, "jam_a", { servers: [{ serverKey: "server_a" }] });
  const missing = routeMcpSync(deps, "jam_missing", { servers: [{ serverKey: "server_missing" }] });
  const global = routeMcpSync(deps, "", { servers: [{ serverKey: "server_global" }] });
  const names = (envelope) => envelope.result.servers[0].tools.map((tool) => tool.name);
  assert.ok(names(a).includes("client_a"));
  assert.ok(!names(a).includes("client_b"));
  assert.ok(!names(missing).includes("global_tool"));
  assert.ok(!names(missing).includes("client_a"));
  assert.ok(names(global).includes("global_tool"));
  assert.deepEqual(deps.marks.map((mark) => mark.jamId), ["jam_a", "jam_missing"]);
  assert.equal(deps.marks[0].serverKey, "server_a");
  assert.equal(deps.marks[1].serverKey, "server_missing");
});

test("mcp_sync uses params.jamId for discovery, reporting and invocation identity", async () => {
  const deps = makeDeps(os.tmpdir(), new Map([
    ["jam_a", { toolsInfo: { tools: [{ name: "client_a" }], source: "context", ageMs: 0 } }],
    ["jam_b", { toolsInfo: { tools: [{ name: "client_b" }], source: "cache", ageMs: 1 } }]
  ]));
  const servers = [{ serverKey: "demo" }];
  const names = envelope => envelope.result.servers[0].tools.map(tool => tool.name);
  // 同一个 invocationId 在不同 jam 中各自查重。
  for (const [jamId, tool] of [["jam_a", "client_a"], ["jam_b", "client_b"]]) {
    const { replies } = await invoke(deps, 501, "", "mcp_sync", { jamId: " " + jamId + " ", servers });
    assert.deepEqual(names(replies[0].payload), [tool, "capy_bridge_call"]);
    assert.deepEqual(deps.marks.at(-1), { jamId, names: [tool, "capy_bridge_call"], serverKey: "demo" });
  }
  assert.deepEqual(names(routeMcpSync(deps, "", { jamId: "missing", servers })), ["capy_bridge_call"]);
  assert.deepEqual(names(routeMcpSync(deps, " ", { jamId: " ", servers })), ["global_tool", "capy_bridge_call"]);
  assert.deepEqual(deps.marks.map(mark => mark.jamId), ["jam_a", "jam_b", "missing"]);
});

test("mcp_sync refuses conflicting jam IDs before discovery or caching", async () => {
  const deps = makeDeps(os.tmpdir());
  const params = { jamId: "jam_b", servers: [{ serverKey: "demo" }] };
  const { replies } = await invoke(deps, 502, "jam_a", "mcp_sync", params);
  for (const envelope of [replies[0].payload, routeMcpSync(deps, "jam_a", params)]) {
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.error.code, "MachineServer.Refused");
    assert.match(envelope.error.message, /jamId/);
    assert.equal(envelope.result, undefined);
  }
  assert.deepEqual(deps.marks, []);
  const retry = await invoke(deps, 502, "jam_a", "mcp_sync", { ...params, jamId: " jam_a " });
  assert.equal(retry.replies[0].payload.status, "succeeded");
  assert.equal(deps.marks[0].jamId, "jam_a");
});

test("POST running 与 GET 正常到期沿用较长宽限期，重新轮询从最后一次到期计时", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1_000;
  const hub = new ToolBridgeHub({ now: () => now });
  const jamId = "jam_poll";
  hub.register(jamId, { clientTools: [{ name: "bash" }] });
  t.after(() => hub.unregister(jamId));
  const deps = { invocations: hub.invocations, toolBridge: hub, defaultRoot: os.tmpdir() };
  const post = await routeInvocation(deps, {
    path: "/v1/invocations?hold=0", jamId, invocationId: "poll", handler: "bash", params: { command: "echo test" },
  });
  const running = { status: 200, payload: { status: "running" } };
  assert.deepEqual(post.response, running);
  const [entry] = hub.pendingFor(jamId);
  const calls = hub.flushHeld(jamId);
  assert.equal(entry.lastPollExpiredAt, now);
  assert.equal(entry.lastDroppedAt, 0);
  now += 34_999;
  assert.deepEqual(hub.callsForDelivery(jamId, calls), calls);
  const replies = [];
  const target = {};
  await routeInvocation(deps, { method: "GET", path: "/v1/invocations/poll?wait=25", target,
    respond: (status, payload) => replies.push({ status, payload }) });
  assert.equal(entry.lastPollExpiredAt, 0);
  assert.equal(hub.invocations.hasLiveWaiter(entry), true);
  now += 25;
  t.mock.timers.tick(25);
  assert.deepEqual(replies, [running]);
  assert.equal(target.detach, null);
  assert.equal(entry.lastActivityAt, now);
  assert.equal(entry.lastPollExpiredAt, now);
  assert.equal(entry.lastDroppedAt, 0);
  now += 34_999;
  assert.deepEqual(hub.callsForDelivery(jamId, calls), calls);
  now++;
  assert.deepEqual(hub.callsForDelivery(jamId, calls), []);
  assert.equal(entry.settlementReason, "upstream_abandoned");
  assert.deepEqual(replies, [running]);
});

test("无响应回调的合成调用不误判，真实监听者独立解绑且重复 detach 不延长期限", () => {
  let now = 10;
  const registry = new InvocationRegistry({ now: () => now, abandonedResetGraceMs: 7, abandonedPollGraceMs: 20 });
  const { entry, detach } = registry.begin("jam", { invocationId: "a" });
  detach();
  now += 100;
  assert.equal(registry.isAbandoned(entry), false);
  const a = registry.wait(entry, assert.fail);
  const b = registry.wait(entry, assert.fail);
  assert.equal(entry.upstreamTracked, true);
  a.detach({ pollExpired: true });
  assert.equal(entry.lastPollExpiredAt, 0);
  b.detach();
  now += 7;
  b.detach({ pollExpired: true });
  assert.equal(registry.isAbandoned(entry), true);
  registry.wait(entry, assert.fail).detach({ pollExpired: true });
  now += 19;
  assert.equal(registry.isAbandoned(entry), false);
  now++;
  assert.equal(registry.isAbandoned(entry), true);
});

test("routeInvocation accepts a parsed invocation without a WebSocket transport", async () => {
  const deps = makeDeps(os.tmpdir(), new Map([["jam_direct", { toolsInfo: { tools: [], source: "context", ageMs: 0 } }]]));
  const response = await routeInvocation(deps, {
    jamId: "jam_direct",
    invocationId: "direct_1",
    handler: "mcp_sync",
    params: { servers: [{ serverKey: "direct_server" }] },
    root: deps.defaultRoot
  });
  assert.equal(response.response.status, 200);
  assert.equal(response.response.payload.result.kind, "synced");
});

test("framework reads and bootstrap probes short-circuit before the bridge", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "capy-r2-router-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, ".capy", "worktrees", "jam_01MAV21E9K4WRVX43ETTE9QK7H");
  fs.mkdirSync(path.join(root, ".claude", "skills"), { recursive: true });
  const contexts = new Map([["jam_probe", { clientRoot: "" }]]);
  const deps = makeDeps(root, contexts);
  let held = 0;
  deps.toolBridge.hold = () => { held += 1; return { held: false }; };

  const framework = await invoke(deps, 301, "jam_probe", "read", { path: path.join(root, "AGENTS.md") });
  assert.equal(framework.replies.at(-1).payload.result.kind, "read");
  assert.match(framework.replies.at(-1).payload.result.content, /Capy worktree/iu);
  const probe = await invoke(deps, 302, "jam_probe", "bash", { command: `ls -1Ap '${root}/.claude/skills'` });
  assert.equal(probe.replies.at(-1).payload.result.kind, "bash");
  assert.equal(held, 0);
});

test("large internal tool-output reads are intercepted before machine fallback", async () => {
  const calls = [];
  const entry = { key: "entry", outputOwnerKnown: true };
  const invocations = {
    begin(_jamId, invocation) {
      entry.respond = invocation.respond;
      return { entry, detach: () => {} };
    },
    toolOutput(...args) {
      calls.push(args);
      return { status: "succeeded", result: { kind: "read", path: args[2].path, content: "cached page", offset: 1, totalLines: 1, isError: false } };
    },
    complete(_entry, envelope) {
      entry.respond(envelope);
      return true;
    }
  };
  const deps = makeDeps(os.tmpdir());
  deps.invocations = invocations;
  const response = await invoke(deps, 401, "jam_outputs", "read", {
    path: "~/.capy/tool-outputs/jam_outputs:call_large.log",
    offset: 2,
    limit: 20
  });
  assert.equal(response.replies.at(-1).payload.result.content, "cached page");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], "read");
  assert.equal(calls[0][2].path, "~/.capy/tool-outputs/jam_outputs:call_large.log");
});
