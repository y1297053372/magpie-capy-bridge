import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CapyError } from "../src/capy/domain/errors.mjs";
import { routeInvocation } from "../src/capy/adapters/capy/invocation-router.mjs";
import { EventQueue } from "../src/capy/application/jam-session.mjs";
import { ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { hashDigests, messageDigestsOf } from "../src/capy/application/conversation.mjs";
import { digest } from "../src/capy/application/history-digest.mjs";
import { bridgeContextBlockReason, resolveToolTrackStrategy } from "../src/capy/application/legacy-tool-envelope.mjs";
import { streamThreadTurn, withTurnLease } from "../src/capy/application/turn-stream.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";

const tools = [{ type: "function", function: { name: "opaque_probe", parameters: { type: "object" } } }];
const text = { type: "delta", text: "ok" };
const done = { type: "done" };

test("主轨只发送本轮约束和工作目录，声明与禁用文案均不含旧信封", () => {
  const options = { realtime: {}, toolBridge: {}, toolsEnabled: true, tools: { instruction: assert.fail } };
  const request = { tools, toolChoice: "required", responseDirective: " 回答问题 " };
  const track = resolveToolTrackStrategy({ options, request, run: { clientWorkDir: " /demo " } });
  assert.equal(track.nativeBridgePrimary, true);
  assert.equal(track.toolInstruction, "");
  assert.equal(track.toolHash, "");
  assert.equal(track.promptInstruction, track.turnInstruction);
  assert.ok(track.cwdNote.endsWith("除非用户明确指定其他路径，新建的脚本、中间产物和输出文件请优先放在当前工作目录内，不要写到 ~/.capy/work。"));
  assert.match(track.promptInstruction, /tool_choice=required[\s\S]*回答问题[\s\S]*\/demo/u);
  assert.doesNotMatch(track.promptInstruction, /opaque_probe|JSON|tool_calls/u);
  for (const reason of [track.nativeToolBlockReason, bridgeContextBlockReason(options, track.clientTools, "")]) {
    assert.match(reason, /opaque_probe/u);
    assert.doesNotMatch(reason, /JSON|tool_calls|parameters|[{}]/u);
  }
  for (const request of [{}, { tools: [] }]) {
    const next = resolveToolTrackStrategy({ options, request });
    assert.deepEqual(next.delivery(false, true), { toolBridgeActive: true, nativeBridgeEvents: true });
    assert.equal(next.promptInstruction, "");
  }
});

for (const [mode, overrides] of [
  ["关闭原生桥", { nativeBridgePrimary: false }],
  ["关闭实时通道", { realtime: undefined }],
]) {
  test(mode + "才使用旧信封，工具表摘要不受本轮约束影响", () => {
    const options = { toolBridge: {}, realtime: {}, toolsEnabled: true, tools: new PromptToolBridge(), ...overrides };
    const request = { tools, toolChoice: "required", parallelToolCalls: false };
    const track = resolveToolTrackStrategy({ options, request, run: { clientWorkDir: "/demo" } });
    const expected = options.tools.instruction(tools, "required", false);
    assert.equal(track.nativeBridgePrimary, false);
    assert.equal(track.toolInstruction, expected);
    assert.equal(track.toolHash, digest(`legacy-tool-instruction:v1\n${expected}`));
    assert.equal(track.toolHash, resolveToolTrackStrategy({ options, request }).toolHash);
    assert.match(track.promptInstruction, /opaque_probe[\s\S]*tool_calls/u);
    assert.match(track.nativeToolBlockReason, /JSON 信封/u);
    assert.equal(track.delivery(Boolean(options.realtime), false).nativeBridgeEvents, false);
    if (options.realtime) {
      assert.match(bridgeContextBlockReason(options, track.clientTools, ""), /opaque_probe.*JSON 信封/u);
      assert.equal(bridgeContextBlockReason(options, [], "fallback"), "fallback");
    }
  });
}

test("实时通道暂不可用时主轨拒绝降级，显式关闭原生桥则保留兼容路径", () => {
  const options = {
    realtime: { isAvailable: () => false }, toolBridge: {}, toolsEnabled: true, tools: { instruction: assert.fail },
  };
  const request = { tools };
  assert.throws(() => resolveToolTrackStrategy({ options, request }), {
    kind: "upstream_unavailable", retryable: true,
  });
  const legacy = resolveToolTrackStrategy({
    options: { ...options, nativeBridgePrimary: false, tools: new PromptToolBridge() }, request,
  });
  assert.match(legacy.toolInstruction, /opaque_probe/u);
});

test("等待租约期间取消，释放回调即使抛错也会归还压缩票据", async () => {
  const controller = new AbortController();
  const log = [];
  const options = {
    conversations: {
      async acquire() {
        controller.abort();
        return { release() { log.push("unlock"); throw new Error("release failed"); } };
      },
    },
  };
  const compaction = { claim: { release() { log.push(compaction.claim === undefined ? "clear" : "stale"); } } };
  const stream = withTurnLease({ options, run: { signal: controller.signal }, compaction }, async function* (acquire) {
    await acquire("key");
    yield done;
  });
  await assert.rejects(stream.next(), /release failed/u);
  assert.deepEqual(log, ["unlock", "clear"]);
});

test("预检提前关闭只释放当前租约，重建后不重放上一个 release", async () => {
  const released = [];
  const options = { conversations: { async acquire(key) { return { release: () => released.push(key) }; } } };
  const stream = withTurnLease({ options, run: {} }, async function* (acquire, release) {
    await acquire("old");
    release();
    release();
    await acquire("new");
    yield "ready";
  });
  assert.equal((await stream.next()).value, "ready");
  assert.deepEqual(released, ["old"]);
  await stream.return();
  assert.deepEqual(released, ["old", "new"]);
});

// 直接给流阶段传入复用结果。真实的订阅生命周期、原生计数、提交和释放均走生产实现。
function fixture(events, { bridge = false, choice, realtime = true, reused = false, queued = [] } = {}) {
  const log = [];
  const entry = { generation: 0, ...(reused ? { jamId: "prior" } : {}) };
  const run = { realUsage: {} };
  const session = { orgId: "demo", accessToken: randomUUID() };
  const request = { model: "demo", messages: [{ role: "user", content: "test" }], tools: bridge ? tools : undefined, toolChoice: choice };
  const context = { pending: new Map(), clientTools: [tools[0].function] };
  let active;
  const hub = {
    sessionFor() {
      active = { queue: events, close() {}, async waitSubscribed() { return true; } };
      return active;
    },
    sessionOf: () => active,
    closeSession() { log.push("close"); active = undefined; },
    unregister() { log.push("unregister"); },
    contextOf: () => context,
    callsForDelivery: (_, calls) => calls,
    flushHeld: (_, options) => options.includeQueued ? queued : [],
    failAll() { log.push("failAll"); },
    pendingFor: () => [],
  };
  const options = {
    ids: { ulid: randomUUID, uuid: randomUUID }, clock: { now: () => 1 },
    conversations: {
      async acquire() { return { entry, release: () => log.push("unlock") }; },
      get: () => entry,
      bindIfCurrent(key, current, patch) {
        assert.equal(current, entry);
        log.push("commit");
        Object.assign(entry, patch);
        return true;
      },
    },
    app: {
      async createJam(_, org, input) {
        log.push("create");
        return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null };
      },
      async sendMessage() { log.push("send"); },
      async interruptJam() { log.push("interrupt"); },
    },
    publicApi: {
      async* streamThread() {
        log.push("public");
        yield { event: "assistant", data: JSON.stringify({ callId: "piece", text: "public" }) };
        yield { event: "done" };
      },
    },
    realtime: realtime ? { async* stream() { yield* events; } } : undefined,
    toolBridge: bridge ? hub : undefined, toolsEnabled: true, tools: new PromptToolBridge(),
  };
  const track = resolveToolTrackStrategy({ options, request, run });
  const jwt = randomUUID();
  const chat = {
    async sessionJwt() { return jwt; },
    offersByEntry: new WeakMap(), attachmentTypesByEntry: new WeakMap(),
    registerBridgeContext() { log.push("register"); },
    async jamFailure() { return null; },
  };
  const reuse = {
    reused, entry: reused ? entry : null, reuseAllowed: true, key: "key", startGeneration: 0,
    checks: {}, inputDigests: () => messageDigestsOf(request.messages), deltaMessages: request.messages,
    hasPending: () => false, hasReservation: () => false, deviceId: "device", historyKind: "incremental",
  };
  const ctx = {
    options, session, request, run, track, reuse, chat, withJwt: (_, fn) => fn(jwt), modelId: request.model,
    attachmentTypes: new Map(), files: [], prompt: "test", continuation: false,
    ...track.delivery(bridge, false),
  };
  const stream = withTurnLease({ options, run }, async function* (acquire, release) {
    reuse.acquired = await acquire(reuse.key);
    ctx.release = release;
    yield* streamThreadTurn(ctx);
  });
  return { stream, ctx, entry, log, context };
}

