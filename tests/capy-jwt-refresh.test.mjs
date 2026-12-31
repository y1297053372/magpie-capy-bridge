import test from "node:test";
import assert from "node:assert/strict";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry } from "../src/capy/application/conversation.mjs";
import { createJwtCache } from "../src/capy/application/thread-ops.mjs";
import { cleanupOwnedJam } from "../src/capy/application/thread-state.mjs";
import { WorkspaceResolver } from "../src/capy/application/workspace-target.mjs";
import { createUsageEnricher } from "../src/capy/adapters/host/http-gateway.mjs";
import { accountKey } from "../src/capy/domain/account.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

const session = { uid: "tester", orgId: "org", clientId: "client", clerk: { sessionId: "demo" } };
const expired = () => new CapyError("session_expired", "expired");
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const sample = payload => [encode({ alg: "none" }), encode(payload), ""].join(".");

test("JWT 按 exp 提前 20 秒过期，TTL 仍是上限，余量不足不落缓存", async () => {
  let now = 100_000;
  const tickets = [sample({ exp: 125 }), sample({ exp: 300 }), sample({ exp: 160 }), sample({ exp: 120 })];
  const cache = createJwtCache({ app: { sessionJwt: async () => tickets.shift() }, clock: { now: () => now } });
  const read = () => cache.sessionJwt(session);
  const first = await read();
  now = 104_999;
  assert.equal(await read(), first);
  now++;
  const second = await read();
  assert.notEqual(second, first);
  now = 139_999;
  assert.equal(await read(), second);
  now++;
  await read();
  assert.equal(cache.jwtCache.size, 0);
  await read();
  assert.equal(cache.jwtCache.size, 0);
  assert.equal(tickets.length, 0);
});

test("无有效数字 exp 的票尊重自定义 TTL", async () => {
  for (const ticket of ["jwt-1", "a.%%.b", sample({}), sample({ exp: "1" }), sample({ exp: 1 }).slice(0, -1)]) {
    let now = 0, reads = 0;
    const { sessionJwt } = createJwtCache({
      app: { async sessionJwt() { reads++; return ticket; } }, clock: { now: () => now }, ttlMs: 60_000,
    });
    await sessionJwt(session);
    now = 59_999;
    await sessionJwt(session);
    assert.equal(reads, 1);
    now++;
    await sessionJwt(session);
    assert.equal(reads, 2);
  }
});

test("强刷跳过旧的普通换票，只合并同期强刷，迟到的结果和失效通知不覆盖新票", async () => {
  let release, calls = 0;
  const cache = createJwtCache({
    app: { sessionJwt: async () => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : "jwt-" + calls },
    clock: { now: () => 0 },
  });
  const old = cache.sessionJwt(session);
  const force = () => cache.sessionJwt(session, undefined, { forceRefresh: true });
  const fresh = Promise.all([force(), force(), cache.sessionJwt(session)]);
  release("jwt-1");
  await old;
  assert.deepEqual(await fresh, ["jwt-2", "jwt-2", "jwt-2"]);
  cache.invalidate(session, "jwt-1");
  assert.equal(await cache.sessionJwt(session), "jwt-2");
  assert.equal(cache.jwtInflight.size, 0);
  cache.invalidate(session);
  assert.equal(await cache.sessionJwt(session), "jwt-3");
});

test("并发 401 只发起一次强刷，每个业务请求只补发一次", async () => {
  let reads = 0;
  const cache = createJwtCache({
    app: { sessionJwt: async () => "jwt-" + ++reads }, clock: { now: () => 1 },
  });
  await cache.sessionJwt(session);
  const requests = [[], [], []];
  await Promise.all(requests.map(log => cache.withFreshJwt(session, undefined, async jwt => {
    log.push(jwt);
    if (jwt === "jwt-1") throw expired();
  })));
  assert.equal(reads, 2);
  for (const log of requests) assert.deepEqual(log, ["jwt-1", "jwt-2"]);
});

test("超过 TTL 的强刷尚未完成时，下一次强刷不等待旧结果", async () => {
  let now = 0, release, reads = 0;
  const cache = createJwtCache({
    clock: { now: () => now }, ttlMs: 5,
    app: { sessionJwt: async () => ++reads === 1 ? new Promise(resolve => { release = resolve; }) : "current" },
  });
  const force = () => cache.sessionJwt(session, undefined, { forceRefresh: true });
  const old = force();
  now = 5;
  const next = force();
  release("late");
  await old;
  assert.equal(await next, "current");
  assert.equal(await cache.sessionJwt(session), "current");
  assert.equal(reads, 2);
});

