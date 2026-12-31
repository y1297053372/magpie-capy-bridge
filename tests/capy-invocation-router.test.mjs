import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { InvocationRegistry } from "../src/capy/application/invocations.mjs";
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