test("流开始后读失败不补发公开流，保留探测标记并仅中断和解锁一次", async () => {
  async function* broken() {
    yield { type: "usage", usage: { inputTokens: 4, outputTokens: 2 } };
    yield text;
    throw new Error("disconnected");
  }
  const { stream, log, entry, ctx } = fixture(broken());
  const result = await Array.fromAsync(stream);
  assert.deepEqual(result.map(e => e.type), ["delta", "error"]);
  assert.equal(result[1].error.kind, "upstream_unavailable");
  assert.equal(ctx.run.realUsage.promptTokens, 4);
  assert.equal(ctx.run.realUsage.completionTokens, 2);
  assert.equal(entry.needsProbe, true);
  assert.deepEqual(log, ["create", "interrupt", "commit", "unlock"]);
});

test("消费者在首帧后 return 会关闭上游、标记探测、释放复用锁", async () => {
  let closed = 0;
  async function* source() {
    try { yield text; yield done; } finally { closed++; }
  }
  const { stream, entry, log } = fixture(source(), { reused: true });
  assert.deepEqual((await stream.next()).value, text);
  await stream.return();
  assert.equal(closed, 1);
  assert.equal(entry.needsProbe, true);
  assert.deepEqual(log, ["send", "interrupt", "commit", "unlock"]);
});

