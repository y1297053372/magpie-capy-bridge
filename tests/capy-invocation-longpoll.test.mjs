import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HeadlessDevice } from "../src/capy/adapters/capy/device-tunnel.mjs";
import { TUNNEL_STREAM_WINDOW } from "../src/capy/adapters/capy/device-tunnel-frame.mjs";
import { INVOCATION_MAX_WAIT_MS } from "../src/capy/adapters/capy/invocation-router.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { DEFAULT_TOOL_WAIT_MS } from "../index.mjs";

const running = { status: "running" };
const succeeded = {
  status: "succeeded",
  result: { kind: "bash", stdout: "once", stderr: "", exitCode: 0, durationMs: 0, timedOut: false, isError: false },
};
const call = { invocationId: "slow", handler: "bash", params: { command: "echo once" } };

// 使用真实路由、响应目标与二进制分帧，仅替换 WebSocket 发送端和时钟。
function tunnel(t, root = process.cwd()) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const events = [], frames = [];
  const logger = { event: (name, data) => events.push({ name, ...data }) };
  const hub = new ToolBridgeHub({ logger });
  hub.register("jam", { clientTools: [{ name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } }] });
  const device = new HeadlessDevice({ toolBridge: hub, worktreeBase: root, logger, WebSocketImpl: class {} });
  device.ws = { readyState: 1, send: frame => frames.push(frame) };
  t.after(() => { device.close(); hub.unregister("jam"); });

  async function request(streamId, method, url, record) {
    const target = device.openResponse(streamId);
    const body = record ? Buffer.from(JSON.stringify(record)) : Buffer.alloc(0);
    await device.handleStream({
      target, streamId, method, path: "/v1/invocations" + url, headers: { "x-capy-thread": "jam" },
      chunks: [body], bytes: body.length,
    });
    return target;
  }
  function read(id) {
    const [header, body, close] = frames.splice(0, 3);
    const response = JSON.parse(header);
    assert.equal(response.type, "response");
    assert.equal(response.streamId, id);
    assert.equal(response.status, 200);
    assert.equal(body.readUInt32BE(0), id);
    assert.deepEqual(JSON.parse(close), { type: "close", streamId: id });
    assert.equal(device.responses.has(id), false);
    return JSON.parse(body.subarray(4));
  }
  return {
    device, hub, events, frames, read,
    post: (id, query, record = call) => request(id, "POST", query, record),
    get: (id, query, invocationId = "slow") => request(id, "GET", "/" + invocationId + query),
    settle: () => assert.equal(hub.settle("jam", hub.pendingFor("jam")[0].callId, { content: "once" }), true),
    tick: ms => t.mock.timers.tick(ms),
    trace: () => events.filter(e => e.name === "bridge_delivery").map(e => [e.phase, e.call]),
  };
}

test("长工具跨 POST 与 GET 两次到期后在第三条流结算，running 不计为写回或丢流", async t => {
  const { hub, post, get, tick, settle, read, events, frames, trace } = tunnel(t);
  const original = await post(1, "?wait=0&hold=50");
  const [entry] = hub.pendingFor("jam");
  assert.equal(original.deliveryId, entry.deliveryId);
  tick(49);
  assert.equal(frames.length, 0);
  tick(1);
  assert.deepEqual(read(1), running);
  assert.equal(entry.respond, undefined);
  assert.equal(original.deliveryId, undefined);
  assert.equal(hub.invocations.pending.get(entry.key), entry);
  assert.equal(entry.settled, false);
  await get(2, "?wait=50");
  assert.equal(entry.waiters.length, 1);
  tick(50);
  assert.deepEqual(read(2), running);
  assert.equal(entry.waiters.length, 0);
  assert.deepEqual(trace(), [["queued", 1]]);
  const live = await get(3, "?wait=200");
  assert.equal(live.deliveryId, entry.deliveryId);
  tick(100);
  settle();
  assert.deepEqual(read(3), succeeded);
  assert.equal(hub.invocations.results.get(entry.key).delivered, true);
  assert.deepEqual(trace(), [["queued", 1], ["settled", 1], ["written", 1]]);
  tick(500);
  assert.equal(frames.length, 0);
  assert.equal(events.some(e => e.name === "device_response_dropped"), false);
});

