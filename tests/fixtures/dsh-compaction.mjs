import assert from "node:assert/strict";
import { createCommitProbe, observeSummary } from "../../scripts/experiments/dsh-compaction/evidence.mjs";
import { compactHeader, readPacket } from "../../scripts/experiments/dsh-compaction/inbox.mjs";
import {
  ConversationRegistry, hashDigests, hashMessages, messageDigestsOf, replyDigest, sentHistoryOf,
} from "../../src/capy/application/conversation.mjs";

export const blocks = text => [{ type: "text", text }];
export const user = text => ({ role: "user", content: blocks(text), source: { kind: "user" } });
export const reply = text => ({ role: "assistant", content: blocks(text) });

// 节点序号不连续。覆盖两轮，保留最近一轮及未答问题。没有 DSH 安装时也能复跑。
export function replay(changeBefore, compactionId = "transaction") {
  const route = { provider: "local", model: "main" };
  const scope = { ...route, sessionId: "one" };
  const before = [
    { role: "system", content: blocks("rules") },
    user("first"), reply("one"), user("second"), reply("two"),
    user("recent"), reply("three"), user("new"),
  ];
  const nodes = [0, 1, 3, 5, 7, 10, 12, 13];
  const events = [];
  for (const [i, seq] of nodes.entries()) events[seq] = { seq, data: before[i] };
  const put = (seq, type, data, extra) => events[seq] = { seq, type, data, ...extra };
  const start = put(15, "compaction/start", { compactionId });
  const session = {
    id: scope.sessionId, get seq() { return events.length; }, eventAt: seq => events[seq],
    surface: { nodes, replaceGeneration: 2 }, requestHeader: () => ({ config: route }),
    deriveEventMessage: event => event.data,
  };
  const request = { ...scope, model: "summary", purpose: "compaction", messages: [...before.slice(0, 5), user("task")] };
  changeBefore?.({ request, before, start, session, events });
  const verify = observeSummary(session, request);
  const output = blocks("fact");
  const result = { compactionId, startSeq: 15, summarySeq: 16, endSeq: 18,
    shadowedRange: { start: 1, end: 7 }, shadowedSeqs: [1, 3, 5, 7], summary: structuredClone(output) };
  const record = { provider: route.provider, model: "summary", compactionId, llmStreamCall: true,
    shadowedSeqs: [...result.shadowedSeqs], shadowedRange: { ...result.shadowedRange },
    summary: structuredClone(output), rawOutput: structuredClone(output) };
  put(16, "compaction/summary", record);
  const message = { role: "user", source: { kind: "compact-checkpoint", compactionId },
    content: [...blocks("begin"), ...structuredClone(output), ...blocks("end")] };
  const replacement = put(17, "user/message", message, {
    surfaceOp: { op: "replace", startSeq: 1, endSeq: 7 }, sourceEventSeqs: [15, 16, ...result.shadowedSeqs],
  });
  const end = put(18, "compaction/end", { compactionId });
  session.surface = { nodes: [0, 17, 10, 12, 13], replaceGeneration: 3 };
  const next = { ...scope, messages: structuredClone([before[0], message, ...before.slice(5)]) };
  const args = { current: session, next, output, result };
  return { check: () => verify(args), args, events, before, session, request, record, replacement, end, next };
}

export function branchSource(before, scope = "primary") {
  const registry = new ConversationRegistry();
  const sent = before.slice(0, -2);
  const bind = (key, messages) => registry.bind(key, {
    jamId: key, sentCount: messages.length, prefixHash: hashMessages(messages),
    sentHistory: sentHistoryOf(messages, messageDigestsOf(messages)),
    replyHash: replyDigest(before.at(-2)), forkOf: key !== scope ? hashDigests([scope]) : undefined,
  });
  bind(scope, [...sent.slice(0, -1), user("another branch")]);
  const source = { ...bind("selected", sent) };
  return { input: { registry, scope, source }, bind, sent, entry: registry.get(source.key) };
}