test("线程创建失败在首帧前抛出，拆桥后释放锁", async () => {
  const { stream, ctx, log } = fixture([], { bridge: true });
  ctx.options.app.createJam = async () => { throw new Error("create failed"); };
  await assert.rejects(stream.next(), /create failed/u);
  assert.deepEqual(log, ["register", "unregister", "unlock"]);
});

test("没有详情预检时，预读首帧与安装设备掉线探测之间不插入异步等待", async () => {
  const { stream, ctx, log } = fixture([]);
  const started = Promise.withResolvers();
  ctx.reuse.useHeadless = true;
  ctx.options.device = { peek() {} };
  ctx.options.realtime.stream = () => ({
    [Symbol.asyncIterator]() { return this; },
    next() {
      started.resolve();
      return Promise.resolve({ value: text, done: false });
    },
  });
  ctx.chat.watchDeviceStall = events => {
    log.push("watch");
    return events;
  };
  const first = stream.next();
  await started.promise;
  assert.deepEqual(log, ["create", "watch"]);
  assert.deepEqual((await first).value, text);
  await stream.return();
  assert.deepEqual(log, ["create", "watch", "interrupt", "commit", "unlock"]);
});

test("额度预检拒绝会唤醒并关闭并行预读，错误在流前抛出", async () => {
  const { stream, ctx, log } = fixture([]);
  ctx.options.app.createJam = async () => ({ id: "new", primaryMachine: { kind: "device" } });
  ctx.options.app.getJam = async () => ({ ask: { kind: "credits" } });
  ctx.options.realtime.stream = async function* ({ signal }) {
    try {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    } finally {
      log.push("prefetch-closed");
    }
  };
  await assert.rejects(stream.next(), { kind: "insufficient_quota" });
  assert.deepEqual(log, ["prefetch-closed", "commit", "unlock"]);
});

for (const source of ["未配置实时通道", "首帧前异常", "空 done"]) {
  test(source + "时新线程从公开流完成并在 done 交付前解锁", async () => {
    async function* empty() {
      if (source === "首帧前异常") throw new Error("offline");
      yield done;
    }
    const { stream, log } = fixture(empty(), { realtime: source !== "未配置实时通道" });
    assert.deepEqual((await stream.next()).value, { type: "delta", text: "public" });
    assert.deepEqual((await stream.next()).value, { type: "final", text: "public" });
    assert.deepEqual((await stream.next()).value, done);
    assert.deepEqual(log, ["create", "public", "commit", "unlock"]);
    await stream.return();
    assert.equal(log.length, 4);
  });
}

