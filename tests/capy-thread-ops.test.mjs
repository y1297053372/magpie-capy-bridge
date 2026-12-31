import test from "node:test";
import assert from "node:assert/strict";
import { CapyError } from "../src/capy/domain/errors.mjs";
import {
  askError, cancelJam, createJwtCache, errorMessage, isAbort, isEmptyReplyError, isMissingThreadError,
  jamFailure, mapJamError, onceRelease, preflightThreadAd, readThreadDetail, recordUsage,
  recoverWaitingThread, streamCompactionSummary, targetKeyOf, threadState, toolChoiceDirective,
  toolChoiceRequiresCall, waitForIdle,
} from "../src/capy/application/thread-ops.mjs";

const session = { orgId: "org", clientId: "client", clerk: { sessionId: "first" } };
const args = (signal) => ["sample", session.orgId, "jam", signal, session.clientId];
const same = (expected) => (actual) => actual === expected;
const tick = () => new Promise(resolve => setImmediate(resolve));

test("onceRelease 在重入和释放抛错后都只执行一次", () => {
  let calls = 0;
  const release = onceRelease(() => {
    calls++;
    release();
    throw new Error("release failed");
  });
  assert.throws(release, /release failed/);
  release();
  assert.equal(calls, 1);
});

test("tool_choice 的提示和强制调用判断覆盖指定工具、required、none 与自动选择", () => {
  for (const choice of [{ type: "function", name: "lookup" }, { type: "function", function: { name: "lookup" } }]) {
    assert.match(toolChoiceDirective(choice), /必须调用工具 "lookup".*不能调用其他工具/);
    assert.equal(toolChoiceRequiresCall(choice), true);
  }
  assert.match(toolChoiceDirective("required"), /必须至少调用一个工具/);
  assert.equal(toolChoiceRequiresCall("required"), true);
  assert.match(toolChoiceDirective("none"), /禁止调用任何工具/);
  assert.equal(toolChoiceRequiresCall("none"), false);
  for (const choice of [undefined, "auto", {}]) {
    assert.equal(toolChoiceDirective(choice), "");
    assert.equal(toolChoiceRequiresCall(choice), false);
  }
});

test("recordUsage 更新最近输入和缓存读，累加输出、推理、缓存写，保留零值", () => {
  const usage = {};
  for (const empty of [null, undefined, 1, "usage"]) recordUsage(usage, empty);
  assert.deepEqual(usage, {});
  recordUsage(usage, { inputTokens: 6, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 5 });
  recordUsage(usage, { inputTokens: 0, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 1, reasoningTokens: 2 });
  recordUsage(usage, { outputTokens: 0 });
  assert.deepEqual(usage, {
    samples: 3, promptTokens: 0, completionTokens: 5, cachedTokens: 0, cacheWriteTokens: 5, reasoningTokens: 7,
  });
});

test("targetKeyOf 只序列化目标字段，区分缺省和空目标", () => {
  assert.equal(targetKeyOf(null), "");
  assert.equal(targetKeyOf({}), '{"projectId":"","deviceId":"","workspace":null}');
  const target = { workspace: { id: "w" }, extra: true, projectId: "p", deviceId: "d" };
  assert.equal(targetKeyOf(target), '{"projectId":"p","deviceId":"d","workspace":{"id":"w"}}');
});

test("isAbort 只接受 DOM 取消，errorMessage 支持非 Error", () => {
  assert.equal(isAbort(new DOMException("stop", "AbortError")), true);
  assert.equal(isAbort(new DOMException("timeout", "TimeoutError")), false);
  assert.equal(isAbort({ name: "AbortError" }), false);
  assert.equal(errorMessage(new Error("message")), "message");
  assert.equal(errorMessage(17), "17");
});

test("missing 只认可线程缺失，排除附件、权限及无详情的 502", () => {
  const missing = (status, detail, kind = "upstream_error") =>
    isMissingThreadError(new CapyError(kind, "missing", { status, detail }));
  for (const status of [404, 410, 502]) {
    for (const detail of ["missing", "JamNotFound", "capy/ThreadNotFound", "CAPY/JamNotFound"])
      assert.equal(missing(status, detail), true);
    assert.equal(missing(status, "FileNotFound"), false);
    assert.equal(missing(status), status !== 502);
  }
  assert.equal(missing(404, undefined, "not_found"), true);
  assert.equal(missing(403, "missing"), false);
  assert.equal(missing(404, "missing", "model_not_found"), false);
  assert.equal(isMissingThreadError({ status: 404 }), false);
});