for (const scenario of ["initial", "refresh", "twice", "aborted", "other", "lookalike"]) {
  test("换票只重试一次且保留原始错误 " + scenario, async () => {
    const controller = new AbortController();
    const failure = scenario === "other" ? new CapyError("upstream_unavailable", "offline")
      : scenario === "lookalike" ? Object.assign(new Error(), { kind: "session_expired" }) : expired();
    let reads = 0, requests = 0;
    const { withFreshJwt } = createJwtCache({
      app: { async sessionJwt() {
        reads++;
        if (scenario === "initial" || (scenario === "refresh" && reads === 2)) throw failure;
        return "jwt-" + reads;
      } },
      clock: { now: () => 1 },
    });
    await assert.rejects(withFreshJwt(session, controller.signal, async () => {
      requests++;
      if (scenario === "aborted") controller.abort();
      if (["refresh", "twice"].includes(scenario) && requests === 1) throw expired();
      throw failure;
    }), error => error === failure);
    assert.equal(reads, ["refresh", "twice"].includes(scenario) ? 2 : 1);
    assert.equal(requests, scenario === "initial" ? 0 : scenario === "twice" ? 2 : 1);
  });
}

// 从真实 stream 建立复用映射。让指定接口首次请求在代理处耗时并收到鉴权拒绝。
function fixture() {
  let now = 100_000, id = 0, reads = 0;
  const clock = { now: () => now };
  const tokens = [];
  const app = {
    async sessionJwt() { return "jwt-" + ++reads; },
    async createJam(jwt, org, input) { return { id: input.jamId, primaryMachine: { kind: "device" }, ask: null }; },
    async getJam(jwt, org, jamId) { return { id: jamId, status: "idle", ask: null }; },
    async getThreadAd() { return {}; },
    async getContextUsage() { return { usedTokens: 12 }; },
    async sendMessage() {},
    async interruptJam() {},
    async deleteJams() {},
  };
  const realtime = { async *stream({ token, refreshToken }) {
    tokens.push(token);
    if (realtime.refresh) tokens.push(await refreshToken());
    yield { type: "delta", text: "ok" };
    yield { type: "done" };
  } };
  const conversations = new ConversationRegistry(clock);
  const chat = new ChatUseCase({
    app, clock, conversations, realtime, ids: { ulid: () => String(++id), uuid: () => String(++id) },
    device: { ensure: async () => ({ id: "device" }) },
  });
  const first = { role: "user", content: "first" };
  const request = { model: "test-ads", messages: [first] };
  const turn = (extra = {}, messages = [first]) => Array.fromAsync(chat.stream(session,
    { ...request, messages }, { conversationKey: "key", ...extra }));
  const follow = () => turn({}, [first, { role: "assistant", content: "ok" }, { role: "user", content: "next" }]);
  function denyOnce(name, api = app) {
    const original = api[name], calls = [];
    api[name] = async (...args) => {
      calls.push(args);
      if (calls.length === 1) {
        now += 20_000;
        throw expired();
      }
      return original.apply(api, args);
    };
    return calls;
  }
  return { chat, app, realtime, conversations, tokens, turn, follow, request, denyOnce, reads: () => reads,
    advance: ms => { now += ms; } };
}

for (const method of ["getJam", "getThreadAd", "sendMessage", "getContextUsage"]) {
  test("复用线程 " + method + " 首次 401 后换票，保留同一投递和线程", async () => {
    const f = fixture();
    await f.turn();
    const entry = f.conversations.get("key");
    entry.needsProbe = method === "getJam";
    if (method === "getContextUsage") f.chat.options.contextWarnTokens = 100;
    const calls = f.denyOnce(method);
    assert.equal((await f.follow()).at(-1).type, "done");
    assert.deepEqual(calls.map(args => args[0]), ["jwt-1", "jwt-2"]);
    assert.deepEqual(calls[0].slice(1), calls[1].slice(1));
    assert.equal(f.reads(), 2);
    assert.equal(f.tokens.at(-1), "jwt-2");
    assert.equal(f.conversations.get("key"), entry);
  });
}

test("慢广告预检成功但缓存已到期，发送和订阅都使用新票", async () => {
  const f = fixture();
  await f.turn();
  const seen = [];
  f.app.getThreadAd = async jwt => { seen.push(jwt); f.advance(20_000); };
  f.app.sendMessage = async jwt => { seen.push(jwt); };
  f.advance(16_000);
  await f.follow();
  assert.deepEqual(seen, ["jwt-1", "jwt-2"]);
  assert.equal(f.tokens.at(-1), "jwt-2");
  assert.equal(f.reads(), 2);
});

test("预检换票仍失败时原样抛错，不再发送消息", async () => {
  const f = fixture();
  await f.turn();
  const failure = expired();
  let sent = 0;
  f.app.getThreadAd = async () => { throw failure; };
  f.app.sendMessage = async () => { sent++; };
  await assert.rejects(f.follow(), error => error === failure);
  assert.deepEqual([f.reads(), sent], [2, 0]);
});