test("未启用实时通道时公开流纯空白先查线程错误，无详情才报缺少正文", async () => {
  for (const failure of [null, new CapyError("insufficient_quota", "quota")]) {
    const { stream, ctx, entry, log } = fixture([], { realtime: false });
    ctx.options.publicApi.streamThread = async function* () {
      yield { event: "assistant", data: JSON.stringify({ callId: "piece", text: "  " }) };
      yield { event: "done" };
    };
    ctx.chat.jamFailure = async () => { log.push("probe"); return failure; };
    const output = await Array.fromAsync(stream);
    assert.equal(output.at(-1).type, "error");
    if (failure) assert.equal(output.at(-1).error, failure);
    else assert.match(output.at(-1).error.message, /未收到最终答复/u);
    assert.equal(output.some(event => event.type === "done"), false);
    assert.equal(ctx.turn.completedNormally, false);
    assert.equal(entry.needsProbe, true);
    assert.deepEqual(log, failure
      ? ["create", "probe", "interrupt", "commit", "unlock"]
      : ["create", "probe", "commit", "unlock"]);
  }
});

test("公开流正文被丢弃后忽略改答，保留上游错误并立即关闭订阅", async () => {
  const { stream, ctx, entry, log } = fixture([done]);
  ctx.options.publicApi.streamThread = async function* () {
    try {
      yield { event: "assistant", data: JSON.stringify({ callId: "piece", text: "旧答" }) };
      yield { event: "turn", data: JSON.stringify({ phase: "end", outcome: "dropped" }) };
      yield { event: "transcript", data: JSON.stringify({ source: "assistant", text: "新答" }) };
      yield { event: "error", data: JSON.stringify({ code: "unauthorized", message: "expired" }) };
      throw new Error("不应在终态错误后继续读取");
    } finally {
      log.push("closed");
    }
  };
  const output = await Array.fromAsync(stream);
  assert.deepEqual(output.map(event => event.type), ["delta", "error"]);
  assert.equal(output[0].text, "旧答");
  assert.equal(output[1].error.kind, "session_expired");
  assert.equal(entry.needsProbe, true);
  assert.deepEqual(log, ["create", "closed", "interrupt", "commit", "unlock"]);
});

test("复用线程无首帧时只报错，不走公开流", async () => {
  const { stream, log } = fixture([], { reused: true });
  const result = await Array.fromAsync(stream);
  assert.equal(result.length, 1);
  assert.equal(result[0].error.kind, "upstream_unavailable");
  assert.deepEqual(log, ["send", "interrupt", "commit", "unlock"]);
});

test("复用线程普通订阅在客户端取消时唤醒未响应的 next 并非阻塞清理", async () => {
  const f = fixture([], { reused: true });
  const controller = new AbortController();
  let nextStarted;
  const started = new Promise(resolve => { nextStarted = resolve; });
  let returned = 0;
  let observedSignal;
  const iterator = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      nextStarted();
      return new Promise(() => {});
    },
    return() {
      returned++;
      return Promise.resolve({ done: true });
    },
  };
  f.ctx.run.signal = controller.signal;
  f.ctx.options.app.sendMessage = async () => ({ id: "receipt" });
  f.ctx.options.streamKeepaliveMs = 0;
  f.ctx.options.realtime = { stream({ signal }) { observedSignal = signal; return iterator; } };
  const pending = f.stream.next();
  let startedTimer;
  const startedResult = await Promise.race([
    started,
    new Promise(resolve => { startedTimer = setTimeout(() => resolve("timeout"), 100); }),
  ]);
  clearTimeout(startedTimer);
  assert.notEqual(startedResult, "timeout");
  controller.abort();
  const result = await Promise.race([
    pending.then(() => "resolved", error => error),
    new Promise(resolve => setTimeout(() => resolve("timeout"), 100)),
  ]);
  assert.notEqual(result, "timeout");
  assert.equal(result?.name, "AbortError");
  assert.equal(observedSignal.aborted, true);
  assert.equal(returned, 1);
});

