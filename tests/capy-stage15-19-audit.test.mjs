import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { CompactionBridge, startCompactionBridgeServer } from "../src/capy/application/compaction-bridge.mjs";
import {
  createUsageEnricher, readJsonBody,
} from "../src/capy/adapters/host/http-gateway.mjs";
import { createToolBridgeLifecycle, watchDeviceStall } from "../src/capy/application/tool-session.mjs";
import { beginThreadTransition } from "../src/capy/application/thread-transition.mjs";
import { MAX_READ_BYTES, ToolOutputCache } from "../src/capy/application/tool-outputs.mjs";

const cwd = "D:/Development/magpie-capy-plus";
const workDir = () => mkdtempSync(join(cwd, `.stage15-19-audit-${randomUUID()}-`));

test("压缩桥接接受大小写混合的 Bearer 认证方案", async t => {
  const stateDir = workDir();
  const bridge = new CompactionBridge();
  const server = await startCompactionBridgeServer({ bridge, stateDir });
  t.after(async () => {
    await server.close();
    bridge.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const response = await fetch(`http://127.0.0.1:${server.port}/v1/compaction/summary/open`, {
    method: "POST",
    headers: {
      authorization: `bEaReR ${server.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      sessionId: "audit-session", compactionId: "audit-compaction", mainModel: "audit-model",
      messageCount: 1, messagesHash: "a".repeat(32),
    }),
  });
  assert.equal(response.status, 200);
});

test("网关拒绝非法 UTF-8，而不是把替换字符继续送入 JSON", async () => {
  const invalidUtf8 = new Uint8Array([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d]);
  await assert.rejects(
    readJsonBody("https://example.test/v1/chat/completions", { body: invalidUtf8 }, { maxBodyBytes: 1024 }),
    error => error instanceof TypeError,
  );
});

test("用量终态补齐不受外部 logger.event 异常影响", async () => {
  const usage = createUsageEnricher({
    run: {}, session: { orgId: "audit-org" }, getThreadId: () => "audit-jam", promptTokens: 7,
    chat: { sessionJwt: async () => "audit-jwt" },
    app: { getContextUsage: async () => ({ usedTokens: 42 }) },
    logger: { event: () => { throw new Error("logger failed"); } },
  });
  await assert.doesNotReject(() => usage.enrichUsage("done"));
  assert.equal(usage.usageState.promptTokensOverride, 42);
});

test("工具桥收尾不注销已经属于其他请求的新订阅", () => {
  const trace = [];
  const current = { id: "new-session" };
  const bridge = createToolBridgeLifecycle({
    hub: {
      sessionOf: () => current,
      unregister: (...args) => trace.push(args),
    },
    jamId: "jam", toolBridgeActive: true, turn: {},
    nativeToolGuard: { unblock: id => trace.push(["unblock", id]) },
  });
  bridge.finishBridge();
  assert.deepEqual(trace, []);
});

test("无工具桥时 hub 为 undefined 也能安全收尾", () => {
  const unblocked = [];
  const bridge = createToolBridgeLifecycle({
    hub: undefined, jamId: "jam", toolBridgeActive: true, turn: { guardSticky: false },
    nativeToolGuard: { unblock: id => unblocked.push(id) },
  });
  assert.doesNotThrow(() => bridge.finishBridge());
  assert.deepEqual(unblocked, ["jam"]);
});

test("设备看门狗等待并吞掉底层 iterator.return 的异步拒绝", async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  let returned = 0;
  const events = {
    [Symbol.asyncIterator]() { return this; },
    next() { return Promise.resolve({ done: true }); },
    return() {
      returned++;
      return Promise.reject(new Error("return failed"));
    },
  };
  const stream = watchDeviceStall(events, {}, {
    deviceOfflineGraceMs: 60_000,
    device: { peek: () => ({ id: "", connected: false }) },
  });
  await stream.next();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned, 1);
  assert.deepEqual(unhandled, []);
});

test("候选线程失败时即使 hasJam 抛错也必须释放原锁", () => {
  let releases = 0;
  const failure = new Error("registry failure");
  const transition = beginThreadTransition({
    kind: "rotated", prompt: "audit", responseId: "", rewind: null, recoveryState: "",
    source: { key: "source", jamId: "source-jam" }, session: {},
    options: {
      conversations: { hasJam: () => { throw failure; } },
      onJamRotationFailed: () => {},
    },
    release: () => { releases++; },
    checkSource: () => {}, hasPending: () => false, messages: [], digests: [],
    clientRoot: "", derived: undefined, historyComplete: true,
  });
  assert.throws(() => transition.fail("candidate-jam"), failure);
  assert.equal(releases, 1);
  transition.fail("candidate-jam");
  assert.equal(releases, 1);
});

test("工具输出缓存保留 8 MiB 读写上限、16 MiB 总字节上限和 64 文件默认上限", () => {
  const cache = new ToolOutputCache();
  assert.equal(MAX_READ_BYTES, 8 * 1024 * 1024);
  assert.equal(cache.maxBytes, 16 * 1024 * 1024);
  assert.equal(cache.maxFiles, 64);
});