test("askError 区分额度、桌面操作和其他阻塞，优先保留提示原文", () => {
  assert.equal(askError(null), null);
  const blocked = (kind, text) => askError({ ask: { kind, text } });
  assert.equal(blocked("credits").kind, "insufficient_quota");
  assert.equal(blocked("credits").message, "Capy 额度不足");
  assert.equal(blocked("desktop").kind, "upstream_unavailable");
  assert.match(blocked("desktop").hint, /桌面端/);
  assert.equal(blocked("other").kind, "upstream_error");
  assert.match(blocked("other").message, /线程阻塞：other/);
  for (const kind of ["credits", "desktop", "other"]) assert.equal(blocked(kind, "note").message, "note");
});

test("空答复匹配 message、detail 与 code，不改写 4xx 和其他错误类型", () => {
  for (const error of [new Error("empty reply"), { detail: "ANSWERED NOTHING" }, { code: "Empty_Turn" },
    new CapyError("upstream_unavailable", "empty-reply"), new CapyError("upstream_error", "EmptyTurn")])
    assert.equal(isEmptyReplyError(error), true);
  for (const error of [null, new Error("other"), new CapyError("upstream_error", "empty reply", { status: 403 }),
    new CapyError("upstream_timeout", "empty_reply")])
    assert.equal(isEmptyReplyError(error), false);
});

for (const [code, kind, status] of [
  ["region_unsupported", "region_unsupported", 403], ["unauthorized", "session_expired", 401],
  ["forbidden", "upstream_error", 403], ["rate_limited", "rate_limited", 429],
  ["NoCredits", "insufficient_quota", 402], ["quota_exceeded", "insufficient_quota", 402],
  ["ModelSelectionError", "model_not_found", 404], ["unknown", "upstream_error", 502],
]) {
  test("mapJamError 映射 " + code + " 并保留原始详情", () => {
    const error = mapJamError(code, "example");
    assert.ok(error instanceof CapyError);
    assert.deepEqual([error.kind, error.status, error.detail, error.message], [kind, status, code, "example"]);
  });
}

test("JWT 在取回成功后计时，默认 35 秒整过期，按组织和 Clerk 会话隔离", async () => {
  let now = 0, calls = 0;
  const { sessionJwt } = createJwtCache({
    app: { async sessionJwt() { now += 100; return ++calls; } }, clock: { now: () => now },
  });
  assert.equal(await sessionJwt(session), 1);
  now = 35_099;
  assert.equal(await sessionJwt(session), 1);
  now++;
  assert.equal(await sessionJwt(session), 2);
  assert.equal(await sessionJwt({ ...session, orgId: "another" }), 3);
  assert.equal(await sessionJwt({ ...session, clerk: { sessionId: "second" } }), 4);
  assert.equal(await sessionJwt(session), 2);
});

test("JWT 并发单飞，失败供所有等待方接收并清理，重试时可再次合并", async () => {
  let calls = 0;
  const signal = new AbortController().signal;
  const failure = new Error("offline");
  const { sessionJwt, jwtCache, jwtInflight } = createJwtCache({
    clock: { now: () => 0 },
    app: { async sessionJwt(clerk, received) {
      assert.equal(clerk, session.clerk);
      assert.equal(received, signal);
      if (++calls === 1) throw failure;
      return "sample";
    } },
  });
  const first = sessionJwt(session, signal);
  const second = sessionJwt(session);
  assert.equal(jwtInflight.size, 1);
  await Promise.all([assert.rejects(first, same(failure)), assert.rejects(second, same(failure))]);
  assert.deepEqual([calls, jwtCache.size, jwtInflight.size], [1, 0, 0]);
  assert.deepEqual(await Promise.all([sessionJwt(session, signal), sessionJwt(session)]), ["sample", "sample"]);
  assert.deepEqual([calls, jwtCache.size, jwtInflight.size], [2, 1, 0]);
});

test("JWT 默认容量 128，命中不刷新插入顺序，满时淘汰最早的一项", async () => {
  let calls = 0;
  const { sessionJwt, jwtCache } = createJwtCache({
    clock: { now: () => 0 }, app: { sessionJwt: async () => ++calls },
  });
  const read = i => sessionJwt({ ...session, clerk: { sessionId: "s" + i } });
  for (let i = 0; i < 128; i++) await read(i);
  assert.equal(await read(0), 1);
  assert.equal(await read(128), 129);
  assert.equal(await read(1), 2);
  assert.equal(await read(0), 130);
  assert.equal(jwtCache.size, 128);
});