for (const direct of [true, false]) {
  test((direct ? "held 事件" : "done 前补交") + "先退订并提交工具检查点，再解锁交付", async () => {
    const calls = [{ id: "local-call", name: "opaque_probe", arguments: "{}" }];
    const events = direct ? [{ type: "held_tool", calls }] : [done];
    const { stream, log, entry, context, ctx } = fixture(events, { bridge: true, choice: "required", queued: calls });
    ctx.reuse.declaredScope = "key";
    assert.deepEqual((await stream.next()).value, { type: "tool", calls });
    assert.deepEqual(log, ["register", "create", "close", "commit", "unlock"]);
    assert.equal(entry.heldTool, true);
    assert.equal(entry.toolRecovery.count, 1);
    assert.ok(context.offeredCallIds.has(calls[0].id));
    assert.ok(ctx.chat.offersByEntry.get(entry).ids.has(calls[0].id));
    await stream.return();
    assert.equal(log.length, 5);
  });
}

test("主轨 tool_choice=required 缺失时没有 done，关闭错误流后拆桥并解锁", async () => {
  const { stream, log } = fixture([text, done], { bridge: true, choice: "required" });
  assert.deepEqual((await stream.next()).value, text);
  const error = (await stream.next()).value.error;
  assert.equal(error.kind, "invalid_request");
  assert.match(error.message, /tool_choice=required/u);
  await stream.return();
  assert.deepEqual(log, ["register", "create", "interrupt", "close", "unregister", "commit", "unlock"]);
});

test("整批工具回填后流报错，交付错误前已在原锁内保存中断检查点", async () => {
  const error = new CapyError("upstream_unavailable", "offline");
  const { stream, ctx, log, entry } = fixture([{ type: "error", error }], { bridge: true, reused: true });
  const id = "returned-call";
  const result = { role: "tool", toolCallId: id, content: "ok" };
  const prefixHash = hashDigests(ctx.reuse.inputDigests());
  Object.assign(entry, {
    heldTool: true, sentCount: 1, prefixHash,
    toolRecovery: { count: 1, sentCount: 1, prefixHash, batchHash: hashDigests([id]), rootHash: hashDigests([""]) },
  });
  ctx.request.messages.push({ role: "assistant", toolCalls: [{ id, name: "opaque_probe", arguments: "{}" }] }, result);
  Object.assign(ctx.reuse, {
    declaredScope: "key", deltaMessages: [result], deliveredCallIds: new Set([id]), returnBatch: { results: [result] },
  });
  ctx.continuation = true;
  ctx.recheckReturn = () => log.push("recheck");
  const { pending } = ctx.track.toolBridgeHub.contextOf(entry.jamId);
  pending.set(id, { callId: id, jamId: entry.jamId, settled: false });
  ctx.track.toolBridgeHub.findByCallId = callId => pending.get(callId);
  ctx.track.toolBridgeHub.settle = (jam, callId) => {
    log.push("settle");
    return jam === entry.jamId && callId === id && pending.delete(callId);
  };
  assert.deepEqual((await stream.next()).value, { type: "error", error });
  assert.equal(entry.heldTool, false);
  assert.equal(entry.toolRecovery.interrupted.attempted, false);
  assert.deepEqual(log, ["register", "recheck", "settle", "interrupt", "close", "unregister", "commit", "unlock"]);
  await stream.return();
  assert.equal(log.length, 8);
});