// 同一份会话事件交给命令观察者。完成事件在尾部，不能从引擎返回值回填到观察者。
export function commandReplay({ probe = createCommitProbe(), pressure = false, change, repeat = false,
  makeBranch = branchSource, compactionId } = {}) {
  let check, original, running, duplicate;
  const commandId = "command";
  const f = replay(({ start, session, request, before, events }) => {
    const run = { type: "command/run", seq: 14, data: { name: "compact", commandId, source: { kind: "user" } } };
    if (!pressure) events[14] = run;
    Object.assign(start.data, pressure ? { turn: 2 } : { turn: null, sourceCommandId: commandId });
    change?.({ start, run, session, request });
    original = makeBranch(before);
    const observe = () => probe.observe(session, request, original.input);
    if (pressure) {
      let resolve, reject;
      const engine = { compactIfNeeded(agent, trigger) {
        assert.equal(agent.session, session);
        assert.equal(trigger, "pressure");
        check = observe();
        return new Promise((yes, no) => { resolve = yes; reject = no; });
      } };
      const startPressure = () => probe.pressure(engine, { session }, new AbortController().signal);
      const promise = startPressure();
      running = { promise, resolve, reject, startPressure };
    } else check = observe();
    if (repeat) duplicate = observe();
  }, compactionId);
  if (!pressure) {
    for (const item of [f.record, f.replacement.data.source, f.end.data]) item.sourceCommandId = commandId;
    f.end.data.turn = null;
    f.events.push({ seq: 19, type: "command/done", data: { commandId, kind: "success", sourceEventSeq: 16 } });
  } else f.end.data.turn = 2;
  f.next.messages[1] = structuredClone(f.replacement.data);
  const { scope } = original.input;
  const summary = { request: f.request, session: true, compact: true, sessionId: f.session.id, mainKey: scope,
    model: f.request.model, messages: structuredClone(f.request.messages) };
  const follow = { request: f.next, session: true, compact: false, key: scope, sessionId: f.session.id,
    model: f.next.model, messages: structuredClone(f.next.messages) };
  const args = { current: f.session, next: f.next, output: f.args.output, summary, follow };
  return { ...f, ...original, args, running, result: f.args.result, done: f.events[19],
    observer: check, check: () => check(args), duplicate: () => duplicate(args) };
}

// 原轮、摘要、续轮沿同一父子进程通道到达。外部元数据只在 Chat 请求体内，不能控制 IPC。
export function textPacket(id, model, messages, compact = false) {
  return {
    headers: { "x-session-id": id, ...compact && { [compactHeader]: "1" } },
    body: { model, messages: messages.map(({ role, content }) => ({ role, content: structuredClone(content) })) },
  };
}

export function transferCase(relay, id = "one", trial) {
  const packet = (...args) => textPacket(id, ...args);
  let prior;
  const f = commandReplay({
    compactionId: trial?.compactionId,
    probe: trial ? { observe: (...args) => relay.observe(...args, trial) } : relay,
    change({ session, request }) {
      session.id = request.sessionId = id;
      if (trial) request.messages[1].content = blocks("old-segment".repeat(100));
    },
    makeBranch(before) {
      prior = packet("main", before.slice(0, -2));
      const scope = readPacket(prior, "main").key;
      if (trial?.reload) {
        // 独立实例从同一份版本 1 快照取得原支，不重新绑定或刷新引用。
        const registry = new ConversationRegistry({ store: trial.store });
        const entry = registry.getResponse(trial.sourceResponseId ?? "old");
        assert.ok(entry);
        return { input: { registry, scope, source: { ...entry } }, entry };
      }
      const branch = branchSource(before, scope);
      if (trial) {
        Object.assign(branch.entry, { accountKey: "local@offline", orgId: "offline", targetKey: "",
          modelId: "main", useHeadless: true, rotationHistoryComplete: true });
        branch.input.source = { ...branch.entry };
        if (trial.store) branch.input.registry.store = trial.store;
        branch.input.registry.bindResponse("old", branch.entry);
      }
      return branch;
    },
  });
  f.next.sessionId = id;
  const summary = { request: f.request, packet: packet("summary", f.request.messages, true) };
  const follow = { request: f.next, packet: packet("main", f.next.messages) };
  const seed = (source = f.input.source) => relay.seed(prior, f.before.at(-2), source);
  const open = () => f.observer.open(summary);
  const finish = () => f.observer.finish({ ...f.args, follow });
  return { ...f, seed, open, finish, summary, follow };
}