test("JWT 工厂支持自定义 TTL 和容量，零容量只合并进行中的请求", async () => {
  let now = 0, calls = 0;
  const deps = { clock: { now: () => now }, app: { sessionJwt: async () => ++calls } };
  const small = createJwtCache({ ...deps, ttlMs: 5, maxEntries: 1 });
  await small.sessionJwt(session);
  now = 5;
  assert.equal(await small.sessionJwt(session), 2);
  await small.sessionJwt({ ...session, orgId: "other" });
  assert.equal(small.jwtCache.size, 1);
  const none = createJwtCache({ ...deps, maxEntries: 0 });
  assert.deepEqual(await Promise.all([none.sessionJwt(session), none.sessionJwt(session)]), [4, 4]);
  assert.equal(none.jwtCache.size, 0);
});

// 让探测直接使用真实的读请求和恢复逻辑，远端只由内存中的 app 代替。
const waiting = { id: "jam", status: "waiting", ask: null };
const currentLease = { entry: { jamId: "jam" }, isCurrent: () => true };
function probeFixture(getJam, toolBridge, interruptJam = async () => {}) {
  const log = [], reads = [], interrupts = [];
  const options = {
    app: {
      async getJam(...params) { reads.push(params); return getJam(); },
      async interruptJam(...params) { interrupts.push(params); return interruptJam(...params); },
    },
    logger: { event: (...entry) => log.push(entry) },
  };
  const deps = {
    toolBridge,
    readThreadDetail: (...params) => readThreadDetail(options, ...params),
    recoverWaitingThread: (...params) => recoverWaitingThread(options, ...params),
  };
  const probe = { reads: 0 };
  return {
    reads, interrupts, log, probe,
    state: (extra, signal) => threadState(deps, ...args(signal), { probe, ...extra }),
  };
}

test("readThreadDetail 单次读取关闭内部重试，预读失败被封装为结果", async () => {
  const signal = new AbortController().signal;
  const options = { app: { getJam: async (...params) => {
    assert.deepEqual(params, [...args(signal), { maxRetries: 0 }]);
    return waiting;
  } } };
  assert.deepEqual(await readThreadDetail(options, ...args(signal)), { detail: waiting });
  const error = new Error("offline");
  options.app.getJam = async () => { throw error; };
  assert.deepEqual(await readThreadDetail(options, ...args(signal)), { error });
});

test("threadState 预读计入三次预算，普通和可重试故障后可恢复", async () => {
  const samples = [new CapyError("upstream_unavailable", "again"), { status: "done" }];
  const f = probeFixture(() => {
    const sample = samples.shift();
    if (sample instanceof Error) throw sample;
    return sample;
  });
  f.probe.reads = 1;
  const prefetched = Promise.resolve({ error: new Error("temporary") });
  assert.equal(await f.state({ prefetched }), "idle");
  assert.deepEqual([f.probe.reads, f.reads.length], [3, 2]);
});

test("threadState 持续 running 最多三读，singleRead 一读即返回实际状态", async () => {
  const f = probeFixture(() => ({ status: "running" }));
  assert.equal(await f.state(), "busy");
  assert.deepEqual(f.probe, { reads: 3, running: true });
  assert.equal(f.reads.length, 3);
  const once = probeFixture(() => ({ runStatus: "running" }));
  assert.equal(await once.state({ singleRead: true }), "running");
  assert.deepEqual(once.probe, { reads: 1 });
});

test("threadState 鉴权、额度、限流、模型和带重试时间的错误不重试且原样上抛", async () => {
  const errors = [
    ...[401, 402, 403, 429].map(status => new CapyError("upstream_unavailable", "denied", { status })),
    new CapyError("rate_limited", "limit", { status: 503 }),
    new CapyError("model_not_found", "missing"),
    new CapyError("upstream_unavailable", "later", { retryAfterMs: 0 }),
    Object.assign(new CapyError("upstream_unavailable", "limit"), { code: "rate_limited" }),
    new DOMException("aborted", "AbortError"), Object.assign(new Error("cancel"), { name: "AbortError" }),
  ];
  for (const error of errors) {
    const f = probeFixture(() => { throw error; });
    await assert.rejects(f.state(), same(error));
    assert.equal(f.reads.length, 1);
  }
});