test("按真机 182 秒时序连续轮询，七次保活后同一个工具只执行和写回一次", async t => {
  const { hub, device, events, trace, post, get, settle, read, tick } = tunnel(t);
  await post(1, "?wait=0&hold=25000");
  const [entry] = hub.pendingFor("jam");
  for (let id = 1; id <= 7; id++) {
    tick(25_000);
    assert.deepEqual(read(id), running);
    assert.equal(entry.waiters.length, 0);
    assert.equal(device.responses.size, 0);
    await get(id + 1, "?wait=25000");
  }
  tick(7_000);
  settle();
  assert.deepEqual(read(8), succeeded);
  assert.equal(hub.callSerial, 1);
  assert.equal(events.find(e => e.phase === "settled").elapsedMs, 182_000);
  assert.deepEqual(trace(), [["queued", 1], ["settled", 1], ["written", 1]]);
  assert.equal(events.some(e => e.name === "device_response_dropped"), false);
});

test("零等待区分同步结果、挂起与缓存，GET 显式 wait=0 优先于 hold", async t => {
  t.mock.method(console, "error", () => {});
  const { hub, post, get, settle, read, trace } = tunnel(t);
  await post(1, "?wait=0", { handler: "mcp_sync", invocationId: "sync" });
  assert.equal(read(1).result.kind, "synced");
  await post(2, "?wait=0");
  assert.deepEqual(read(2), running);
  await get(3, "?wait=0&hold=25000");
  assert.deepEqual(read(3), running);
  const [entry] = hub.pendingFor("jam");
  assert.equal(entry.waiters.length, 0);
  settle();
  const result = hub.invocations.results.get(entry.key);
  assert.equal(result.delivered, false);
  assert.deepEqual(trace(), [["queued", 1], ["settled", 1], ["buffered", 1]]);
  await get(4, "?wait=0");
  assert.deepEqual(read(4), succeeded);
  assert.equal(result.delivered, true);
  assert.deepEqual(trace().at(-1), ["written", 1]);
  await post(5, "?hold=200");
  assert.deepEqual(read(5), succeeded);
  assert.equal(hub.callSerial, 1);
});

test("重复 POST 和 GET 独立计时，省略 wait/hold 保留原响应直到结算", async t => {
  const { hub, post, get, tick, settle, read, frames } = tunnel(t);
  await post(1, "");
  await get(2, "?other=0");
  await post(3, "?wait=0");
  assert.deepEqual(read(3), running);
  await post(4, "?hold=50&wait=10");
  await post(5, "?hold=20");
  await get(6, "?hold=30");
  await get(7, "?wait=99999999");
  const [entry] = hub.pendingFor("jam");
  assert.equal(entry.waiters.length, 5);
  for (const id of [4, 5, 6]) {
    tick(10);
    assert.deepEqual(read(id), running);
    assert.equal(frames.length, 0);
  }
  tick(29_969);
  assert.equal(frames.length, 0);
  tick(1);
  assert.deepEqual(read(7), running);
  for (const value of ["", "-1", "Infinity", "bad"]) {
    await get(8, "?wait=" + value);
    assert.deepEqual(read(8), running);
  }
  tick(100_000);
  assert.equal(entry.waiters.length, 1);
  assert.equal(frames.length, 0);
  assert.equal(hub.callSerial, 1);
  settle();
  assert.deepEqual(read(1), succeeded);
  assert.deepEqual(read(2), succeeded);
  assert.equal(frames.length, 0);
});

for (const reset of [false, true]) {
  test("POST hold 期间" + (reset ? "隧道 reset 摘除本流且保留调用" : "提前完成只返回最终信封") + "，取消定时器", async t => {
    const { device, hub, post, get, tick, settle, read, frames } = tunnel(t);
    const scheduled = t.mock.method(globalThis, "setTimeout");
    const cleared = t.mock.method(globalThis, "clearTimeout");
    const target = await post(1, "?wait=0&hold=200");
    await get(2, "?wait=200");
    const timers = scheduled.mock.calls.filter(c => c.arguments[1] === 200).map(c => c.result);
    assert.equal(timers.length, 2);
    const [entry] = hub.pendingFor("jam");
    const late = entry.respond;
    tick(50);
    if (reset) {
      device.resetStream(1);
      device.resetStream(2);
      assert.equal(entry.respond, undefined);
      assert.equal(entry.waiters.length, 0);
      tick(300);
      assert.equal(hub.pendingFor("jam")[0], entry);
      assert.equal(frames.length, 0);
    }
    settle();
    for (const timer of timers) assert.ok(cleared.mock.calls.some(c => c.arguments[0] === timer));
    assert.equal(target.detach, null);
    if (!reset) {
      assert.deepEqual(read(1), succeeded);
      assert.deepEqual(read(2), succeeded);
    }
    late(succeeded);
    tick(500);
    assert.equal(frames.length, 0);
    assert.equal(device.responses.size, 0);
    await get(3, "?wait=200");
    assert.deepEqual(read(3), succeeded);
  });
}

