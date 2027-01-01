import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isDeepStrictEqual as same } from "node:util";
import { _internal } from "../index.mjs";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import {
  ConversationRegistry, hashMessages, messageDigestsOf, replyDigest,
} from "../src/capy/application/conversation.mjs";
import { declaredHistory } from "../src/capy/application/turn-history.mjs";
import { encodeChatStream, parseChatRequest } from "../src/capy/protocol/openai.mjs";
import { buildPrompt } from "../src/capy/domain/chat.mjs";
import { compareBranch, createCommitProbe, observeSummary } from "./experiments/dsh-compaction/evidence.mjs";
import { compactHeader, readPacket, sdkPacket } from "./experiments/dsh-compaction/inbox.mjs";
import { createCompactionRelay } from "./experiments/dsh-compaction/relay.mjs";
import { createReplayClient } from "./experiments/dsh-compaction/trial.mjs";
import { replayTurns } from "./experiments/dsh-compaction/loop.mjs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// 可选离线回放。只从指定的 DSH 安装目录加载库，输入、计量与回复均为合成数据。
// 不启动 DSH 宿主，不读配置、账号或会话。SDK 的 fetch 只在内存接收请求并返回合成 SSE。
const root = process.argv[2];
if (!root) throw new Error("请传入 DSH 的 resources/app/dsh 目录");
globalThis.fetch = async () => { throw new Error("离线回放禁止网络访问"); };
const load = name => import(pathToFileURL(resolve(root, "node_modules", "@deepseek-ai", name, "lib", "index.js")));
const { BasicCompactionEngine } = await load("dsh-compaction-basic");
const { apply: registerCompact } = await load("dsh-command-compact");
const { CommandRuntime } = await load("dsh-commands");
const { PiAiAdapter } = await load("dsh-llm-pi-ai");
const pi = name => import(pathToFileURL(resolve(root, "node_modules/@earendil-works/pi-ai/dist", name)));
const { openAICompletionsApi } = await pi("api/openai-completions.lazy.js");
const { createModels } = await pi("models.js");
const target = { provider: "offline", model: "local-model" };
const contextWindow = 32000;
const model = { id: target.model, name: target.model, provider: target.provider, baseUrl: "https://example.invalid",
  input: ["text"], api: "openai-completions", reasoning: false, contextWindow, maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
// 和 DSH 一样经 Models 层把 systemPrompt 和工具折入首条消息，不能直调底层协议。
const models = createModels({ authContext: {} });
models.setProvider({
  ...openAICompletionsApi(), id: target.provider, name: target.provider,
  getModels: () => [model, { ...model, id: "summary-model" }],
  // SDK 要求非空参数。每次随机生成，不读取、转发或打印认证信息。
  auth: { apiKey: { resolve: async () => ({ auth: { apiKey: randomUUID() }, source: "offline" }) } },
});
const blocks = text => [{ type: "text", text }];
const oldMarker = "beginning-of-history";
const fact = "retained-fact";
const estimateMessage = message => Math.ceil(JSON.stringify(message.content).length / 4);

const route = "/chat/completions";

function countBridgeCalls(hub) {
  const counts = { deliveries: 0, settlements: 0 };
  const settle = hub.settle.bind(hub), deliver = hub.callsForDelivery.bind(hub);
  hub.settle = (...args) => { counts.settlements++; return settle(...args); };
  hub.callsForDelivery = (...args) => {
    const calls = deliver(...args);
    counts.deliveries += calls.length;
    return calls;
  };
  return counts;
}

// 只在本次合成实例拦取引擎的 Promise，对照调用方真正交给下一层的结果。
// 此处能取得 Promise 不表示 DSH 对第三方插件提供了相同的回调。
async function trigger(engine, ctx, agent, mode, signal, probe) {
  let operation;
  if (mode === "manual") {
    const commands = new Map();
    registerCompact({
      effect: setup => Array.from(setup()),
      commands: { register(definition) { commands.set(definition.name, { definition }); } },
      compaction: { compactNow: (...args) => operation = engine.compactNow(...args) },
    });
    // 命令表和实例标识仅存于内存。由本机命令运行时生成配对编号、派发和写入完成事件。
    const runtime = Object.assign(Object.create(CommandRuntime.prototype), {
      commandSeq: 0, instanceToken: randomUUID(), layers: { merge: () => commands },
    });
    const execution = await runtime.execute(agent, "/compact", [], signal).catch(error => {
      if (!signal.aborted || error !== signal.reason) throw error;
    });
    assert.ok(operation);
    const result = await operation.catch(() => undefined);
    if (!signal.aborted) {
      assert.equal(execution.result.kind, result === undefined ? "error" : "success");
      assert.equal(execution.result.sourceEventSeq, result?.summarySeq);
      if (result) assert.equal(result.sourceCommandId, execution.commandId);
    }
  } else if (mode === "owned-pressure") {
    // 独立对照组不注册内置 pre-step，确保同一轮只有一个压力入口。
    return probe.pressure(engine, agent, signal);
  } else {
    let preStep;
    ctx.on = (name, handler) => { if (name === "agent/pre-step") preStep = handler; };
    const compact = engine.compactIfNeeded.bind(engine);
    engine.compactIfNeeded = (...args) => operation = compact(...args);
    engine._registerAutomaticCompaction();
    const next = {};
    const returned = await preStep({ agent, signal, modelSelection: target }, () => next);
    // 压力复测失败也继续 next()，不能把继续推理解释为提交成功。
    assert.ok(operation && returned === next);
  }
  return operation;
}

// 这里没有运行 Magpie。分别观察 SDK 出口和只转发指定字段时插件的解析结果。
function observeRequest(input, init, request, transaction) {
  const headers = new Headers(init.headers);
  const body = JSON.parse(init.body);
  assert.equal(new URL(input).href, model.baseUrl + route);
  const visible = _internal.conversationOf(null, { headers }, route);
  // 只复制用于会话识别的字段。剔除用途头前后，插件现有会话路由必须一致。
  const filtered = new Headers();
  for (const name of ["user-agent", "originator", "x-session-id"])
    if (headers.has(name)) filtered.set(name, headers.get(name));
  assert.ok(same(visible, _internal.conversationOf(null, { headers: filtered }, route)));
  const packet = sdkPacket(headers, body);
  const wire = readPacket(packet, target.model);
  assert.equal(wire.compact, _internal.requestHeader(null, { headers }, compactHeader) === "1");
  return {
    ...wire, request, packet, session: visible.sessionId === request.sessionId || parseChatRequest(body).conversationId === request.sessionId,
    transaction: Boolean(transaction && (init.body.includes(transaction) || [...headers.values()].some(value => value.includes(transaction)))),
    purpose: Object.hasOwn(body, "purpose") || Object.hasOwn(body.metadata ?? {}, "purpose"),
  };
}

async function replay(mode, marked, { retain = false, fault, otherModel = false, askAfter = false, empty = false,
  repeat = false, failure, scenario } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const session = {
    id: "offline-conversation", surface, get seq() { return events.length; },
    eventAt: seq => events[seq], requestHeader: () => ({ config: target, tools: [] }),
    requestContext: () => ({ contextWindow }), toolHistory: () => [],
    deriveEventMessage: e => e.type === "assistant/message" ? e.data.message : e.data,
    append(type, data, options = {}) {
      const event = { type, data, seq: events.length, ...options };
      events.push(event);
      if (options.surfaceOp && options.surfaceOp !== "append") {
        const { op, startSeq, endSeq } = options.surfaceOp;
        assert.equal(op, "replace");
        const start = surface.nodes.indexOf(startSeq);
        const end = surface.nodes.indexOf(endSeq);
        assert.ok(start >= 0 && end >= start);
        surface.nodes.splice(start, end - start + 1, event.seq);
        surface.replaceGeneration++;
      } else if (type.endsWith("/message")) surface.nodes.push(event.seq);
      return event;
    },
  };
  session.append("system/message", { role: "system", content: blocks("current-rules") });
  for (let i = 0; i < (empty ? 0 : 10); i++) {
    session.append("user/message", { role: "user", content: blocks((i === 0 ? oldMarker : "") + "old-segment-".repeat(900) + i), source: { kind: "user" } });
    session.append("assistant/message", { message: { role: "assistant", source: { kind: "model", ...target }, content: blocks(i === 0 ? fact : "ok") } });
  }
  const history = () => surface.nodes.map(seq => session.deriveEventMessage(events[seq]));
  const question = { role: "user", content: blocks("new-question"), source: { kind: "user" } };
  const ask = () => session.append("user/message", question, { surfaceOp: "append" });
  const prior = history();
  if (!scenario && mode !== "manual") session.append("turn/start", { turn: 2 });
  if (!scenario && !askAfter) ask();
  const measure = () => {
    const nodes = surface.nodes.map(seq => {
      const tokens = estimateMessage(session.deriveEventMessage(events[seq]));
      return { seq, tokens, heuristicTokens: tokens };
    });
    const totalTokens = fault === "over_threshold" && surface.replaceGeneration
      ? contextWindow : nodes.reduce((sum, n) => sum + n.tokens, 0);
    return { nodes, totalTokens, surfaceTokens: totalTokens };
  };
  const agent = { session, options: target, model: { current: () => target }, runMaintenance: fn => fn(new AbortController().signal) };
  const captures = [];
  // 无实验头组仍用进程内对照，不给接收端造会话。带头组从原轮开始走独占 IPC。
  const probe = marked ? relay : createCommitProbe();
  // 每组从空的临时目录建立版本 1 快照，不使用插件的状态路径。
  const store = new FileConversationStore({ dir: mkdtempSync(resolve(scratch, "run-")) });
  let registry = new ConversationRegistry({ store });
  let client = createReplayClient(registry);
  let ordinaryId, nextAttempt, second = false;
  const laterMarker = "beginning-of-new-history";
  let summaries = 0;
  const trial = {
    hub: client.hub, responseId: "short", probe(id) {
      const detail = client.probe(id);
      if (failure === "before") detail.status = "running";
      return detail;
    },
    summarize({ model, messages }) {
      assert.equal(model, otherModel ? "summary-model" : target.model);
      assert.ok(JSON.stringify(messages).includes(second ? laterMarker : oldMarker));
      if (second) assert.ok(!JSON.stringify(messages).includes(oldMarker));
      summaries++;
      return { text: fact, finishReason: fault === "truncate" ? "length" : "stop" };
    },
    create(input) {
      const created = { ...client.create(input), events: [
        { type: "delta", text: "short-answer" }, { type: "done", finishReason: "stop" },
      ] };
      if (failure === "create") throw new Error("offline creation result lost");
      if (failure === "stream") created.events.pop();
      if (failure === "save") store.commit = () => { throw new Error("offline binding failure"); };
      return created;
    },
  };
  let verify, correlate, transfer, output, flushes = 0;
  const abort = new AbortController();
  const stream = options => {
    let capture;
    const adapter = new PiAiAdapter({ resolveApiKey: () => undefined, prepareHeaders(request, headers) {
      capture = { purpose: request.purpose, sameSession: request.sessionId === session.id };
      captures.push(capture);
      if (marked) {
        headers.set("x-session-id", request.sessionId);
        if (request.purpose === "compaction") headers.set(compactHeader, "1");
      }
      return headers;
    } });
    const snapshot = {
      profiles: new Map([[target.provider, { modelErrors: new Map(), streamIdleTimeoutMs: 5000 }]]),
      models: {
        getModel: (provider, id) => models.getModel(provider, id),
        streamSimple(selected, context, sdkOptions) {
          capture.compactHeader = Object.keys(sdkOptions.headers).some(h => /compact|purpose/i.test(h));
          capture.purposeField = Object.hasOwn(sdkOptions, "purpose");
          capture.hasReplacement = JSON.stringify(context).includes("<compacted-summary>");
          capture.sameSession &&= sdkOptions.sessionId === session.id;
          capture.hasOld = JSON.stringify(context).includes(oldMarker);
          return models.streamSimple(selected, context, { ...sdkOptions, fetch: async (input, init) => {
            assert.ok(!capture.wire);
            const start = events.findLast(e => e.type === "compaction/start");
            capture.wire = observeRequest(input, init, options, start?.data.compactionId);
            let generated;
            if (!start || ordinaryId) {
              const { key, messages, model } = capture.wire;
              const events = await client.turn(key, { messages, model }, ordinaryId ?? "original");
              assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
              assert.equal(events[1].finishReason, "stop");
              generated = { text: events[0].text, finishReason: "stop" };
            } else if (transfer) {
              if (capture.purpose === "compaction") {
                const opened = await transfer.open(capture.wire);
                assert.ok(opened.opened && opened.generated);
                generated = opened.generated;
                assert.ok(!registry.get(scope).busy && registry.getResponse(second ? "latest" : "original") === registry.get(scope));
                assert.equal(client.creates.length, second ? 0 : 1);
                assert.equal(client.sends.length, 0);
              } else {
                capture.checked = nextAttempt ? await nextAttempt(capture.wire)
                  : await transfer.finish({ current: session, output, next: options, follow: capture.wire });
                if (capture.checked.committed === "text") generated = { text: capture.checked.text, finishReason: "stop" };
                else if (scenario) return Response.json({ error: { message: "offline failure" } }, { status: 400 });
              }
            }
            // 无实验头、未确认及同文来源对照只需让 SDK 读完流，不向模拟主线程投递。
            generated ??= { text: capture.purpose === "compaction" ? fact : "ok", finishReason: "stop" };
            async function* reply() {
              yield { type: "delta", text: generated.text };
              if (capture.purpose === "compaction" && fault === "cancel") abort.abort();
              yield { type: "done", finishReason: generated.finishReason };
            }
            return encodeChatStream(reply(), { id: "offline", model: selected.id, created: 1 });
          } });
        },
      },
    };
    return adapter.streamWithSnapshot(options, snapshot);
  };
  async function* observeOutput(chunks) {
    const completed = [];
    for await (const chunk of chunks) {
      if (chunk.type === "block-end") completed.push(structuredClone(chunk.block));
      if (chunk.type === "finish" && chunk.reason.kind === "stop") output = completed;
      yield chunk;
    }
  }
  const ctx = {
    tokenMeter: { measure, estimateMessage },
    sessions: { async flush() {
      flushes++;
      if (fault === "flush") throw new Error("offline flush failure");
    } },
    get: () => undefined, waterfall: () => false, logger: { info() {}, warn() {} },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow } }),
      stream(options) {
        if (options.purpose === "compaction") {
          assert.ok(!verify);
          verify = observeSummary(session, options);
          const observer = probe.observe(session, options, { registry, source, scope }, marked ? trial : undefined);
          if (marked) transfer = observer;
          correlate = marked ? transfer.finish : observer;
          return observeOutput(stream(options));
        }
        return stream(options);
      } } };
  // 跳过服务注册和真实存储，仅注入本次回放的上下文与模型策略。
  const engine = Object.create(BasicCompactionEngine.prototype, { ctx: { value: ctx } });
  Object.assign(engine, { pressureFailures: new WeakMap(), answeredRoute: { stateOf: () => null },
    config: { summaryToolResultLimits: { thresholdChars: 3000, headChars: 1000, tailChars: 1000 }, modelPolicies: [],
      retainTail: retain, retainTokens: retain ? 2000 : 0, thresholdRatio: 0.8, headroomTokens: 4096,
      maxTokens: 2048, minSummaryTokens: 128, quoteRatio: 0.05, quoteTokens: mode === "manual" ? 1024 : 0, maxPressureFailures: 1,
      maxSummaryOmissions: 0, summarizationProvider: otherModel ? target.provider : "", summarizationModel: otherModel ? "summary-model" : "" } });
  const { signal } = abort;
  const compact = () => trigger(engine, ctx, agent, mode, signal, probe);
  if (empty) {
    assert.equal(await compact(), null);
    const run = events.at(-2), done = events.at(-1);
    assert.equal(run.type, "command/run");
    assert.equal(done.type, "command/done");
    assert.equal(done.data.commandId, run.data.commandId);
    assert.equal(done.data.kind, "success");
    assert.equal(done.data.sourceEventSeq, undefined);
    assert.equal(surface.replaceGeneration, 0);
    assert.equal(captures.length, 0);
    assert.equal(correlate, undefined);
    assert.equal(transfer, undefined);
    console.log(JSON.stringify({ mode, empty, ipc: false, accepted: false, reason: "no_summary" }));
    return;
  }
  // 先取压缩前最后一次真正送入 SDK 的合成输入。结尾的 assistant 是该轮答复，不属于已发前缀。
  const mainRequest = messages => ({ ...target, sessionId: session.id, messages, toolHistory: [] });
  for await (const _ of observeOutput(ctx.llm.stream(mainRequest(prior.slice(0, -1))))) {}
  const previous = captures.shift().wire;
  const priorReply = { role: "assistant", content: output };
  output = undefined;
  assert.ok(same(priorReply.content, prior.at(-1).content));
  const scope = previous.key;
  let source = { ...registry.get(scope) };
  assert.ok(source.jamId && source.replyHash === replyDigest(priorReply)
    && source.prefixHash === hashMessages(previous.messages) && source.sentCount === previous.messages.length);
  // 直接读取引擎结果的对照组保留原轮快照，不能借用已经提交的短线程。
  const baseline = new ConversationRegistry();
  baseline.bind(scope, { ...source });
  const verifyTrial = committed => {
    assert.equal(summaries, Number(marked));
    assert.equal(client.probes.length, Number(committed));
    assert.equal(client.creates.length, 1 + Number(committed));
    assert.ok(client.creates[0].message.includes(oldMarker));
    const originalSends = client.sends.filter(s => s.jamId === source.jamId).length;
    assert.equal(originalSends, 0);
    assert.equal(client.sends.length, Number(committed));
    assert.equal(registry.getResponse("original") === undefined, committed);
    const attempts = readdirSync(store.dir).filter(name => name.endsWith(".attempt")).length;
    assert.equal(attempts, Number(committed));
    const loaded = new ConversationRegistry({ store: new FileConversationStore({ dir: store.dir }) });
    assert.equal(loaded.getResponse("original") === undefined, committed);
    assert.equal(loaded.getResponse("short") === undefined, !committed);
    assert.equal(loaded.getResponse("later") === undefined, !committed);
    assert.ok(loaded.getResponse(committed ? "short" : "original")?.jamId === client.creates.at(-1).jamId);
    if (committed) assert.ok(loaded.getResponse("later") === loaded.getResponse("short"));
    if (!committed) {
      assert.ok(same(registry.get(scope), source) && registry.getResponse("original") === registry.get(scope));
      assert.equal(registry.getResponse("short"), undefined);
    }
    return { summaries, originalSends, candidates: client.creates.length - 1, attempts, followUps: client.sends.length };
  };
  if (marked) assert.deepEqual(await relay.seed(previous.packet, priorReply, source), { seeded: true });
  if (scenario) return loopFailure();
  const before = measure().totalTokens + (askAfter ? estimateMessage(question) : 0);
  // 将合成的模型输入按 Chat 形状送入本插件的解析器和提示词构建器。这里只验证候选载荷。
  const candidate = messages => {
    const parsed = parseChatRequest({ model: target.model, messages: messages.map(({ role, content }) => ({ role, content })) });
    return buildPrompt(parsed.messages, { allowTruncation: false, nonce: "offline-check" });
  };
  const original = candidate([...prior, question]);
  if (fault) {
    const expected = {
      cancel: { name: "AbortError" },
      truncate: error => error.code === "summary" && error.cause?.code === "MAX_TOKENS",
      flush: { code: "persistence" }, over_threshold: /still above threshold/,
    };
    await assert.rejects(compact, expected[fault]);
    assert.equal(captures.length, 1);
    assert.ok(captures[0].wire.compact);
    const replaced = fault === "flush" || fault === "over_threshold";
    assert.equal(surface.replaceGeneration, replaced ? 1 : 0);
    const ends = events.filter(event => event.type === "compaction/end");
    assert.equal(ends.length, 1);
    assert.equal(Boolean(ends[0].data.error), !replaced);
    if (mode === "manual") {
      const done = events.filter(event => event.type === "command/done");
      assert.equal(done.length, 1);
      assert.equal(done[0].data.kind, "error");
      assert.equal(done[0].data.sourceEventSeq, undefined);
    }
    assert.equal(signal.aborted, fault === "cancel");
    assert.equal(flushes, mode === "manual" ? 1 : 0);
    assert.equal(verify({ current: session, output }).reason, "not_completed");
    const rejected = await correlate({ current: session, output, next: mainRequest(history()), summary: captures[0].wire });
    assert.equal(rejected.reason, mode === "manual" ? "command" : "not_completed");
    console.log(JSON.stringify({ mode, fault, ipc: Boolean(transfer), replaced: surface.replaceGeneration, accepted: false,
      reason: rejected.reason, simulation: verifyTrial(false) }));
    return;
  }
  const result = await compact();
  assert.ok(result);
  if (askAfter) ask();
  assert.equal(flushes, mode === "manual" ? 1 : 0);
  const after = measure().totalTokens;
  const messages = history();
  const projection = JSON.stringify(messages);
  assert.ok(before > after && !projection.includes(oldMarker));
  assert.ok(projection.includes("<compacted-summary>") && projection.includes("</compacted-summary>"));
  for (const needle of [fact, "new-question", "current-rules"])
    assert.equal(projection.split(needle).length, 2);
  const proposed = candidate(messages);
  assert.ok(original.includes(oldMarker) && !proposed.includes(oldMarker) && proposed.length < original.length);
  for (const needle of [fact, "new-question", "current-rules"]) assert.equal(proposed.split(needle).length, 2);
  assert.equal(surface.replaceGeneration, 1);
  assert.equal(events.filter(e => e.type === "compaction/summary").length, 1);
  const next = mainRequest(messages);
  const evidence = verify({ current: session, result, output, next });
  assert.deepEqual(evidence, retain ? { covered: 18, retained: 3 } : { covered: 20, retained: askAfter ? 0 : 1 });
  const summaryOutput = output;
  for await (const _ of observeOutput(ctx.llm.stream(next))) {}
  const firstReply = output;
  output = summaryOutput;
  assert.equal(captures.length, 2);
  assert.equal(captures[0].purpose, "compaction");
  assert.equal(captures[1].purpose, undefined);
  assert.deepEqual(captures.map(c => c.hasOld), [true, false]);
  assert.ok(captures[1].hasReplacement);
  assert.ok(captures.every(c => !c.purposeField && !c.wire.transaction && !c.wire.purpose));
  assert.deepEqual(captures.map(c => c.compactHeader), [marked, false]);
  assert.deepEqual(captures.map(c => c.wire.compact), [marked, false]);
  assert.ok(captures.every(c => c.sameSession));
  assert.deepEqual(captures.map(c => c.wire.session), [marked, marked]);
  const [summary, follow] = captures.map(c => c.wire);
  assert.equal(summary.model, otherModel ? "summary-model" : model.id);
  assert.equal(follow.model, model.id);
  assert.equal(previous.session, marked);
  assert.equal(previous.key === follow.key, marked);
  // 摘要使用相同路由及首问时，现有会话键不能隔离它。保留尾部时，摘要请求本身也缺少部分旧历史。
  assert.equal(previous.key === summary.key, !otherModel);
  const covered = summary.messages.slice(0, -1);
  const completePrefix = covered.length === previous.messages.length + 1
    && hashMessages(covered.slice(0, -1)) === hashMessages(previous.messages)
    && replyDigest(covered.at(-1)) === replyDigest(prior.at(-1));
  assert.equal(completePrefix, !retain);
  const comparison = { registry: baseline, source, scope, summary, follow, next };
  // 同样的检查点文本，换成普通用户来源。DSH 内部可区分，HTTP 正文及识别出的字段完全一致。
  const ordinary = structuredClone(next);
  ordinary.messages[1].source = { kind: "user" };
  assert.equal(verify({ current: session, result, output, next: ordinary }).reason, "projection");
  for await (const _ of ctx.llm.stream(ordinary)) {}
  assert.equal(captures.length, 3);
  const { request: actualRequest, ...actualWire } = follow;
  const { request: ordinaryRequest, ...ordinaryWire } = captures[2].wire;
  assert.ok(actualRequest !== ordinaryRequest && same(actualWire, ordinaryWire));
  assert.deepEqual(compareBranch(comparison), { reason: "no_commit" });
  const branch = compareBranch({ ...comparison, evidence });
  assert.deepEqual(branch, marked ? { matched: true } : { reason: "routing" });
  // 观察者只得到命令事件或自有压力调用的返回。上方对照使用的 result 和计数不传入。
  const checked = marked ? captures[1].checked : correlate({ current: session, output, next, summary, follow });
  const committed = marked && mode !== "pressure" && !failure;
  if (committed) assert.equal(checked.committed, "text");
  else if (failure) assert.equal(checked.reason,
    { before: "state", create: "create", stream: "incomplete", save: "binding" }[failure]);
  else assert.deepEqual(checked, mode === "pressure" ? { reason: "not_completed" } : branch);
  if (marked) assert.equal(captures[2].checked.reason, "consumed");
  assert.equal((await correlate({ current: session, output, next, summary, follow })).reason, "consumed");
  const wirePrompt = buildPrompt(follow.messages, { allowTruncation: false, nonce: "offline-check" });
  assert.ok(wirePrompt === proposed);
  if (failure) return afterFailure();
  if (committed) {
    const entry = registry.getResponse("short");
    assert.ok(entry && entry === registry.get(scope) && entry.jamId !== source.jamId
      && entry.generation > source.generation && entry.prefixHash === hashMessages(follow.messages));
    const created = client.creates[1];
    assert.ok(created.message === wirePrompt && created.jamId === entry.jamId && created.modelId === target.model);
    if (repeat) {
      assert.ok(same(firstReply, blocks(checked.text)));
      return repeatAfterReload(entry, firstReply);
    }
    const messages = [...follow.messages, { role: "assistant", content: checked.text }, { role: "user", content: "one-more" }];
    const events = await client.turn(scope, { messages, model: target.model }, "later");
    assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
    assert.ok(client.sends[0]?.jamId === created.jamId && client.sends[0]?.text === "one-more");
    assert.ok(registry.getResponse("later") === entry);
  }
  console.log(JSON.stringify({ mode, marked, otherModel, askAfter, before, after, messages: messages.length, evidence,
    promptChars: [original.length, wirePrompt.length], hookPurpose: captures[0].purpose,
    wireSession: previous.session, wireCompact: summary.compact, wireTransaction: summary.transaction || follow.transaction,
    sameSummaryKey: previous.key === summary.key, sameFollowKey: previous.key === follow.key, completePrefix,
    sameBodyWithoutSource: true, localBranch: branch.matched ?? false, ipc: marked, observer: checked.reason ?? "matched",
    simulation: verifyTrial(committed) }));

  async function loopFailure() {
    const manual = mode === "manual";
    if (manual) await compact();
    const start = events.length;
    const reload = () => new ConversationRegistry({ store: new FileConversationStore({ dir: store.dir }) });
    const { hub } = client;
    const counts = countBridgeCalls(hub);
    return replayTurns({ load, session, events, target, contextWindow, stream, scenario,
      compact: manual ? undefined : (owner, signal) => probe.pressure(engine, owner, signal),
      async ask(turn) {
        let failed, resumed, loaded, saves = 0;
        nextAttempt = async wire => {
          if (!failed) {
            failed = wire;
            const result = await transfer.finish({ current: session, output, next: wire.request, follow: wire });
            loaded = reload();
            resumed = createReplayClient(loaded, hub);
            const commit = loaded.store.commit.bind(loaded.store);
            loaded.store.commit = (...args) => { saves++; return commit(...args); };
            return result;
          }
          return transfer.resume({ current: session, next: wire.request, follow: wire,
            registry: loaded, responseId: "resumed", probe: resumed.probe, send(input) {
              resumed.sends.push(input);
              return [{ type: "delta", text: "recovered" }, { type: "done", finishReason: "stop" }];
            } });
        };
        const first = await turn("new-question");
        const attempts = scenario === "retry" || scenario === "retry-before" ? 2 : 1;
        const cancel = scenario.includes("cancel");
        const candidate = Number(failure !== "before");
        const route = () => captures.slice(1).map(c => c.checked?.reason ?? c.checked?.committed);
        assert.equal(first, cancel ? "aborted" : "error");
        assert.deepEqual(route(), [candidate ? "create" : "state", ...attempts === 2 ? ["retry"] : []]);
        assert.deepEqual([summaries, client.probes.length, client.creates.length, client.sends.length], [1, 1, 1 + candidate, 0]);
        assert.equal(resumed.probes.length + resumed.sends.length + saves, 0);
        const recorded = events.slice(start);
        const interrupted = scenario === "partial-cancel";
        const typeCount = type => recorded.filter(e => e.type === type).length;
        assert.equal(typeCount("assistant/attempt"), attempts - Number(interrupted));
        assert.equal(typeCount("assistant/message"), Number(interrupted));
        if (interrupted) assert.ok(recorded.find(e => e.type === "assistant/message").data.interrupted);
        assert.equal(typeCount("llm/retry"), Number(scenario.includes("retry")));
        assert.equal(typeCount("llm/retry-started"), attempts - 1);
        assert.equal(surface.replaceGeneration, 1);
        assert.equal(failed.messages.length, manual ? 3 : 5);
        assert.ok(!JSON.stringify(history()).includes(oldMarker));
        if (attempts === 2) assert.ok(same(failed.packet, captures.at(-1).wire.packet));
        if (scenario === "lost") {
          // 新观察者只有同一会话及磁盘原支，没有原调用的失败依据。
          transfer = relay.observe(session, captures[0].wire.request, { registry: reload(), source, scope }, trial);
        }
        const nextStart = events.length;
        const second = await turn("separate-follow-up");
        const accepted = ["error", "retry", "retry-before", "cancel", "cancel-retry"].includes(scenario);
        const result = captures.at(-1);
        const expected = accepted ? "text" : scenario === "lost" ? "no_origin" : "projection";
        assert.equal(route().length, attempts + 1);
        assert.equal(route().at(-1), expected);
        assert.equal(second, accepted ? "completed" : "error");
        assert.equal(result.wire.messages.length, failed.messages.length + 1 + Number(interrupted));
        assert.ok(same(result.wire.messages.slice(0, failed.messages.length), failed.messages));
        assert.equal(resumed.creates.length, 0);
        assert.equal(resumed.probes.length, Number(accepted));
        assert.equal(resumed.sends.length, Number(accepted));
        assert.equal(saves, Number(accepted));
        const disk = reload();
        const original = disk.getResponse("original");
        assert.ok(original?.jamId === source.jamId && original.generation === source.generation && !disk.getResponse("short"));
        let followUps = 0;
        if (accepted) {
          assert.ok(result.checked.skipped && resumed.sends[0].jamId === source.jamId && resumed.sends[0].text === "separate-follow-up");
          assert.ok(disk.getResponse("resumed") === original && original.prefixHash === hashMessages(result.wire.messages));
          assert.ok(same(history().at(-1).content, blocks(result.checked.text)));
          client = createReplayClient(disk, hub);
          ordinaryId = "last";
          assert.equal(await turn("after-resume"), "completed");
          followUps = client.sends.length;
          assert.ok(followUps === 1 && client.creates.length === 0 && client.sends[0].jamId === source.jamId
            && client.sends[0].text === "after-resume" && reload().getResponse("last")?.jamId === source.jamId);
        } else {
          assert.ok(!disk.getResponse("resumed") && original.prefixHash === source.prefixHash);
          assert.ok(!events.slice(nextStart).some(e => e.type === "assistant/message"));
        }
        assert.equal(counts.deliveries + counts.settlements, 0);
        console.log(JSON.stringify({ mode, scenario, first, second, attempts, candidate, result: expected,
          interrupted, probes: resumed.probes.length, sends: resumed.sends.length, saves, followUps, ...counts }));
      },
    });
  }

  async function afterFailure() {
    const attempts = readdirSync(store.dir).filter(name => name.endsWith(".attempt")).length;
    assert.equal(attempts, Number(failure !== "before"));
    assert.deepEqual([summaries, client.probes.length, client.creates.length, client.sends.length], [1, 1, attempts + 1, 0]);
    assert.ok(!registry.getResponse("short") && registry.getResponse("original")?.jamId === source.jamId);
    const snapshot = store.readAccount(source.accountKey);
    assert.ok(snapshot.entries.length === 1 && snapshot.entries[0].jamId === source.jamId
      && snapshot.responses.length === 1 && snapshot.responses[0].responseId === "original");
    const fresh = "separate-follow-up";
    async function capture(input) {
      for await (const _ of ctx.llm.stream(mainRequest(input))) {}
      const { wire, checked } = captures.at(-1);
      assert.equal(checked.reason, "consumed");
      assert.equal(wire.key, scope);
      return wire;
    }
    // 接收端只重放 SDK 投影。对照组使用独立快照，不能互相推进前缀或给新请求补全历史。
    async function control({ messages, model, key }) {
      const copy = new FileConversationStore({ dir: mkdtempSync(resolve(scratch, "control-")) });
      copy.commit(source.accountKey, { entries: [], responses: [] }, snapshot, undefined, 256);
      const registry = new ConversationRegistry({ store: copy });
      const client = createReplayClient(registry);
      const selected = registry.keyForDeclared(key, declaredHistory(messages, messageDigestsOf(messages), true));
      assert.equal(selected.key, source.key);
      let settled = 0;
      const settle = client.hub.settle.bind(client.hub);
      client.hub.settle = (...args) => { settled++; return settle(...args); };
      try {
        await client.turn(key, { messages, model }, "control");
      } catch (error) { assert.equal(error.kind, "invalid_request"); }
      const bound = registry.getResponse("control");
      assert.ok(registry.getResponse("original")?.jamId === source.jamId && (!bound || bound.jamId === source.jamId));
      assert.equal(client.creates.length + settled, 0);
      const sent = client.sends[0];
      if (sent) assert.equal(sent.jamId, source.jamId);
      return { result: client.history.at(-1), probes: client.probes.length, sends: client.sends.length,
        bound: Boolean(bound), checkpoint: Boolean(sent?.text.includes("<compacted-summary>")),
        originalQuestion: Boolean(sent?.text.includes("new-question")), fresh: Boolean(sent?.text.includes(fresh)) };
    }
    const retry = await capture(history());
    assert.ok(same(retry.packet, follow.packet));
    // 仅将实际 SDK 输入交给续聊观察者。捕获投影用的固定 SSE 不是答复，绝不追加进历史。
    const reload = () => new ConversationRegistry({ store: new FileConversationStore({ dir: store.dir }) });
    const loaded = reload();
    const resumed = createReplayClient(loaded, client.hub);
    const { hub } = resumed;
    const counts = countBridgeCalls(hub);
    const resume = wire => transfer.resume({
      current: session, registry: loaded, next: wire.request, follow: wire, responseId: "resumed", probe: resumed.probe,
      send(input) {
        resumed.sends.push(input);
        return [{ type: "delta", text: "resumed-answer" }, { type: "done", finishReason: "stop" }];
      },
    });
    const first = await resume(retry);
    if (attempts) {
      assert.equal(first.reason, "unconfirmed");
      assert.equal(resumed.probes.length + resumed.sends.length, 0);
      assert.ok(same(snapshot, store.readAccount(source.accountKey)));
    } else assert.equal(first.committed, "text");
    const additional = { role: "user", content: blocks(fresh), source: { kind: "user" } };
    // 重试成功组的追加对照单独取投影，不向已成功的主事件流插入未答问题。
    if (attempts) session.append("user/message", additional, { surfaceOp: "append" });
    const appended = await capture(attempts ? history() : [...history(), additional]);
    assert.ok(!JSON.stringify(appended.messages).includes(oldMarker) && appended.messages.length === retry.messages.length + 1);
    const full = await capture([...prior, additional]);
    const raw = { retry: await control(retry), appended: await control(appended), full: await control(full) };
    const manual = mode === "manual";
    for (const item of [raw.retry, raw.appended]) {
      assert.equal(item.result, manual ? "reconciled" : "no_rewind_points");
      assert.equal(item.probes, Number(manual));
      assert.equal(item.sends, Number(manual));
      assert.ok(item.bound === manual && item.checkpoint === manual && item.originalQuestion === manual);
      assert.equal(item.fresh, manual && item === raw.appended);
    }
    assert.deepEqual(raw.full, { result: "matched", probes: 0, sends: 1, bound: true,
      checkpoint: false, originalQuestion: false, fresh: true });
    const outcome = attempts ? await resume(appended) : first;
    assert.equal(outcome.reason ?? outcome.committed, "text");
    assert.equal(outcome.skipped, Boolean(attempts));
    assert.equal((await resume(retry)).reason, "consumed");
    assert.deepEqual(resumed.probes, [source.jamId]);
    assert.equal(resumed.creates.length, 0);
    assert.equal(resumed.sends.length, 1);
    assert.ok(resumed.sends[0].jamId === source.jamId && resumed.sends[0].text === (attempts ? fresh : "new-question"));
    registry = reload();
    const entry = registry.getResponse("original");
    assert.ok(entry?.jamId === source.jamId && entry.generation === source.generation && !entry.rotationHistoryComplete
      && !registry.getResponse("short") && registry.getResponse("resumed") === entry
      && entry.prefixHash === hashMessages((attempts ? appended : retry).messages));
    session.append("assistant/message", { message: {
      role: "assistant", source: { kind: "model", ...target }, content: blocks(outcome.text),
    } });
    session.append("user/message", { ...additional, content: blocks("after-resume") }, { surfaceOp: "append" });
    ordinaryId = "last";
    client = createReplayClient(registry, hub);
    output = undefined;
    for await (const _ of observeOutput(ctx.llm.stream(mainRequest(history())))) {}
    assert.ok(same(output, blocks("ok")) && client.history.at(-1) === "matched");
    assert.ok(client.sends.length === 1 && client.sends[0].text === "after-resume" && client.sends[0].jamId === source.jamId);
    assert.equal(client.creates.length + counts.deliveries + counts.settlements, 0);
    const disk = reload();
    assert.ok(["original", "resumed", "last"].every(id => disk.getResponse(id)?.jamId === source.jamId)
      && !disk.getResponse("short") && !disk.getResponse("last").rotationHistoryComplete);
    console.log(JSON.stringify({ mode, failure, reason: checked.reason, attempts, raw, recovery: {
      retry: first.reason ?? first.committed, skipped: outcome.skipped, probes: resumed.probes.length,
      sends: resumed.sends.length, creates: resumed.creates.length, followUps: client.sends.length, ...counts,
    } }));
  }

  // 在同一 DSH 事件流继续追加，实际经过 SDK 与 ChatUseCase。新注册表不继承进程内的映射。
  async function repeatAfterReload(short, answer) {
    const appendAnswer = content => session.append("assistant/message", {
      message: { role: "assistant", source: { kind: "model", ...target }, content },
    });
    const appendQuestion = text => session.append("user/message", {
      role: "user", content: blocks(text), source: { kind: "user" },
    }, { surfaceOp: "append" });
    async function ordinary(text, id, jamId) {
      appendQuestion(text);
      ordinaryId = id;
      output = undefined;
      for await (const _ of observeOutput(ctx.llm.stream(mainRequest(history())))) {}
      ordinaryId = undefined;
      assert.ok(same(output, blocks("ok")));
      appendAnswer(output);
      const sent = client.sends.at(-1);
      assert.ok(sent?.jamId === jamId && sent.text === text && registry.getResponse(id)?.jamId === jamId);
      return captures.at(-1).wire;
    }
    appendAnswer(answer);
    if (mode !== "manual") session.append("turn/end", { turn: 2 });
    await ordinary(laterMarker + "segment-".repeat(11500), "later", short.jamId);
    const first = verifyTrial(true);
    const last = await ordinary("recent-turn" + "tail-".repeat(1700), "latest", short.jamId);
    assert.equal(client.sends.length, 2);
    assert.equal(client.creates.length, 2);
    first.followUps = client.sends.length;
    first.probes = client.probes.length;
    registry = new ConversationRegistry({ store: new FileConversationStore({ dir: store.dir }) });
    client = createReplayClient(registry);
    source = { ...registry.get(scope) };
    assert.ok(source.jamId === short.jamId && source.generation === short.generation && !source.rotationHistoryComplete);
    assert.ok(["short", "later", "latest"].every(id => registry.getResponse(id) === registry.get(scope)));
    assert.ok((await relay.seed(last.packet, { role: "assistant", content: output }, source)).seeded);
    second = true;
    trial.hub = client.hub;
    trial.responseId = "second";
    captures.length = 0;
    verify = transfer = output = undefined;
    if (mode !== "manual") session.append("turn/start", { turn: 5 });
    appendQuestion("second-question");
    const input = candidate(history());
    const before = measure().totalTokens;
    const oldNodes = [...surface.nodes];
    const result = await compact();
    assert.ok(result && surface.replaceGeneration === 2);
    const after = measure().totalTokens;
    const next = mainRequest(history());
    const evidence = verify({ current: session, result, output, next });
    const retained = retain ? 3 : 1;
    assert.deepEqual(evidence, { covered: oldNodes.length - 1 - retained, retained });
    assert.deepEqual(result.shadowedSeqs, oldNodes.slice(1, -retained));
    assert.deepEqual(surface.nodes.slice(2), oldNodes.slice(-retained));
    for await (const _ of observeOutput(ctx.llm.stream(next))) {}
    assert.equal(captures.length, 2);
    const { checked, wire } = captures[1];
    assert.equal(checked.reason ?? checked.committed, "text");
    assert.ok(same(output, blocks(checked.text)));
    assert.equal(summaries, 2);
    assert.deepEqual([client.probes.length, client.creates.length, client.sends.length], [1, 1, 0]);
    const created = client.creates[0];
    const shortPrompt = candidate(next.messages);
    assert.ok(created.message === shortPrompt && shortPrompt.length < input.length && before > after);
    assert.ok(shortPrompt === buildPrompt(wire.messages, { allowTruncation: false, nonce: "offline-check" }));
    for (const text of [shortPrompt, JSON.stringify(next.messages)]) {
      assert.ok(!text.includes(oldMarker) && !text.includes(laterMarker));
      for (const word of [fact, "second-question", "current-rules"]) assert.equal(text.split(word).length, 2);
      assert.equal(text.includes("recent-turn"), retain);
    }
    appendAnswer(output);
    await ordinary("after-second", "last", created.jamId);
    assert.equal(client.sends.length, 1);
    assert.equal(client.creates.length, 1);
    const loaded = new ConversationRegistry({ store: new FileConversationStore({ dir: store.dir }) });
    assert.ok(["original", "short", "later", "latest"].every(id => !loaded.getResponse(id)));
    const final = loaded.getResponse("last");
    assert.ok(final?.jamId === created.jamId && final === loaded.getResponse("second")
      && final.generation > source.generation && !final.rotationHistoryComplete);
    const attempts = readdirSync(store.dir).filter(name => name.endsWith(".attempt")).length;
    assert.equal(attempts, 2);
    console.log(JSON.stringify({ mode, repeat, before, after, evidence, promptChars: [input.length, shortPrompt.length],
      first, second: { summaries: summaries - first.summaries, probes: client.probes.length, candidates: client.creates.length,
        followUps: client.sends.length }, attempts }));
  }
}