test("threadState 区分 missing、非重试错误、普通异常和响应串线", async () => {
  const failed = error => probeFixture(() => { throw error; });
  const missing = new CapyError("upstream_error", "gone", { status: 502, detail: "JamNotFound" });
  assert.equal(await failed(missing).state(), "missing");
  const denied = new CapyError("upstream_error", "file", { status: 404, detail: "FileNotFound" });
  await assert.rejects(failed(denied).state(), same(denied));
  const bad = failed(new Error("offline"));
  await assert.rejects(bad.state({ singleRead: true }), { kind: "upstream_unavailable", message: /读取会话状态失败/ });
  assert.equal(bad.reads.length, 1);
  await assert.rejects(probeFixture(() => ({ id: "other" })).state(), /探测目标不符/);
});

test("threadState 在读请求前后检查取消、租约和设备连接，绝不误中断", async () => {
  for (const after of [false, true]) {
    const ac = new AbortController();
    let active = !after;
    const f = probeFixture(() => { active = true; return waiting; });
    const lease = { ...currentLease, isCurrent: () => !active };
    await assert.rejects(f.state({ lease }), { kind: "invalid_request", message: /会话引用已失效/ });
    active = !after;
    assert.equal(await f.state({ deviceOffline: () => active }), "offline");
    assert.equal(f.reads.length, after ? 2 : 0);
    const canceled = probeFixture(() => { ac.abort(); return waiting; });
    if (!after) ac.abort();
    assert.equal(await canceled.state({ lease: currentLease }, ac.signal), "aborted");
    assert.equal(canceled.reads.length, after ? 1 : 0);
    assert.equal(canceled.interrupts.length + f.interrupts.length, 0);
  }
});

test("waiting 的只读、缺少匹配租约、ask 未清空、桥接中和未交付工具均禁止中断", async () => {
  for (const [extra, detail, bridge] of [
    [{ readOnly: true }], [{ lease: undefined }], [{ lease: { ...currentLease, entry: { jamId: "other" } } }],
    [{}, { ask: undefined }], [{}, { ask: { kind: "desktop" } }],
    [{}, {}, { contextOf: id => id === "jam" }], [{}, {}, { hasPending: id => id === "jam" }],
  ]) {
    const f = probeFixture(() => ({ ...waiting, ...detail }), bridge);
    assert.equal(await f.state({ lease: currentLease, ...extra }), "waiting");
    assert.equal(f.interrupts.length, 0);
    assert.deepEqual(f.log, []);
  }
});

test("waiting 租约仍有效但缺少 entry 时保留等待状态且不中断", async () => {
  const f = probeFixture(() => waiting);
  const lease = { isCurrent: () => true };
  assert.equal(await f.state({ lease }), "waiting");
  assert.deepEqual(f.interrupts, []);
  assert.deepEqual(f.log, []);
});

test("预读 waiting 必须复核，状态已变化时不再中断", async () => {
  const f = probeFixture(() => ({ status: "idle" }));
  f.probe.reads = 1;
  assert.equal(await f.state({ lease: currentLease, prefetched: { detail: waiting } }), "idle");
  assert.equal(f.probe.reads, 2);
  assert.equal(f.interrupts.length, 0);
  assert.equal(f.probe.recovered, undefined);
});

test("recoverWaitingThread 合并取消信号，自动中断成功/失败同步探测和日志", async () => {
  for (const ok of [true, false]) {
    const ac = new AbortController();
    const f = probeFixture(() => waiting, undefined, () => { if (!ok) throw new Error("offline"); });
    f.probe.reads = 1;
    const state = await f.state({ lease: currentLease, prefetched: { detail: waiting } }, ac.signal);
    assert.equal(state, ok ? "idle" : "waiting");
    assert.deepEqual(f.probe, { reads: 2, recovered: ok });
    assert.deepEqual(f.log, [["waiting_auto_interrupt", { jamId: "jam", ok }]]);
    assert.equal(f.interrupts.length, 1);
    const signal = f.interrupts[0][3];
    assert.deepEqual(f.interrupts[0], args(signal));
    assert.ok(signal instanceof AbortSignal);
    assert.notEqual(signal, ac.signal);
    ac.abort();
    assert.equal(signal.aborted, true);
  }
});

test("waitForIdle 在 200ms 轮询等待中取消，下一轮事件循环前唤醒且不再读取", async () => {
  const ac = new AbortController();
  let calls = 0;
  const options = { app: { getJam: async () => { calls++; return { status: "running" }; } } };
  const pending = waitForIdle(options, ...args(ac.signal));
  await tick();
  ac.abort(new Error("stop"));
  assert.equal(await Promise.race([pending, tick().then(() => "still waiting")]), false);
  assert.equal(await waitForIdle(options, ...args(ac.signal)), false);
  assert.equal(calls, 1);
});