test("resolveTarget 的实际工作区查询遇到 401 不缓存空结果，重试后沿用新票", async () => {
  const f = fixture();
  f.app.listProjects = async () => [{ id: "project" }];
  const resolver = f.chat.options.workspaceResolver = new WorkspaceResolver({ app: f.app, clock: f.chat.options.clock });
  const calls = f.denyOnce("listProjects");
  await f.turn({ workDir: "demo" });
  assert.deepEqual(calls.map(args => args[0]), ["jwt-1", "jwt-2"]);
  assert.equal(resolver.cache.get(accountKey(session)).projects[0].id, "project");
  assert.deepEqual(f.tokens, ["jwt-2"]);
});

for (const summary of [false, true]) {
  const name = summary ? "摘要" : "普通";
  const stream = f => summary
    ? Array.fromAsync(f.chat.streamCompactionSummary(session, f.request, {}, false, "test"))
    : f.turn();
  test(name + "线程创建和详情查询分别只重试鉴权失败的请求，保留幂等键", async () => {
    const f = fixture();
    f.app.createJam = async (jwt, org, input) => ({ id: input.jamId, primaryMachine: { kind: "device" } });
    const creates = f.denyOnce("createJam");
    const queries = f.denyOnce("getJam");
    assert.equal((await stream(f)).at(-1).type, "done");
    assert.deepEqual(creates.map(args => args[0]), ["jwt-1", "jwt-2"]);
    assert.deepEqual(creates[0].slice(1), creates[1].slice(1));
    assert.ok(creates[0][2].clientKey);
    assert.deepEqual(queries.map(args => args[0]), ["jwt-2", "jwt-3"]);
    assert.equal(f.reads(), 3);
  });
  test(name + "实时流 refreshToken 强刷尚未到期的缓存", async () => {
    const f = fixture();
    f.realtime.refresh = true;
    await stream(f);
    assert.deepEqual(f.tokens, ["jwt-1", "jwt-2"]);
    assert.equal(await f.chat.sessionJwt(session), "jwt-2");
    assert.equal(f.reads(), 2);
  });
}

test("无 401 的普通回合与复用只换一次票，网关补齐用量时可单独刷新", async () => {
  const f = fixture();
  await f.turn();
  await f.follow();
  assert.equal(f.reads(), 1);
  const calls = f.denyOnce("getContextUsage");
  const { enrichUsage, usageState } = createUsageEnricher({
    run: {}, session, getThreadId: () => "jam", promptTokens: 3, chat: f.chat, app: f.app,
  });
  await enrichUsage("done");
  assert.deepEqual(calls.map(args => args[0]), ["jwt-1", "jwt-2"]);
  assert.equal(usageState.promptTokensOverride, 12);
});

test("取消中断和超时中断均可独立换票", async () => {
  const f = fixture();
  const cancel = f.denyOnce("interruptJam");
  await f.chat.cancel(session, "jam");
  assert.deepEqual(cancel.map(args => args[0]), ["jwt-1", "jwt-2"]);
  const timeout = f.denyOnce("interruptJam");
  await f.chat.interruptJamForTimeout(session, "jam");
  assert.deepEqual(timeout.map(args => args[0]), ["jwt-2", "jwt-3"]);
});

test("jamFailure 详情与错误事件各自换票，保留真实的线程失败分类", async () => {
  const f = fixture();
  f.realtime.stream = async function* () { yield { type: "failed" }; };
  f.app.getJam = async () => ({ status: "failed" });
  f.app.getJamEvents = async () => [{ kind: "error", payload: { code: "credits", message: "quota" } }];
  const details = f.denyOnce("getJam");
  const events = f.denyOnce("getJamEvents");
  const result = await f.turn();
  assert.equal(result.at(-1).error.kind, "insufficient_quota");
  assert.deepEqual(details.map(args => args[0]), ["jwt-1", "jwt-2"]);
  assert.deepEqual(events.map(args => args[0]), ["jwt-2", "jwt-3"]);
  assert.equal(f.reads(), 3);
});

test("摘要流失败时清理独立换票，不遮盖流错误", async () => {
  const f = fixture();
  const error = new Error("stream interrupted");
  f.realtime.stream = async function* () { yield { type: "error", error }; };
  const calls = f.denyOnce("interruptJam");
  await assert.rejects(Array.fromAsync(f.chat.streamCompactionSummary(session, f.request, {}, false, "test")),
    cause => cause === error);
  assert.deepEqual(calls.map(args => args[0]), ["jwt-1", "jwt-2"]);
});

test("延迟清理换票后复核归属，线程重新被引用时不重试删除", async () => {
  const f = fixture();
  let referenced = false, deletes = 0;
  f.app.deleteJams = async () => { deletes++; referenced = true; throw expired(); };
  const removed = await cleanupOwnedJam({ jamId: "jam", orgId: session.orgId, accountKey: accountKey(session) }, {
    sessionFor: () => session, conversations: { hasJam: () => referenced },
    toolBridge: { hasPending: () => false, contextOf: () => null, sessionOf: () => null },
    chat: f.chat, app: f.app, signal: new AbortController().signal,
  });
  assert.deepEqual([removed, deletes, f.reads()], [false, 1, 2]);
});