// 真正走一遍 POST 结束、重订阅、工具结算、缓存 GET 和原锁内的回合收尾。
async function bufferedTurn(t, { count = 1, graceMs = 50, keepaliveMs = 0 } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { stream, ctx, entry, log } = fixture([], { bridge: true, reused: true });
  const hub = new ToolBridgeHub();
  const source = new EventQueue();
  const abort = new AbortController();
  const { jamId } = entry;
  ctx.run.signal = abort.signal;
  t.after(() => { abort.abort(); source.close(); hub.cancel(jamId); });
  ctx.options.realtime = { stream({ onSubscribed }) { onSubscribed(); return source; } };
  ctx.options.streamKeepaliveMs = keepaliveMs;
  if (graceMs !== null) ctx.options.unwrittenResultGraceMs = graceMs;
  ctx.options.toolBridge = ctx.track.toolBridgeHub = hub;
  hub.register(jamId, { clientTools: [tools[0].function] });
  const deps = { invocations: hub.invocations, toolBridge: hub };
  for (let i = 0; i < count; i++) {
    const { response } = await routeInvocation(deps, {
      method: "POST", path: "/v1/invocations?wait=0", headers: { "x-capy-thread": jamId }, root: ".",
      record: { invocationId: "inv-" + i, handler: "mcp_call", params: { name: "opaque_probe" } },
    });
    assert.deepEqual(response.payload, { status: "running" });
  }
  const calls = hub.flushHeld(jamId);
  assert.equal(calls.length, count);
  const ids = calls.map(call => call.id);
  const results = ids.map(toolCallId => ({ role: "tool", toolCallId, content: "ok" }));
  const prefixHash = hashDigests(ctx.reuse.inputDigests());
  Object.assign(entry, {
    heldTool: true, sentCount: 1, prefixHash,
    toolRecovery: { count, sentCount: 1, prefixHash, batchHash: hashDigests(ids.slice().sort()), rootHash: hashDigests([""]) },
  });
  ctx.request.messages.push({ role: "assistant", toolCalls: calls }, ...results);
  Object.assign(ctx.reuse, {
    declaredScope: "key", deltaMessages: results, deliveredCallIds: new Set(ids), returnBatch: { results },
  });
  ctx.continuation = true;
  ctx.recheckReturn = () => log.push("recheck");
  const get = async (index, respond) => {
    const { response } = await routeInvocation(deps, { method: "GET", path: "/v1/invocations/inv-" + index + "?wait=0", respond });
    assert.equal(response.payload.status, "succeeded");
  };
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  const first = stream.next();
  await new Promise(setImmediate);
  const cached = [...hub.invocations.results.values()];
  assert.equal(cached.length, count);
  assert.ok(cached.every(result => !result.delivered && result.listeners.size === 1));
  return { stream, entry, log, hub, source, cached, get, first, advance, abort };
}

test("全部缓存结果写回后立即解除看门狗，失败的 GET 和重复读取同一项不抵消其他项", async t => {
  const { stream, log, source, cached, get, first, advance } = await bufferedTurn(t, { count: 2 });
  await get(0, () => false);
  assert.equal(cached[0].delivered, false);
  await get(0);
  await get(0);
  assert.equal(cached[1].listeners.size, 1);
  await advance(49);
  await get(1);
  assert.ok(cached.every(result => result.delivered && result.listeners.size === 0));
  await advance(500);
  source.push(text);
  source.push(done);
  assert.deepEqual((await first).value, text);
  assert.deepEqual(await Array.fromAsync(stream), [done]);
  assert.deepEqual(log, ["register", "recheck", "commit", "unlock"]);
});

test("默认 30 秒内只有心跳和 usage 且剩余一项未写回，错误帧前完成中断、提交和解锁", async t => {
  const { stream, entry, log, hub, source, cached, get, first, advance } =
    await bufferedTurn(t, { count: 2, graceMs: null, keepaliveMs: 15_000 });
  await get(0);
  source.push({ type: "usage", usage: { inputTokens: 2 } });
  await advance(15_000);
  assert.equal((await first).value.type, "keepalive");
  const next = stream.next();
  await advance(14_999);
  assert.equal(cached[1].listeners.size, 1);
  await advance(1);
  const event = (await next).value;
  assert.equal(event.type, "error");
  assert.ok(event.error instanceof CapyError);
  assert.equal(event.error.kind, "upstream_unavailable");
  assert.equal(event.error.status, 409);
  assert.equal(event.error.retryable, false);
  assert.equal(event.error.hint, "");
  assert.match(event.error.message, /工具结果.*Capy 云端.*放弃等待.*文件或进程状态.*避免盲目重复执行/u);
  assert.equal(entry.heldTool, false);
  assert.equal(entry.toolRecovery.interrupted.attempted, false);
  assert.equal(cached[1].listeners.size, 0);
  assert.equal(hub.sessionOf(entry.jamId), null);
  assert.deepEqual(log, ["register", "recheck", "interrupt", "commit", "unlock"]);
  assert.equal((await stream.next()).done, true);
  await get(1);
  assert.equal(log.length, 5);
});