test("waitForIdle 收到取消事件时即使 aborted 尚未置位也返回 false", async () => {
  const signal = new AbortController().signal;
  let reads = 0;
  const app = { getJam: async () => ({ status: ++reads === 1 ? "running" : "idle" }) };
  const pending = waitForIdle({ app }, ...args(signal));
  await tick();
  signal.dispatchEvent(new Event("abort"));
  assert.equal(signal.aborted, false);
  assert.equal(await pending, false);
  assert.equal(reads, 1);
});

test("waitForIdle 在读取中取消也不能把迟到的 idle 判为成功", async () => {
  const ac = new AbortController();
  const app = { getJam: async () => { ac.abort(); return { status: "idle" }; } };
  assert.equal(await waitForIdle({ app }, ...args(ac.signal)), false);
});

test("waitForIdle 等待冲突状态解除，失败、waiting 或读取异常立即返回 false", async () => {
  const replies = [{ status: "idle", runStatus: "working" }, { runStatus: "DONE" }];
  assert.equal(await waitForIdle({ app: { getJam: async () => replies.shift() } }, ...args()), true);
  assert.equal(replies.length, 0);
  for (const detail of [{ status: "FAILED" }, { status: "waiting" }, { runStatus: "failed" }, { runStatus: "waiting" }, null]) {
    assert.equal(await waitForIdle({ app: { getJam: async () => detail } }, ...args()), false);
  }
  assert.equal(await waitForIdle({ app: { getJam: async () => { throw new Error("offline"); } } }, ...args()), false);
});

test("waitForIdle 未知状态只轮询十次", async () => {
  let reads = 0;
  const app = { getJam: async () => { reads++; return {}; } };
  assert.equal(await waitForIdle({ app }, ...args()), false);
  assert.equal(reads, 10);
});

test("jamFailure 优先处理 ask，非失败状态或详情不可用时不查事件", async () => {
  let calls = 0;
  const app = { getJamEvents: async () => { calls++; return []; } };
  app.getJam = async () => ({ status: "failed", ask: { kind: "credits", text: "limit" } });
  assert.equal((await jamFailure({ app }, ...args())).kind, "insufficient_quota");
  app.getJam = async () => ({ status: "running" });
  assert.equal(await jamFailure({ app }, ...args()), null);
  app.getJam = async () => { throw new Error("offline"); };
  assert.equal(await jamFailure({ app }, ...args()), null);
  assert.equal(calls, 0);
});

test("jamFailure 从末尾选取最近的错误，跳过其他事件且不修改原数组", async () => {
  const events = Object.freeze([
    { kind: "error", payload: { code: "forbidden" } },
    { kind: "error", payload: { code: "rate_limited", message: "slow" } }, { kind: "status" },
  ]);
  const app = { getJam: async () => ({ runStatus: "FAILED" }), getJamEvents: async () => events };
  const error = await jamFailure({ app }, ...args());
  assert.deepEqual([error.kind, error.message], ["rate_limited", "slow"]);
  app.getJam = async () => ({ status: "failed" });
  app.getJamEvents = async () => [{ kind: "error" }];
  assert.equal((await jamFailure({ app }, ...args())).message, "Capy 线程失败");
  app.getJamEvents = async () => { throw new Error("offline"); };
  assert.match((await jamFailure({ app }, ...args())).message, /没有返回错误详情/);
});

test("preflightThreadAd 透传请求和广告，仅记录字段数，不支持接口时跳过", async () => {
  const log = [], signal = new AbortController().signal;
  const options = { app: {}, logger: { event: (...entry) => log.push(entry) } };
  const fetchAd = () => preflightThreadAd(options, session, "sample", "jam", signal);
  assert.equal(await fetchAd(), null);
  assert.deepEqual(log, []);
  for (const [ad, fields] of [[{ title: "demo", body: "example" }, 2], [[], 0], [null, 0]]) {
    options.app.getThreadAd = async (...params) => { assert.deepEqual(params, args(signal)); return ad; };
    assert.equal(await fetchAd(), ad);
    assert.deepEqual(log.pop(), ["thread_ad_preflight", { jamId: "jam", ok: true, fields }]);
  }
});