test("框架短路直接完成，异步探针与机器工具均可在轮询关闭后正常缓存结果", async t => {
  t.mock.method(console, "error", () => {});
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "capy-test-"));
  try {
    const root = path.join(base, ".capy", "worktrees", "jam_01MAV21E9K4WRVX43ETTE9QK7H");
    fs.mkdirSync(path.join(root, ".claude", "skills"), { recursive: true });
    const { post, get, tick, hub, read, frames } = tunnel(t, root);
    await post(1, "?wait=0", { handler: "read", invocationId: "framework", params: { path: path.join(root, "AGENTS.md") } });
    assert.equal(read(1).result.kind, "read");
    for (const record of [
      { handler: "bash", invocationId: "probe", params: { command: "ls -1Ap '" + root + "/.claude/skills'" } },
      { handler: "worktree_list", invocationId: "list" },
    ]) {
      await post(2, "?wait=0", record);
      assert.deepEqual(read(2), running);
      await get(3, "?wait=200", record.invocationId);
      const cached = read(3);
      assert.equal(cached.status, "succeeded");
      assert.equal(cached.result.kind, record.handler);
      await post(4, "?wait=0&hold=200", { ...record, invocationId: record.invocationId + "-quick" });
      assert.equal(read(4).result.kind, record.handler);
    }
    tick(500);
    assert.equal(frames.length, 0);
    assert.equal(hub.callSerial, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("异步探针超过 hold 时路由按时返回，探针完成后只回给后续 GET", async t => {
  t.mock.method(console, "error", () => {});
  let finishProbe;
  const probe = t.mock.method(childProcess, "execFile", (_exe, _args, _options, callback) => {
    finishProbe = () => callback(null, "demo", "");
  });
  syncBuiltinESMExports();
  try {
    const root = path.resolve(".capy", "worktrees", "jam_demo");
    const { hub, post, get, read, tick, frames } = tunnel(t, root);
    const task = post(1, "?wait=0&hold=50", {
      handler: "bash", invocationId: "slow", params: { command: "git -C '" + root + "' rev-parse --show-toplevel" },
    });
    assert.equal(probe.mock.callCount(), 1);
    tick(50);
    await task;
    assert.deepEqual(read(1), running);
    assert.equal(hub.invocations.pending.size, 1);
    await get(2, "?wait=200");
    finishProbe();
    await new Promise(setImmediate);
    assert.equal(read(2).result.stdout, "demo\n");
    assert.equal(hub.invocations.pending.size, 0);
    tick(200);
    assert.equal(frames.length, 0);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test("大结果等待流控补窗时已接手但未写完，不误报 buffered", async t => {
  const { hub, device, post, trace } = tunnel(t);
  await post(1, "?wait=0&hold=200");
  const [entry] = hub.pendingFor("jam");
  hub.settle("jam", entry.callId, { content: "x".repeat(TUNNEL_STREAM_WINDOW) });
  assert.equal(entry.completion.accepted, true);
  assert.equal(entry.completion.delivered, false);
  assert.deepEqual(trace(), [["queued", 1], ["settled", 1]]);
  device.addCredit(1, TUNNEL_STREAM_WINDOW);
  await Promise.resolve();
  assert.equal(entry.completion.delivered, true);
  assert.deepEqual(trace(), [["queued", 1], ["settled", 1], ["written", 1]]);
});

test("流控等待、reset 或写入失败均不确认交付，直到一次完整的缓存写回", async t => {
  const { hub, device, post, get, settle } = tunnel(t);
  await post(1, "?wait=0&hold=200");
  device.window.credit = 0;
  settle();
  const [result] = hub.invocations.results.values();
  assert.equal(result.delivered, false);
  device.resetStream(1);
  await Promise.resolve();
  assert.equal(result.delivered, false);
  device.ws.readyState = 3;
  await get(2, "?wait=0");
  assert.equal(result.delivered, false);
  device.ws.readyState = 1;
  await get(3, "?wait=0");
  assert.equal(result.delivered, false);
  device.addCredit(0, 1024);
  await Promise.resolve();
  assert.equal(result.delivered, true);
});

test("默认工具等待时限高于 600 秒客户端自动转后台阈值，长轮询单次上限避开 60 秒断流边界", () => {
  assert.equal(DEFAULT_TOOL_WAIT_MS, 900_000);
  assert.ok(DEFAULT_TOOL_WAIT_MS > 600_000);
  assert.equal(INVOCATION_MAX_WAIT_MS, 30_000);
  assert.ok(INVOCATION_MAX_WAIT_MS >= 25_000 && INVOCATION_MAX_WAIT_MS < 60_000);
});