const scratch = mkdtempSync(resolve(tmpdir(), "capy-dsh-replay-"));
let relay;
try {
  relay = createCompactionRelay();
  for (const scenario of ["error", "retry", "retry-before", "cancel", "cancel-retry", "cancel-race",
    "partial-error", "partial-cancel", "tool-error", "lost"]) {
    for (const mode of ["manual", "owned-pressure"]) await replay(mode, true, {
      scenario, failure: scenario === "retry-before" ? "before" : "create", retain: mode !== "manual", otherModel: mode !== "manual",
    });
  }
  for (const mode of ["manual", "pressure"]) for (const marked of [false, true]) await replay(mode, marked);
  await replay("pressure", true, { retain: true, otherModel: true });
  await replay("manual", true, { askAfter: true });
  for (const fault of ["cancel", "truncate", "flush"]) await replay("manual", true, { fault });
  await replay("pressure", true, { fault: "over_threshold" });
  await replay("owned-pressure", true, { retain: true, otherModel: true });
  await replay("owned-pressure", true, { fault: "over_threshold" });
  await replay("manual", true, { empty: true });
  await replay("manual", true, { repeat: true });
  await replay("owned-pressure", true, { repeat: true, retain: true, otherModel: true });
  for (const failure of ["before", "create", "stream", "save"]) {
    await replay("manual", true, { failure, askAfter: true });
    await replay("owned-pressure", true, { failure, retain: true, otherModel: true });
  }
} finally {
  await relay?.close();
  rmSync(scratch, { recursive: true, force: true });
}