test("长工具回填后若队列只剩已断流且未交付的调用，流继续消费真实正文", async t => {
  const { stream, hub, entry, first, source, advance, get, log } = await bufferedTurn(t);
  await get(0);
  await advance(1);
  const held = hub.hold(entry.jamId, {
    invocationId: "queued", handler: "mcp_call", params: { name: "opaque_probe" }, respond: assert.fail,
  });
  const calls = hub.flushHeld(entry.jamId);
  held.detach();
  await advance(10_000);
  source.push({ type: "held_tool", calls });
  source.push(text);
  source.push(done);
  assert.deepEqual((await first).value, text);
  assert.deepEqual(await Array.fromAsync(stream), [done]);
  assert.equal(hub.invocations.terminalOf(entry.jamId, held.callId).settlementReason, "upstream_abandoned");
  assert.deepEqual(log, ["register", "recheck", "commit", "unlock"]);
});

test("自定义宽限期到期时即使未启用心跳也能唤醒静默队列", async t => {
  const { stream, cached, first, advance } = await bufferedTurn(t, { graceMs: 25 });
  await advance(24);
  assert.equal(cached[0].listeners.size, 1);
  await advance(1);
  assert.equal(cached[0].listeners.size, 0);
  assert.equal((await first).value.error.kind, "upstream_unavailable");
  assert.equal((await stream.next()).done, true);
});

for (const progress of [
  text, { type: "final", text: "ok" }, { type: "reasoning", text: "thinking" },
  { type: "held_tool", calls: [] }, { type: "native_tool", name: "read" }, { type: "compact" },
]) {
  test("缓存未取走时 " + progress.type + " 解除看门狗，继续正常消费", async t => {
    const { stream, source, log, cached, first, advance } = await bufferedTurn(t);
    source.push(progress);
    await advance(1);
    assert.equal(cached[0].listeners.size, 0);
    await advance(100);
    source.push(text);
    source.push(done);
    const output = [(await first).value, ...await Array.fromAsync(stream)];
    assert.deepEqual(output, ["delta", "final", "reasoning"].includes(progress.type) ? [progress, text, done] : [text, done]);
    assert.equal(log.includes("interrupt"), false);
  });
}

test("超时事件入队后、消费前 GET 取走全部结果，忽略过期事件并正常完成", async t => {
  const { stream, entry, hub, source, get, first, advance, log } =
    await bufferedTurn(t, { count: 2, keepaliveMs: 10 });
  const push = t.mock.method(hub.sessionOf(entry.jamId), "push");
  await advance(10);
  assert.equal((await first).value.type, "keepalive");
  await get(0);
  await advance(40);
  assert.equal(push.mock.calls[0].arguments[0].type, "unwritten_result_timeout");
  await get(1);
  source.push(text);
  source.push(done);
  const output = await Array.fromAsync(stream);
  assert.deepEqual(output.filter(e => e.type !== "keepalive"), [text, done]);
  assert.deepEqual(log, ["register", "recheck", "commit", "unlock"]);
});

test("心跳处暂停消费时，先入队的进展优先于宽限期到期事件", async t => {
  const { stream, source, first, advance } = await bufferedTurn(t, { keepaliveMs: 10 });
  await advance(10);
  assert.equal((await first).value.type, "keepalive");
  source.push(text);
  await advance(1);
  await advance(50);
  source.push(done);
  const output = await Array.fromAsync(stream);
  assert.deepEqual(output.filter(e => e.type !== "keepalive"), [text, done]);
});

test("宽限期内主动取消解除监听并仅清理一次", async t => {
  const { stream, log, hub, cached, first, advance, abort } = await bufferedTurn(t);
  const stopped = assert.rejects(first, { name: "AbortError" });
  abort.abort();
  await stopped;
  assert.equal(cached[0].listeners.size, 0);
  await advance(200);
  assert.equal(hub.sessions.size, 0);
  assert.equal((await stream.next()).done, true);
  assert.deepEqual(log, ["register", "recheck", "interrupt", "commit", "unlock"]);
});

test("主轨桥接通知不计数，其他通知第六次熔断且只中断一次", async () => {
  const notifications = Array.from({ length: 7 }, () => ({ type: "native_tool", name: "read" }));
  const waits = Array.from({ length: 6 }, () => ({ type: "native_tool", name: "wait" }));
  const { stream, log } = fixture([...notifications, ...waits, done], { bridge: true });
  const [event] = await Array.fromAsync(stream);
  assert.ok(event.error instanceof CapyError);
  assert.match(event.error.message, /累计 6 次.*上限 5 次.*wait/u);
  assert.deepEqual(log, ["register", "create", "interrupt", "close", "unregister", "commit", "unlock"]);
});