test("preflightThreadAd 失败日志截断到 200 字符", async () => {
  const log = [];
  const app = { getThreadAd: async () => { throw new Error("x".repeat(250)); } };
  const options = { app, logger: { event: (...entry) => log.push(entry) } };
  assert.equal(await preflightThreadAd(options, session, "sample", "jam"), null);
  assert.deepEqual(log, [["thread_ad_preflight", { jamId: "jam", ok: false, error: "x".repeat(200) }]]);
});

test("preflightThreadAd 原样抛出 DOM 和普通 AbortError，均不记录失败日志", async () => {
  const log = [];
  const logger = { event: (...entry) => log.push(entry) };
  for (const error of [new DOMException("stop", "AbortError"), Object.assign(new Error("aborted"), { name: "AbortError" })]) {
    const app = { getThreadAd: async () => { throw error; } };
    await assert.rejects(preflightThreadAd({ app, logger }, session, "sample", "jam"), same(error));
    assert.deepEqual(log, []);
  }
});

test("cancelJam 顺序取消工具桥、解除拦截再请求远端中断，远端失败不外泄", async () => {
  const calls = [];
  const options = {
    toolBridge: { cancel: id => calls.push(["cancel", id]) },
    nativeToolGuard: { unblock: id => calls.push(["unblock", id]) },
    app: { async interruptJam(...params) { calls.push(params); throw new Error("offline"); } },
  };
  const sessionJwt = async input => { calls.push(["session", input]); return "sample"; };
  await cancelJam(options, { sessionJwt }, session, "jam");
  assert.deepEqual(calls, [["cancel", "jam"], ["unblock", "jam"], ["session", session], args()]);
});

function summaryFixture(events = []) {
  const owner = { ...session, accessToken: "public" };
  const request = { messages: [{ role: "user", content: "请概括本轮" }] };
  const run = { signal: new AbortController().signal, contextBefore: 42 };
  const created = [], interrupted = [], cleaned = [];
  const thread = { id: "jam_summary", primaryMachine: { kind: "device" }, ask: null };
  const ids = ["summary", "request"];
  const options = {
    ids: { ulid: () => ids.shift(), uuid: () => "nonce" },
    app: {
      async createJam(...params) { created.push(params); return thread; },
      async interruptJam(...params) { interrupted.push(params); },
    },
    device: { ensure: async () => ({ id: "device" }) },
    realtime: { async *stream() { yield* events; } },
    onCompactionSummaryFinished: (...params) => cleaned.push(params),
  };
  const deps = {
    sessionJwt: async () => "sample", resolveTarget: async () => undefined,
    withJwt: async (signal, fn) => fn(await deps.sessionJwt(owner, signal)),
    jamFailure: async () => null, attachmentsReady: Symbol("ready"),
  };
  const stream = (preflight = false) =>
    streamCompactionSummary(options, deps, owner, request, run, preflight, "model");
  return { stream, options, deps, owner, request, run, thread, created, interrupted, cleaned };
}

async function collect(events) {
  const result = [];
  for await (const event of events) result.push(event);
  return result;
}

test("摘要实时流独立建线程，上传后刷新、转发文本、累计用量并在完成时清理", async () => {
  const f = summaryFixture();
  let refreshes = 0, seen;
  f.deps.sessionJwt = async (owner, signal) => {
    assert.equal(owner, f.owner);
    assert.equal(signal, f.run.signal);
    return "sample" + ++refreshes;
  };
  f.deps.resolveTarget = async () => ({ deviceId: "target", projectId: "project", workspace: { id: "w" } });
  f.run.onThread = thread => { seen = thread; };
  f.run.uploadFiles = async offset => { assert.equal(offset, 0); return ["file"]; };
  f.run.reasoningMode = "high";
  f.options.realtime.stream = async function* ({ token, jamId, signal, refreshToken }) {
    assert.deepEqual([token, jamId, signal], ["sample3", f.thread.id, f.run.signal]);
    assert.equal(await refreshToken(), "sample4");
    yield { type: "reasoning", text: "internal" };
    yield { type: "usage", usage: { inputTokens: 4, outputTokens: 1 } };
    yield { type: "delta", text: "答" };
    yield { type: "usage", usage: { outputTokens: 2 } };
    yield { type: "final", text: "答复" };
    yield { type: "done" };
    assert.fail("完成后不应再读取流");
  };
  const stream = f.stream(true);
  assert.equal((await stream.next()).value, f.deps.attachmentsReady);
  assert.equal(f.created.length, 0);
  assert.deepEqual(await collect(stream), [
    { type: "delta", text: "答" }, { type: "final", text: "答复" }, { type: "done" },
  ]);
  assert.equal(seen, f.thread);
  assert.equal(f.run.historyKind, "compaction_summary");
  assert.equal(f.run.contextBefore, undefined);
  assert.deepEqual(f.run.realUsage, { samples: 2, promptTokens: 4, completionTokens: 3 });
  const [jwt, orgId, { message, ...body }, signal, clientId, policy] = f.created[0];
  assert.match(message, /请概括本轮/);
  assert.deepEqual([jwt, orgId, signal, clientId, policy], ["sample2", "org", f.run.signal, "client", { retry: false }]);
  assert.deepEqual(body, {
    jamId: f.thread.id, requestId: "request", clientKey: "request", modelId: "model", deviceId: "target",
    projectId: "project", workspace: { id: "w" }, reasoningMode: "high", files: ["file"],
  });
  assert.deepEqual(f.interrupted, []);
  assert.deepEqual(f.cleaned, [[f.thread.id, f.owner]]);
});

test("公共 SSE 摘要通过真实归一化器消费 assistant 和 run，完成后停止读帧", async () => {
  const f = summaryFixture();
  f.options.realtime = undefined;
  delete f.thread.ask;
  let reads = 0;
  f.options.app.getJam = async (...params) => {
    reads++;
    assert.deepEqual(params, ["sample", "org", f.thread.id, f.run.signal, "client"]);
    return { ask: null };
  };
  f.options.publicApi = { async *streamThread(...params) {
    assert.deepEqual(params, ["public", f.thread.id, f.run.signal]);
    yield { event: "assistant", data: JSON.stringify({ callId: "call", text: "摘要" }) };
    yield { event: "run", data: JSON.stringify({ phase: "end" }) };
    assert.fail("完成后不应再读取公共流");
  } };
  const events = await collect(f.stream());
  assert.deepEqual(events.map(e => [e.type, e.text]), [["delta", "摘要"], ["final", "摘要"], ["done", undefined]]);
  assert.equal(reads, 1);
  assert.equal(f.created[0][2].deviceId, "device");
  assert.equal(f.interrupted.length, 0);
  assert.deepEqual(f.cleaned, [[f.thread.id, f.owner]]);
});

test("摘要输入过长时完整拒绝，不截断、不获取凭据或创建线程", async () => {
  const f = summaryFixture();
  f.request.messages[0].content = "x".repeat(2_000_000);
  f.deps.sessionJwt = async () => assert.fail("超长输入应先拒绝");
  await assert.rejects(collect(f.stream()), { kind: "invalid_request", message: "摘要输入过长，无法完整发送" });
  assert.deepEqual([f.created, f.interrupted, f.cleaned], [[], [], []]);
});

test("摘要消费中取消使用独立信号中断，保留取消原因并只清理一次", async () => {
  const f = summaryFixture();
  const ac = new AbortController();
  const error = new Error("stop");
  f.run.signal = ac.signal;
  f.options.realtime.stream = async function* () {
    ac.abort(error);
    yield { type: "done" };
  };
  await assert.rejects(collect(f.stream()), same(error));
  assert.equal(f.interrupted.length, 1);
  assert.equal(f.interrupted[0][3].aborted, false);
  assert.deepEqual(f.cleaned, [[f.thread.id, f.owner]]);
});

test("摘要建线程前上传失败、提前关闭或取消，均不触发远端清理", async () => {
  const failed = summaryFixture();
  failed.run.uploadFiles = async () => { throw new Error("upload failed"); };
  await assert.rejects(collect(failed.stream()), /upload failed/);
  const closed = summaryFixture();
  const stream = closed.stream(true);
  await stream.next();
  await stream.return();
  const aborted = summaryFixture();
  aborted.run.signal = AbortSignal.abort();
  await assert.rejects(collect(aborted.stream()), { name: "AbortError" });
  for (const f of [failed, closed, aborted])
    assert.deepEqual([f.created, f.interrupted, f.cleaned], [[], [], []]);
});

test("摘要已尝试创建但请求失败或返回错误设备，只清理本地记录，不中断未确认的线程", async () => {
  for (const result of [null, { id: "other", primaryMachine: { kind: "device" } }, { id: "jam_summary" }]) {
    const f = summaryFixture();
    f.options.app.createJam = async () => {
      if (!result) throw new Error("create failed");
      return result;
    };
    await assert.rejects(collect(f.stream()), result ? /摘要未获得独立设备线程/ : /create failed/);
    assert.deepEqual(f.interrupted, []);
    assert.deepEqual(f.cleaned, [["jam_summary", f.owner]]);
  }
});

test("摘要 ask 阻塞或消费方中途退出，中断已创建线程并清理一次", async () => {
  const blocked = summaryFixture();
  blocked.thread.ask = { kind: "desktop" };
  await assert.rejects(collect(blocked.stream()), { kind: "upstream_unavailable", message: /桌面端操作/ });
  const closed = summaryFixture([{ type: "delta", text: "partial" }]);
  const stream = closed.stream();
  await stream.next();
  await stream.return();
  for (const f of [blocked, closed]) {
    assert.equal(f.interrupted.length, 1);
    const cleanupSignal = f.interrupted[0][3];
    assert.ok(cleanupSignal instanceof AbortSignal);
    assert.notEqual(cleanupSignal, f.run.signal);
    assert.deepEqual(f.interrupted[0], ["sample", "org", f.thread.id, cleanupSignal, "client"]);
    assert.deepEqual(f.cleaned, [[f.thread.id, f.owner]]);
  }
});

test("摘要正常完成后清理回调同步抛错，仍交付完整结果", async () => {
  const events = [{ type: "final", text: "摘要" }, { type: "done" }];
  const f = summaryFixture(events);
  f.options.onCompactionSummaryFinished = (...params) => {
    f.cleaned.push(params);
    throw new Error("cleanup failed");
  };
  assert.deepEqual(await collect(f.stream()), events);
  assert.deepEqual(f.cleaned, [[f.thread.id, f.owner]]);
  assert.deepEqual(f.interrupted, []);
});

test("摘要中途失败后清理回调异步拒绝，仍原样抛出流错误", async () => {
  const error = new Error("stream failed");
  const f = summaryFixture([{ type: "delta", text: "部分" }, { type: "error", error }]);
  f.options.onCompactionSummaryFinished = async (...params) => {
    f.cleaned.push(params);
    throw new Error("cleanup failed");
  };
  await assert.rejects(collect(f.stream()), same(error));
  assert.equal(f.interrupted.length, 1);
  assert.deepEqual(f.cleaned, [[f.thread.id, f.owner]]);
});

test("缺少 AbortSignal.timeout 时仍中断未完成的摘要线程", async () => {
  const error = new Error("stream failed");
  const f = summaryFixture([{ type: "error", error }]);
  const timeout = AbortSignal.timeout;
  try {
    AbortSignal.timeout = undefined;
    await assert.rejects(collect(f.stream()), same(error));
  } finally {
    AbortSignal.timeout = timeout;
  }
  assert.deepEqual(f.interrupted, [["sample", "org", f.thread.id, undefined, "client"]]);
  assert.deepEqual(f.cleaned, [[f.thread.id, f.owner]]);
});

test("摘要失败事件优先使用 jamFailure，error 原样上抛，清理异常不遮盖流错误", async () => {
  const error = new Error("stream failed");
  for (const event of [{ type: "failed" }, { type: "error", error }]) {
    const f = summaryFixture([event]);
    let reads = 0;
    f.deps.jamFailure = async (...params) => {
      reads++;
      assert.deepEqual(params, [f.deps.withJwt, "org", f.thread.id, f.run.signal, "client"]);
      return error;
    };
    f.options.app.interruptJam = async () => { throw new Error("interrupt failed"); };
    await assert.rejects(collect(f.stream()), same(error));
    assert.equal(reads, event.type === "failed" ? 1 : 0);
    assert.deepEqual(f.cleaned, [[f.thread.id, f.owner]]);
  }
});

for (const [name, events, message, interrupt] of [
  ["无详情", [{ type: "failed" }], /摘要线程失败/, true],
  ["非文本事件", [{ type: "tool" }], /摘要线程只接受文字答复/, true],
  ["中断", [{ type: "delta", text: "partial" }], /摘要流在完成前中断/, true],
  ["回退文本", [{ type: "final", text: "fallback", fallback: true }], /未收到最终答复/, true],
  ["空答复", [{ type: "final", text: " " }, { type: "done" }], /未收到最终答复/, false],
]) {
  test("摘要错误与完成状态处理 " + name, async () => {
    const f = summaryFixture(events);
    await assert.rejects(collect(f.stream()), message);
    assert.equal(f.interrupted.length, Number(interrupt));
    assert.deepEqual(f.cleaned, [[f.thread.id, f.owner]]);
  });
}
