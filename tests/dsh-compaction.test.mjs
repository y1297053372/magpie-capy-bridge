import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { compareBranch, createCommitProbe } from "../scripts/experiments/dsh-compaction/evidence.mjs";
import { readPacket } from "../scripts/experiments/dsh-compaction/inbox.mjs";
import { blocks, branchSource, commandReplay, replay, reply, textPacket, transferCase, user } from "./fixtures/dsh-compaction.mjs";
import { createCompactionRelay } from "../scripts/experiments/dsh-compaction/relay.mjs";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { createReplayClient } from "../scripts/experiments/dsh-compaction/trial.mjs";
import { observeTurn } from "../scripts/experiments/dsh-compaction/turns.mjs";
import { ToolBridgeHub, parseClientTools } from "../src/capy/application/tool-bridge.mjs";
import { buildPrompt } from "../src/capy/domain/chat.mjs";
import { ConversationRegistry, hashMessages, replyDigest } from "../src/capy/application/conversation.mjs";

test("双端压缩：同一 DSH 事务可以由独立摘要模型完成，按原节点核对覆盖范围与尾部", () => {
  const f = replay();
  const original = structuredClone(f.events);
  assert.deepEqual(f.check(), { covered: 4, retained: 3 });
  assert.deepEqual(f.events, original);
});

for (const [name, change, reason] of [
  ["仅有正文和头标记", f => { delete f.request.purpose; f.request.headers = { "x-deepseek-harness-compact": "1" }; }, "no_start"],
  ["摘要调用前没有开始事件", f => { f.start.type = "turn/start"; }, "no_start"],
  ["摘要来自另一会话", f => { f.request.sessionId = "other"; }, "scope"],
  ["有工具结果", f => { f.before[2].role = "tool"; }, "unsupported_history"],
  ["含图片块", f => { f.before[1].content.push({ type: "image" }); }, "unsupported_history"],
  ["摘要使用了另一份历史", f => { f.request.messages[3] = user("changed"); }, "range"],
  ["只有摘要没有新问题", f => { f.before[7].role = "assistant"; }, "no_question"],
  ["只有环境更新", f => { f.before[7].source.kind = "runtime"; }, "no_question"],
  ["仅有空问题", f => { f.before[7].content = blocks(" "); }, "no_question"],
]) {
  test("双端压缩：摘要前拒绝 " + name, () => assert.deepEqual(replay(change).check(), { reason }));
}

for (const [name, change, reason] of [
  ["有结束记录但保存失败", f => { delete f.args.result; }, "not_completed"],
  ["下轮已取消", f => { f.next.signal = AbortSignal.abort(); }, "not_completed"],
  ["同编号不同会话对象", f => { f.args.current = { ...f.session }; }, "scope"],
  ["下轮属于另一会话", f => { f.next.sessionId = "other"; }, "scope"],
  ["下轮改了主模型", f => { f.next.model = "different"; }, "scope"],
  ["下轮又是摘要任务", f => { f.next.purpose = "compaction"; }, "scope"],
  ["重复使用旧事务", f => { f.args.result.compactionId = "previous"; }, "transaction"],
  ["记录来自另一事务", f => { f.record.compactionId = "other"; }, "transaction"],
  ["结束事件缺失", f => { f.events.pop(); }, "transaction"],
  ["结束带错误", f => { f.end.data.error = []; }, "transaction"],
  ["摘要模型不符", f => { f.record.model = "other"; }, "summary"],
  ["实际输出被改写", f => { f.args.output = blocks("different"); }, "summary"],
  ["被覆盖节点中间缺项", f => { f.record.shadowedSeqs.splice(1, 1); }, "range"],
  ["摘要时省略节点", f => { f.record.omittedSeqs = [3]; }, "range"],
  ["检查点来源缺失", f => { delete f.replacement.data.source; }, "replacement"],
  ["检查点引用别的摘要", f => { f.replacement.sourceEventSeqs[1] = 12; }, "replacement"],
  ["检查点正文换成另一份摘要", f => { f.replacement.data.content[1].text = "different"; }, "replacement"],
  ["替换范围扩大", f => { f.replacement.surfaceOp.endSeq = 10; }, "replacement"],
  ["分支代次变化", f => { f.session.surface.replaceGeneration++; }, "surface"],
  ["同序号历史在摘要期间被改写", f => { f.before[1].content[0].text = "changed"; }, "surface"],
  ["保留尾部次序被改", f => { f.session.surface.nodes.reverse(); }, "surface"],
  ["下轮只含检查点标签", f => { f.next.messages[1] = user("<compacted-summary>fact</compacted-summary>"); }, "projection"],
  ["下轮遗漏最近答复", f => { f.next.messages.splice(-2, 1); }, "projection"],
  ["下轮替换了新问题", f => { f.next.messages[4] = user("changed"); }, "projection"],
]) {
  test("双端压缩：提交核对拒绝 " + name, () => {
    const f = replay();
    change(f);
    assert.deepEqual(f.check(), { reason });
  });
}

function branches(f = replay()) {
  const branch = branchSource(f.before);
  const summary = { session: true, compact: true, messages: f.request.messages };
  const follow = { session: true, compact: false, messages: f.next.messages, key: branch.input.scope };
  Object.assign(branch.input, { summary, follow, next: structuredClone(f.next), evidence: f.check() });
  return branch;
}

test("双端压缩：轮次边界在压力入口保留完整问答，用户问题在替换后才写入", () => {
  const f = replay(({ session }) => session.surface.nodes.pop());
  f.events[19] = { seq: 19, type: "user/message", surfaceOp: "append", data: f.before.at(-1) };
  f.session.surface.nodes[f.session.surface.nodes.length - 1] = 19;
  assert.deepEqual(f.check(), { covered: 4, retained: 2, questionAfter: true });
  const { input } = branches(f);
  assert.deepEqual(compareBranch(input), { matched: true });
  delete input.evidence.questionAfter;
  assert.deepEqual(compareBranch(input), { reason: "bounds" });
  f.events[19].sourceEventSeqs = [13];
  assert.equal(f.check().reason, "no_question");
});

test("双端压缩：轮次边界不能把保留区的未答问题改计成新节点", () => {
  const { input } = branches();
  input.evidence.questionAfter = true;
  assert.deepEqual(compareBranch(input), { reason: "bounds" });
});

test("双端压缩：手动命令只凭同一次命令、事件及两次请求核对一次，不接收外部计数", () => {
  const f = commandReplay({ repeat: true });
  const before = structuredClone(f.input.registry.entries);
  assert.deepEqual(f.duplicate(), { reason: "duplicate" });
  assert.deepEqual(f.check(), { matched: true });
  assert.deepEqual(f.check(), { reason: "consumed" });
  assert.deepEqual(f.input.registry.entries, before);
});

for (const [name, change] of [
  ["命令名不同", f => { f.run.data.name = "other"; }],
  ["命令由非用户发起", f => { f.run.data.source.kind = "other"; }],
  ["起始编号不同", f => { f.run.data.commandId = "another"; }],
  ["自动路径只有结束事件", f => { delete f.start.data.sourceCommandId; f.start.data.turn = 1; }],
  ["手动命令错误地归属于自动轮", f => { f.start.data.turn = 1; }],
]) {
  test("双端压缩：不借用其他命令或自动压缩的成功信号 " + name, () => {
    assert.ok(commandReplay({ change }).check().reason);
  });
}

for (const [name, change, reason] of [
  ["缺少完成事件", f => { f.events.pop(); }, "command"],
  ["保存失败但消息已替换", f => { f.done.data.kind = "error"; }, "command"],
  ["无操作也返回成功", f => { delete f.done.data.sourceEventSeq; }, "command"],
  ["其他命令完成", f => { f.done.data.commandId = "another"; }, "command"],
  ["指向替换消息而非摘要", f => { f.done.data.sourceEventSeq++; }, "command"],
  ["摘要来源错误", f => { delete f.record.sourceCommandId; }, "command"],
  ["替换消息来源错误", f => { delete f.replacement.data.source.sourceCommandId; }, "command"],
  ["结束事件来源错误", f => { f.end.data.sourceCommandId = "another"; }, "command"],
  ["重复完成", f => { f.events.push({ ...f.done, seq: 20 }); }, "command"],
  ["同一会话启动新压缩", f => { f.events.push({ type: "compaction/start", seq: 20, data: {} }); }, "transaction"],
  ["外部结果和计数不能代替命令", f => {
    f.events.pop(); f.args.result = f.result; f.args.evidence = { covered: 4, retained: 3 };
  }, "command"],
  ["同编号更换会话对象", f => { f.args.current = { ...f.session }; }, "scope"],
  ["摘要传输丢失", f => { delete f.args.summary; }, "routing"],
  ["下轮传输丢失", f => { delete f.args.follow; }, "routing"],
  ["转发丢失摘要用途", f => { delete f.args.summary.compact; }, "routing"],
  ["下轮仍携带摘要用途", f => { f.args.follow.compact = true; }, "routing"],
  ["传输只有用途头", f => { delete f.args.summary.sessionId; }, "routing"],
  ["同文跨会话拼接", f => { f.args.follow.sessionId = "elsewhere"; }, "routing"],
  ["摘要请求同文重放", f => { f.args.summary.request = structuredClone(f.request); }, "routing"],
  ["追问请求同文重放", f => { f.args.follow.request = structuredClone(f.next); }, "routing"],
  ["摘要同会话换作用域", f => { f.args.summary.mainKey = "changed"; }, "routing"],
  ["转发误改摘要模型", f => { f.args.summary.model = "other"; }, "routing"],
  ["下轮误用摘要模型", f => { f.args.follow.model = "summary"; }, "routing"],
  ["摘要指令被替换", f => { f.args.summary.messages = [...f.request.messages.slice(0, -1), user("other")]; }, "wire_projection"],
  ["同文但下轮已变为用户来源", f => { f.next.messages[1].source = { kind: "user" }; }, "projection"],
  ["原分支有待办", f => { f.entry.heldTool = true; }, "unavailable"],
  ["换代后使用新映射补旧证据", f => { f.input.source.generation++; f.entry.generation++; }, "unavailable"],
]) {
  test("双端压缩：关联时拒绝 " + name, () => {
    const f = commandReplay();
    change(f);
    assert.deepEqual(f.check(), { reason });
    assert.deepEqual(f.check(), { reason: "consumed" });
  });
}

test("双端压缩：独立压力调用方等待成功返回，同一会话在途不再启动", async () => {
  const f = commandReplay({ pressure: true });
  await assert.rejects(f.running.startPressure(), /already running/);
  f.running.resolve(f.result);
  assert.equal(await f.running.promise, f.result);
  assert.deepEqual(f.check(), { matched: true });
});

test("双端压缩：两个同名会话可同时压缩，不能借用失败一方的结束事件", async () => {
  const probe = createCommitProbe();
  const first = commandReplay({ probe, pressure: true });
  const second = commandReplay({ probe, pressure: true });
  first.running.resolve(first.result);
  second.running.reject(new Error("still above threshold"));
  await first.running.promise;
  await assert.rejects(second.running.promise, /still above threshold/);
  assert.deepEqual(first.check(), { matched: true });
  assert.deepEqual(second.check(), { reason: "not_completed" });
});

test("双端压缩：压力复测前已出现结束事件也不能提前确认", async () => {
  const f = commandReplay({ pressure: true });
  assert.deepEqual(f.check(), { reason: "not_completed" });
  f.running.resolve(f.result);
  await f.running.promise;
  assert.deepEqual(f.check(), { reason: "consumed" });
});

for (const [name, change, reason] of [
  ["引擎没有可替换范围", f => { f.result = null; }, "not_completed"],
  ["返回另一事务", f => { f.result.compactionId = "different"; }, "transaction"],
  ["回传无效的结束位置", f => { f.result.endSeq = -1; }, "transaction"],
  ["结束事件属于另一轮", f => { f.end.data.turn++; }, "transaction"],
  ["自动摘要误带手动来源", f => { f.record.sourceCommandId = "another"; }, "transaction"],
  ["替换与引擎返回范围不同", f => { f.result.shadowedSeqs.pop(); }, "range"],
]) {
  test("双端压缩：独立压力入口拒绝 " + name, async () => {
    const f = commandReplay({ pressure: true });
    change(f);
    f.running.resolve(f.result);
    await f.running.promise;
    assert.deepEqual(f.check(), { reason });
  });
}

test("双端压缩：真实进程交错回放及来源拒绝，不使用 HTTP 成功标记", async t => {
  const relay = createCompactionRelay();
  t.after(() => relay.close());
  const a = transferCase(relay), b = transferCase(relay, "two");
  await Promise.all([a.seed(), b.seed()]);
  assert.deepEqual(await Promise.all([a.open(), b.open()]), [{ opened: true }, { opened: true }]);
  assert.deepEqual(await a.open(), { reason: "consumed" });
  b.done.data.kind = "error";
  b.follow.packet.body.metadata = { matched: true, success: true, covered: 4, retained: 3 };
  const results = await Promise.all([b.finish(), a.finish(), a.finish()]);
  assert.deepEqual(results, [{ reason: "command" }, { matched: true }, { reason: "consumed" }]);
  const retry = transferCase(relay, "two");
  assert.ok((await retry.open()).opened);
  assert.deepEqual(await retry.finish(), { matched: true });
});

test("双端压缩：摘要请求改模型或改内容，登记前就拒绝，不占用原会话", async t => {
  const relay = createCompactionRelay();
  t.after(() => relay.close());
  const a = transferCase(relay), b = transferCase(relay), c = transferCase(relay);
  await a.seed();
  a.summary.packet.body.model = "main";
  assert.deepEqual(await a.open(), { reason: "routing" });
  b.summary.packet.body.messages.at(-1).content = "other";
  assert.deepEqual(await b.open(), { reason: "wire_projection" });
  assert.deepEqual(await c.open(), { opened: true });
  assert.deepEqual(await c.finish(), { matched: true });
});

test("双端压缩：真实子进程中存在同文分支时独立拒绝归属", async t => {
  const relay = createCompactionRelay();
  t.after(() => relay.close());
  const a = transferCase(relay);
  await a.seed();
  assert.ok((await a.open()).opened);
  await a.seed({ key: a.input.scope, generation: 1 });
  assert.deepEqual(await a.finish(), { reason: "branch" });
});

test("双端压缩：真实进程同作用域并发只接受一个，失败后不自动重开", async t => {
  const relay = createCompactionRelay();
  t.after(() => relay.close());
  const a = transferCase(relay), b = transferCase(relay);
  await a.seed();
  assert.deepEqual(await Promise.all([a.open(), b.open()]), [{ opened: true }, { reason: "busy" }]);
  assert.deepEqual(await a.finish(), { matched: true });
  assert.deepEqual(await b.finish(), { reason: "busy" });
});

test("双端压缩：独立接收端按原轮答复核对，父进程的成功无法覆盖不符", async t => {
  const relay = createCompactionRelay();
  t.after(() => relay.close());
  const f = transferCase(relay);
  f.before.at(-2).content = blocks("changed");
  await f.seed();
  f.before.at(-2).content = blocks("three");
  assert.ok((await f.open()).opened);
  assert.deepEqual(await f.finish(), { reason: "reply" });
});

test("双端压缩：断开运行中的子进程，未决核对失败，重启后需从原轮重新建立", async t => {
  const first = createCompactionRelay();
  t.after(() => first.close());
  const a = transferCase(first);
  await a.seed();
  assert.ok((await a.open()).opened);
  await first.close();
  const second = createCompactionRelay();
  t.after(() => second.close());
  const b = transferCase(second);
  assert.deepEqual(await b.open(), { reason: "branch" });
  const c = transferCase(second);
  await c.seed();
  assert.ok((await c.open()).opened);
  assert.deepEqual(await a.finish(), { reason: "disconnected" });
  assert.deepEqual(await c.finish(), { matched: true });
});

test("双端压缩：真实进程不接收同文替代、改模型、外部计数和缺失事件", async t => {
  const relay = createCompactionRelay();
  t.after(() => relay.close());
  for (const [change, reason] of [
    [f => { f.follow.request = structuredClone(f.next); }, "routing"],
    [f => { f.follow.packet.body.model = "summary"; }, "routing"],
    [f => { f.follow.packet.body.messages.at(-1).content = "other"; }, "wire_projection"],
    [f => { f.entry.heldTool = true; }, "unavailable"],
    [f => { f.next.signal = AbortSignal.abort(); }, "not_completed"],
    [f => { f.events.pop(); f.args.evidence = { covered: 4, retained: 3 }; }, "command"],
  ]) {
    const f = transferCase(relay);
    await f.seed();
    assert.ok((await f.open()).opened);
    change(f);
    assert.deepEqual(await f.finish(), { reason });
    assert.deepEqual(await f.finish(), { reason: "consumed" });
  }
  const g = transferCase(relay);
  g.summary.request = structuredClone(g.request);
  assert.deepEqual(await g.open(), { reason: "routing" });
  assert.deepEqual(await g.finish(), { reason: "consumed" });
});

test("双端压缩：汇合已覆盖区和保留尾部才能找到原分支，核对不修改映射", () => {
  const { input } = branches();
  const before = structuredClone(input.registry.entries);
  assert.deepEqual(compareBranch(input), { matched: true });
  assert.deepEqual(input.registry.entries, before);
});

for (const [name, change, reason] of [
  ["只有两次 HTTP 请求", f => { delete f.input.evidence; }, "no_commit"],
  ["提交核对失败", f => { f.input.evidence = { reason: "transaction" }; }, "no_commit"],
  ["转发丢失用途头", f => { f.input.summary.compact = false; }, "routing"],
  ["用途头泄漏至下轮", f => { f.input.follow.compact = true; }, "routing"],
  ["摘要请求缺少会话", f => { f.input.summary.session = false; }, "routing"],
  ["主请求作用域变化", f => { f.input.follow.key = "other"; }, "routing"],
  ["保留尾部不全", f => { f.input.follow.messages.splice(2, 1); }, "bounds"],
  ["摘要请求省略前文", f => { f.input.summary.messages.splice(1, 1); }, "bounds"],
  ["相同前缀有多支", f => { f.bind("another", f.sent); }, "branch"],
  ["保留区指向另一分支", f => { f.input.follow.messages[2] = user("another branch"); }, "branch"],
  ["摘要覆盖区改写", f => { f.input.summary.messages[1] = user("changed"); }, "branch"],
  ["同键同线程但代次已变", f => { f.bind("selected", f.sent); }, "unavailable"],
  ["已交付工具", f => { f.entry.heldTool = true; }, "unavailable"],
  ["已有工具恢复记录", f => { f.entry.toolRecovery = {}; }, "unavailable"],
  ["原线程需要复核", f => { f.entry.needsProbe = true; }, "unavailable"],
  ["原线程被占用", f => { f.entry.busy = true; }, "unavailable"],
  ["已发前缀推进", f => { f.entry.prefixHash = hashMessages([user("changed")]); }, "prefix"],
  ["答复回声不符", f => { f.input.follow.messages[3] = reply("changed"); }, "reply"],
  ["转发更换检查点", f => { f.input.follow.messages[1] = user("replaced"); }, "wire_projection"],
  ["转发更换末问", f => { f.input.follow.messages[4] = user("replaced"); }, "wire_projection"],
  ["转发插入调用", f => { f.input.follow.messages[1].toolCalls = [{}]; }, "wire_projection"],
]) {
  test("双端压缩：原分支核对拒绝 " + name, () => {
    const f = branches();
    change(f);
    const before = structuredClone(f.input.registry.entries);
    assert.deepEqual(compareBranch(f.input), { reason });
    assert.deepEqual(f.input.registry.entries, before);
  });
}

// 只有合成实例持有这些回调。模型收不到主线程标识、注册表、工具桥和响应引用。
const readTools = [{ type: "function", function: { name: "read", parameters: {
  type: "object", properties: { file_path: { type: "string" } },
} } }];
// 大多数用例在同一个合成宿主下用独立会话。需要断开通道的用例单独启动。
let sharedRelay, trialSeq = 0;
test.after(() => sharedRelay?.close());
async function trialCase(t, options = {}) {
  const dedicated = options.disconnect || options.reload;
  const relay = dedicated ? createCompactionRelay() : (sharedRelay ??= createCompactionRelay());
  if (dedicated) t.after(() => relay.close());
  const hub = new ToolBridgeHub({ batchMs: 1, waitMs: 600_000 });
  const seen = { summaries: [], settlements: [], probes: 0 };
  const hold = jamId => {
    const held = hub.hold(jamId, { handler: "read", params: { path: "sample.txt" }, invocationId: "new-read",
      respond: result => seen.settlements.push(Boolean(result.result)) });
    assert.ok(held.held);
  };
  const trial = {
    hub, responseId: options.responseId ?? "short", sourceResponseId: options.sourceResponseId ?? "old",
    tools: options.tool ? readTools : [],
    compactionId: options.compactionId,
    summarize(input) {
      seen.summaries.push(input);
      return { text: "fact", finishReason: "stop" };
    },
    async probe(id) { seen.probes++; return client.probe(id); },
    async create(input) {
      const candidate = client.create(input);
      assert.ok(registry.getResponse(trial.sourceResponseId) === f.entry);
      assert.ok(f.entry.busy);
      assert.equal(registry.getResponse(trial.responseId), undefined);
      if (options.tool) hold(input.jamId);
      return { ...candidate,
        events: options.tool ? [{ type: "held_tool" }] : [
          { type: "delta", text: "short-" }, { type: "delta", text: "answer" }, { type: "done", finishReason: "stop" },
        ] };
    },
  };
  if (options.reload) {
    trial.reload = true;
    trial.store = new FileConversationStore({ dir: options.reload.trial.store.dir });
  } else if (options.disk) {
    const dir = mkdtempSync(join(tmpdir(), "capy-compaction-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    trial.store = new FileConversationStore({ dir });
  }
  const f = transferCase(relay, options.reload?.session.id ?? "trial-" + ++trialSeq, trial);
  const { registry, scope, source } = f.input;
  const client = createReplayClient(registry, hub);
  seen.sends = client.sends;
  seen.creates = client.creates;
  t.after(() => { for (const id of hub.contexts.keys()) hub.unregister(id); });
  assert.ok((await f.seed()).seeded);
  function intact() {
    assert.ok(registry.get(source.key) === f.entry && registry.getResponse(trial.sourceResponseId) === f.entry);
    assert.equal(registry.getResponse(options.responseId ?? "short"), undefined);
    assert.ok(!f.entry.busy && !f.entry.dropped && f.entry.generation === source.generation
      && f.entry.prefixHash === source.prefixHash && f.entry.sentCount === source.sentCount && f.entry.replyHash === source.replyHash);
    assert.equal(seen.sends.length, 0);
  }
  return { ...f, trial, registry, source, scope, seen, hub, intact, relay, hold, client };
}

// 从第一次真实绑定得到原支。每次重新核对都重读快照，另建 DSH 事件视图，不能补造已发边界。
async function shortHistory(t, turns = 1) {
  const f = await trialCase(t, { disk: true });
  assert.ok((await f.open()).generated);
  const result = await f.finish();
  assert.equal(result.committed, "text");
  assert.equal((await f.finish()).reason, "consumed");
  const entry = f.registry.getResponse("short");
  assert.ok(entry && !entry.rotationHistoryComplete);
  const append = data => {
    const seq = f.events.length;
    f.events.push({ type: data.role + "/message", seq, data, surfaceOp: "append" });
    f.session.surface.nodes.push(seq);
  };
  const history = () => f.session.surface.nodes.map(i => f.events[i].data);
  append(reply(result.text));
  let previous = f.follow.packet;
  for (let i = 0; i < turns; i++) {
    append(user("ordinary-" + i));
    previous = textPacket(f.session.id, "main", history());
    const { messages, model } = readPacket(previous, "main");
    const events = await f.client.turn(f.scope, { messages, model }, "later-" + i);
    assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
    assert.equal(f.registry.getResponse("later-" + i), entry);
    assert.equal(entry.rotationHistoryComplete, false);
    append(reply(events[0].text));
  }
  assert.equal(f.seen.creates.length, 1);
  assert.equal(f.seen.sends.length, turns);
  assert.ok(f.seen.sends.every((s, i) => s.jamId === entry.jamId && s.text === "ordinary-" + i));
  assert.equal(f.seen.settlements.length, 0);
  return { ...f, previous, turns, short: entry, previousReply: history().at(-1) };
}

async function nextReplacement(t, f, { pressure = false, id = "next-transaction", reload = true, loop = false,
  change, retain = pressure, relay = f.relay } = {}) {
  const store = new FileConversationStore({ dir: f.trial.store.dir });
  const registry = reload ? new ConversationRegistry({ store }) : f.registry;
  const entry = registry.getResponse("short");
  assert.ok(entry && entry.jamId === f.short.jamId && entry.generation === f.short.generation);
  assert.equal(entry.rotationHistoryComplete, false);
  const client = createReplayClient(registry);
  t.after(() => { for (const key of client.hub.contexts.keys()) client.hub.unregister(key); });
  const counts = { summaries: 0, bindings: 0, settlements: 0 };
  const replace = registry.replaceJamIfCurrent.bind(registry);
  registry.replaceJamIfCurrent = (...args) => {
    const result = replace(...args);
    if (result) counts.bindings++;
    return result;
  };
  const settle = client.hub.settle.bind(client.hub);
  client.hub.settle = (...args) => { counts.settlements++; return settle(...args); };
  const trial = {
    hub: client.hub, responseId: "second", probe: client.probe,
    summarize() { counts.summaries++; return { text: "next-fact", finishReason: "stop" }; },
    create(input) {
      return { ...client.create(input), events: [{ type: "delta", text: "answer" }, { type: "done", finishReason: "stop" }] };
    },
  };
  const events = structuredClone(f.events);
  const session = { ...f.session, surface: structuredClone(f.session.surface), eventAt: seq => events[seq],
    get seq() { return events.length; } };
  const { nodes } = session.surface;
  const put = (type, data, extra) => {
    const seq = events.length;
    events.push({ type, seq, data, ...extra });
    return seq;
  };
  const model = "main", route = { provider: "local", model, sessionId: session.id };
  const packet = (messages, compact = false) => textPacket(session.id, compact ? "summary" : model, messages, compact);
  const view = () => nodes.map(seq => events[seq].data);
  change?.({ events, session, entry, registry, trial });
  assert.ok((await relay.seed(f.previous, f.previousReply, entry)).seeded);
  if (!loop) nodes.push(put("user/message", user("second-question"), { surfaceOp: "append" }));
  const enter = loop && pressure && queueQuestion(session, events, 3, "second-question");
  const commandId = "next-command";
  const source = pressure ? {} : { sourceCommandId: commandId };
  const marker = { compactionId: id, ...source, turn: pressure ? 3 : null };
  if (!pressure) put("command/run", { name: "compact", commandId, source: { kind: "user" } });
  const startSeq = put("compaction/start", marker);
  const covered = nodes.slice(1, nodes.length - (retain ? 2 : 0) - Number(!loop));
  const range = { start: covered[0], end: covered.at(-1) };
  const request = { ...route, purpose: "compaction", model: "summary", messages: [...view().slice(0, covered.length + 1), user("task")] };
  const branch = { scope: f.scope, registry, source: { ...entry } };
  const output = blocks("next-fact");
  let transfer;
  async function compactIfNeeded() {
    transfer = relay.observe(session, request, branch, trial);
    const opened = await transfer.open({ request, packet: packet(request.messages, true) });
    assert.ok(opened.generated);
    const summarySeq = put("compaction/summary", { ...source, compactionId: id, provider: route.provider,
      model: request.model, llmStreamCall: true, rawOutput: output, summary: output, shadowedSeqs: covered, shadowedRange: range });
    const seq = put("user/message", { role: "user", source: { kind: "compact-checkpoint", ...source, compactionId: id },
      content: [...blocks("begin"), ...output, ...blocks("end")] }, {
      surfaceOp: { op: "replace", startSeq: range.start, endSeq: range.end }, sourceEventSeqs: [startSeq, summarySeq, ...covered],
    });
    nodes.splice(1, covered.length, seq);
    session.surface.replaceGeneration++;
    const endSeq = put("compaction/end", { ...marker });
    if (!pressure) put("command/done", { commandId, kind: "success", sourceEventSeq: summarySeq });
    return { startSeq, summarySeq, endSeq, compactionId: id, summary: output, shadowedRange: range, shadowedSeqs: covered };
  }
  if (pressure) await relay.pressure({ compactIfNeeded }, { session }, new AbortController().signal);
  else await compactIfNeeded();
  if (loop) {
    (enter || queueQuestion(session, events, 3, "second-question"))();
    put("request/header", { header: session.requestHeader(), reason: "resume" });
  }
  const next = { ...route, messages: structuredClone(view()) };
  const follow = { request: next, packet: packet(next.messages) };
  const finish = () => transfer.finish({ current: session, output, next, follow });
  const activity = () => [client.probes.length, client.creates.length, counts.bindings, client.sends.length, counts.settlements];
  return { session, events, trial, client, registry, entry, counts, finish, next, follow, activity, transfer };
}

for (const pressure of [false, true]) {
  test("双端压缩：再次压缩在普通追问与重载后核对 " + (pressure ? "独立压力保留一轮" : "手动覆盖全部"), async t => {
    const f = await shortHistory(t);
    const relay = createCompactionRelay();
    t.after(() => relay.close());
    const g = await nextReplacement(t, f, { pressure, relay });
    assert.equal(g.counts.summaries, 1);
    const result = await g.finish();
    assert.equal(result.reason ?? result.committed, "text");
    assert.deepEqual(g.activity(), [1, 1, 1, 0, 0]);
    assert.equal((await g.finish()).reason, "consumed");
    const { jamId, message } = g.client.creates[0];
    assert.ok(jamId !== f.short.jamId && !message.includes("old-segment") && !message.includes("short-answer"));
    assert.equal(message.includes("ordinary-0"), pressure);
    for (const word of ["rules", "next-fact", "second-question"]) assert.equal(message.split(word).length, 2);
    const disk = new ConversationRegistry({ store: f.trial.store });
    for (const id of ["old", "short", "later-0"]) assert.equal(disk.getResponse(id), undefined);
    const entry = disk.getResponse("second");
    assert.ok(entry?.jamId === jamId && entry.generation > f.short.generation && !entry.rotationHistoryComplete);
    assert.equal(attempts(f).length, 2);
    const after = createReplayClient(disk);
    const messages = [...readPacket(g.follow.packet, "main").messages, reply(result.text), user("after-second")];
    const events = await after.turn(f.scope, { messages, model: "main" }, "last");
    assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
    assert.deepEqual(after.sends, [{ jamId, text: "after-second" }]);
    assert.equal(after.creates.length, 0);
  });
}

function assertShortIntact(f, g) {
  const disk = new ConversationRegistry({ store: f.trial.store });
  const current = disk.getResponse("short");
  assert.ok(!g.entry.busy && !g.entry.dropped && current?.jamId === f.short.jamId
    && current.generation === f.short.generation && current.prefixHash === f.short.prefixHash
    && current.replyHash === f.short.replyHash && !current.rotationHistoryComplete);
  for (let i = 0; i < f.turns; i++) assert.equal(disk.getResponse("later-" + i), current);
  assert.equal(disk.getResponse("old"), undefined);
  assert.equal(disk.getResponse("second"), undefined);
}

test("双端压缩：再次压缩在原实例连续核对两个新问答，不重复交付第一次事务", async t => {
  const f = await shortHistory(t, 2);
  const g = await nextReplacement(t, f, { reload: false });
  assert.ok(g.entry === f.short);
  assert.equal((await f.finish()).reason, "consumed");
  assert.equal((await g.finish()).committed, "text");
  assert.equal((await f.finish()).reason, "consumed");
  assert.deepEqual(g.activity(), [1, 1, 1, 0, 0]);
  assert.equal(f.seen.creates.length, 1);
  assert.equal(g.registry.getResponse("later-1"), undefined);
});

for (const [name, change, options] of [
  ["首次切换后未完成新问答", null, { turns: 0, expected: "no_turn" }],
  ["新回合沿用旧压缩编号", null, { id: "transaction", expected: "transaction" }],
  ["同文检查点改成普通输入", g => { g.events[17].data.source.kind = "user"; }, { expected: "checkpoint" }],
  ["旧检查点替换范围改写", g => { g.events[17].surfaceOp.endSeq++; }],
  ["旧摘要来源改写", g => { g.events[17].sourceEventSeqs.pop(); }],
  ["旧命令成功来源丢失", g => { delete g.events[19].data.sourceEventSeq; }],
  ["旧保留区节点同文换号", g => {
    g.events[11] = { ...g.events[10], seq: 11 };
    g.session.surface.nodes[2] = 11;
  }],
  ["检查点代次变化", g => { g.session.surface.replaceGeneration++; }],
  ["原支代次变化", g => { g.entry.generation++; }],
  ["短历史被误标为原始全历史", g => { g.entry.rotationHistoryComplete = true; }],
  ["系统约束改写", g => { g.events[0].data.content = blocks("changed"); }],
  ["普通追问换成环境更新", g => { g.events[21].data.source.kind = "runtime"; }],
  ["首次短线程答复不符", g => { g.events[20].data = reply("different"); }],
  ["普通追问答复不符", g => { g.events[22].data = reply("different"); }],
  ["输入边界缺失", g => { delete g.entry.previousPrefixHash; }, { expected: "previous_prefix" }],
  ["新问答引用丢失", g => { g.registry.responses.delete("later-0"); }, { expected: "history_record" }],
  ["沿用首次短线程引用", g => { g.trial.responseId = "short"; }],
  ["沿用普通追问引用", g => { g.trial.responseId = "later-0"; }],
  ["复用首次切换已失效的引用", g => { g.trial.responseId = "old"; }, { expected: "retired_response" }],
  ["仍有待办", g => { g.trial.hub.hasPending = () => true; }],
  ["仍有隧道预留", g => { g.trial.hub.invocations.hasPendingForJam = () => true; }],
  ["存在待恢复工具", g => { g.entry.toolRecovery = {}; }],
  ["已有工具交付", g => { g.entry.heldTool = true; }],
  ["缺少追问记录", g => {
    const dir = g.registry.store.dir;
    for (const name of readdirSync(dir).filter(name => name.endsWith(".proof"))) rmSync(join(dir, name));
    g.trial.evidence = { verified: true, complete: true };
  }],
  ["普通追问记录损坏", g => {
    const dir = g.registry.store.dir;
    const records = readdirSync(dir).filter(name => name.endsWith(".proof"));
    assert.equal(records.length, 2);
    for (const name of records) {
      const file = join(dir, name);
      const record = JSON.parse(readFileSync(file, "utf8"));
      assert.deepEqual(Object.keys(record), ["count", "anchor", "retired", "saved"]);
      assert.equal(record.count, 5);
      assert.equal(record.retired.length, 1);
      for (const value of [record.anchor, record.saved, ...record.retired]) assert.match(value, /^[a-f0-9]{32}$/u);
      writeFileSync(file, "[]");
    }
  }],
]) {
  test("双端压缩：再次压缩在探测前拒绝 " + name, async t => {
    const f = await shortHistory(t, options?.turns);
    const g = await nextReplacement(t, f, { change, ...options });
    const result = await g.finish();
    assert.ok(result.reason);
    if (options?.expected) assert.equal(result.reason, options.expected);
    assert.deepEqual(g.activity(), [0, 0, 0, 0, 0]);
    assert.equal(attempts(f).length, 1);
    assertShortIntact(f, g);
  });
}

test("双端压缩：再次压缩前独立实例重放第一笔事务，磁盘已换代时不再探测", async t => {
  const a = await trialCase(t, { disk: true });
  const b = await trialCase(t, { reload: a, responseId: "second" });
  assert.ok((await b.open()).generated && (await a.open()).generated);
  assert.equal((await a.finish()).committed, "text");
  assert.equal((await b.finish()).reason, "unavailable");
  assert.deepEqual([b.seen.probes, b.seen.creates.length, b.seen.sends.length, b.seen.settlements.length], [0, 0, 0, 0]);
  assert.deepEqual(diskResult(a), [undefined, a.seen.creates[0].jamId, undefined]);
  assert.equal(attempts(a).length, 1);
});

test("双端压缩：再次压缩不能接管首条短线程的未结算工具", async t => {
  const f = await shortHistory(t);
  const g = await nextReplacement(t, f, { reload: false });
  f.hub.register(f.short.jamId, { clientTools: parseClientTools(readTools) });
  f.hold(f.short.jamId);
  g.trial.hub = f.hub;
  assert.equal((await g.finish()).reason, "unavailable");
  assert.deepEqual(g.activity(), [0, 0, 0, 0, 0]);
  assert.ok(f.hub.hasPending(f.short.jamId));
  assert.equal(f.seen.settlements.length, 0);
  assertShortIntact(f, g);
});

test("双端压缩：再次压缩已进入创建，重载同一短线程不能再次创建或抢占引用", async t => {
  const f = await shortHistory(t);
  const a = await nextReplacement(t, f);
  const creating = pauseTrial(a, "create");
  const result = a.finish();
  await creating.wait(result);
  try {
    const b = await nextReplacement(t, f);
    b.trial.responseId = "racing";
    assert.equal((await b.finish()).reason, "attempted");
    assert.deepEqual(b.activity(), [0, 0, 0, 0, 0]);
    assertShortIntact(f, b);
  } finally {
    creating.resume();
  }
  assert.equal((await result).committed, "text");
  assert.deepEqual(a.activity(), [1, 1, 1, 0, 0]);
  const disk = new ConversationRegistry({ store: f.trial.store });
  assert.equal(disk.getResponse("second")?.jamId, a.client.creates[0].jamId);
  assert.equal(disk.getResponse("racing"), undefined);
  assert.equal(attempts(f).length, 2);
});

test("双端压缩：再次压缩探测期间另一实例已追问，旧检查点不能覆盖新答复", async t => {
  const f = await shortHistory(t);
  const g = await nextReplacement(t, f);
  g.trial.probe = async id => {
    const messages = [...readPacket(f.previous, "main").messages, f.previousReply, user("newer-question")];
    const events = await f.client.turn(f.scope, { model: "main", messages }, "newer");
    assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
    return g.client.probe(id);
  };
  assert.equal((await g.finish()).reason, "unavailable");
  assert.deepEqual(g.activity(), [1, 0, 0, 0, 0]);
  assertShortIntact(f, g);
  const disk = new ConversationRegistry({ store: f.trial.store });
  assert.equal(disk.getResponse("newer")?.jamId, f.short.jamId);
  assert.equal(attempts(f).length, 1);
});

for (const when of ["probe", "create"]) {
  test("双端压缩：再次压缩等待 " + when + " 时旧检查点来源被改写", async t => {
    const f = await shortHistory(t);
    const g = await nextReplacement(t, f);
    const run = g.trial[when];
    g.trial[when] = input => {
      g.events[17].sourceEventSeqs.pop();
      return run(input);
    };
    assert.ok((await g.finish()).reason);
    assert.deepEqual(g.activity(), [1, Number(when === "create"), 0, 0, 0]);
    assertShortIntact(f, g);
  });
}

for (const failure of ["create", "stream", "save"]) {
  test("双端压缩：再次压缩进入创建后 " + failure + " 失败，重载防重且原支能追问", async t => {
    const f = await shortHistory(t);
    const g = await nextReplacement(t, f);
    const create = g.trial.create;
    g.trial.create = input => {
      const candidate = create(input);
      if (failure === "create") throw new Error("lost");
      if (failure === "stream") candidate.events.pop();
      if (failure === "save") g.registry.store.commit = () => { throw new Error("offline"); };
      return candidate;
    };
    assert.equal((await g.finish()).reason, { create: "create", stream: "incomplete", save: "binding" }[failure]);
    assert.deepEqual(g.activity(), [1, 1, 0, 0, 0]);
    assertShortIntact(f, g);
    const again = await nextReplacement(t, f);
    assert.equal((await again.finish()).reason, "attempted");
    const other = await nextReplacement(t, f, { id: "different" });
    assert.equal((await other.finish()).reason, "conflict");
    for (const retry of [again, other]) {
      assert.deepEqual(retry.activity(), [0, 0, 0, 0, 0]);
      assertShortIntact(f, retry);
    }
    assert.equal(attempts(f).length, 2);
    const messages = [...readPacket(f.previous, "main").messages, f.previousReply, user("after-failure")];
    const events = await other.client.turn(f.scope, { model: "main", messages }, "normal");
    assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
    assert.deepEqual(other.client.sends, [{ jamId: f.short.jamId, text: "after-failure" }]);
    assert.equal(other.client.creates.length, 0);
  });
}

// 在同一 DSH 事件流的第二次替换处失败。只重载插件侧快照，保留真实的检查点和用户节点。
async function failedSwitch(t, failure, pressure = false, dedicated = false) {
  const f = await shortHistory(t);
  const relay = dedicated ? createCompactionRelay() : f.relay;
  if (dedicated) t.after(() => relay.close());
  const g = await nextReplacement(t, f, { pressure, relay });
  g.relay = relay;
  const create = g.trial.create;
  if (failure === "before") g.trial.probe = id => ({ ...g.client.probe(id), status: "running" });
  g.trial.create = input => {
    const result = create(input);
    if (failure === "create") throw new Error("lost");
    if (failure === "stream") result.events.pop();
    if (failure === "save") g.registry.store.commit = () => { throw new Error("offline"); };
    return result;
  };
  const expected = { before: "state", create: "create", stream: "incomplete", save: "binding" };
  assert.equal((await g.finish()).reason, expected[failure]);
  assert.deepEqual(g.activity(), [1, Number(failure !== "before"), 0, 0, 0]);
  assertShortIntact(f, g);
  const reload = () => new ConversationRegistry({ store: new FileConversationStore({ dir: f.trial.store.dir }) });
  const append = data => {
    const seq = g.events.length;
    g.events.push({ type: data.role + "/message", seq, data, surfaceOp: "append" });
    g.session.surface.nodes.push(seq);
  };
  const view = () => g.session.surface.nodes.map(seq => g.events[seq].data);
  function request() {
    const registry = reload();
    const client = createReplayClient(registry, g.client.hub);
    const next = { ...g.next, messages: structuredClone(view()) };
    const follow = { request: next, packet: textPacket(g.session.id, next.model, next.messages) };
    const args = { current: g.session, next, follow, registry, responseId: "resumed", probe: client.probe,
      send(input) {
        client.sends.push(input);
        return [{ type: "delta", text: "resumed-answer" }, { type: "done", finishReason: "stop" }];
      } };
    const run = () => g.transfer.resume(args);
    return { registry, client, args, run };
  }
  return { f, g, reload, request, append, view };
}

for (const pressure of [false, true]) for (const failure of ["before", "create", "stream", "save"]) {
  test("双端压缩：候选失败后短历史 " + (pressure ? "压力" : "手动") + " " + failure, async t => {
    const { f, g, reload, request, append, view } = await failedSwitch(t, failure, pressure);
    let r = request();
    if (failure !== "before") {
      assert.equal((await r.run()).reason, "unconfirmed");
      assert.equal(r.client.probes.length + r.client.sends.length, 0);
      assertShortIntact(f, g);
      append(user("separate-follow-up"));
      r = request();
    }
    const result = await r.run();
    assert.equal(result.reason ?? result.committed, "text");
    assert.equal(result.skipped, failure !== "before");
    assert.deepEqual(r.client.probes, [f.short.jamId]);
    assert.deepEqual(r.client.sends, [{ jamId: f.short.jamId,
      text: failure === "before" ? "second-question" : "separate-follow-up" }]);
    assert.equal((await r.run()).reason, "consumed");
    assert.equal((await request().run()).reason, "consumed");
    const disk = reload();
    const current = disk.getResponse("resumed");
    assert.ok(current && current === disk.getResponse("short") && current === disk.getResponse("later-0")
      && current.jamId === f.short.jamId && current.generation === f.short.generation);
    assert.ok(!disk.getResponse("old") && !disk.getResponse("second") && !current.rotationHistoryComplete);
    assert.equal(current.sentCount, view().length);
    assert.equal(current.prefixHash, hashMessages(readPacket(r.args.follow.packet, "main").messages));
    assert.equal(current.replyHash, replyDigest(reply(result.text)));
    assert.equal(current.previousPrefixHash, f.short.prefixHash);
    assert.equal(attempts(f).length, 2);
    append(reply(result.text));
    append(user("ordinary-again"));
    const after = createReplayClient(disk);
    const { messages, model } = readPacket(textPacket(g.session.id, "main", view()), "main");
    const events = await after.turn(f.scope, { messages, model }, "last");
    assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
    assert.deepEqual(after.sends, [{ jamId: current.jamId, text: "ordinary-again" }]);
    assert.equal(after.creates.length + r.client.creates.length + g.counts.settlements, 0);
    assert.equal(reload().getResponse("last")?.jamId, current.jamId);
  });
}

for (const [name, change] of [
  ["相同会话名称的另一实例", ({ args }) => { args.current = { ...args.current }; }],
  ["新调用借用旧请求", ({ args }) => { args.follow.request = { ...args.next }; }],
  ["改写检查点来源", ({ g }) => { g.events[g.session.surface.nodes[1]].data.source.kind = "user"; }],
  ["改写覆盖范围", ({ g }) => { g.events[g.session.surface.nodes[1]].surfaceOp.endSeq++; }],
  ["同文保留区换号", ({ g }) => { g.session.surface.nodes[2] = 1; }],
  ["替换换代", ({ g }) => { g.session.surface.replaceGeneration++; }],
  ["同文环境快照", ({ g }) => { g.events.at(-1).data.source.kind = "runtime"; }],
  ["追加节点来自旧事件", ({ g }) => { g.events.at(-1).sourceEventSeqs = [1]; }],
  ["同文重复替换", ({ g }) => { g.events.at(-1).surfaceOp = { op: "replace" }; }],
  ["调用中途换模型", ({ args }) => { args.next.model = "different"; }],
  ["改写系统约束", ({ args }) => { args.follow.packet.body.messages[0].content = "other"; }],
  ["伪造用途头", ({ args }) => { args.follow.packet.headers["x-deepseek-harness-compact"] = "1"; }],
  ["额外工具表", ({ args }) => { args.follow.packet.body.tools = readTools; }],
  ["未转发的工具历史", ({ args }) => { args.next.toolHistory = [{}]; }],
  ["追加两次用户输入", ({ append }) => { append(user("another")); }],
  ["超过发送上限", ({ g, args }) => {
    const text = "x".repeat(1_000_001);
    for (const m of [g.events.at(-1).data, args.next.messages.at(-1), args.follow.packet.body.messages.at(-1)])
      m.content = blocks(text);
  }],
  ["原支代次变化", ({ registry }) => { registry.getResponse("short").generation++; }],
  ["换掉原支答复", ({ registry }) => { registry.getResponse("short").replyHash = replyDigest(reply("other")); }],
  ["已有待处理工具", ({ registry }) => { registry.getResponse("short").heldTool = true; }],
  ["隧道已有预留", ({ client }) => { client.hub.invocations.hasPendingForJam = () => true; }],
  ["缺原引用", ({ registry }) => { registry.responses.delete("short"); }],
  ["引用已被占用", ({ args }) => { args.responseId = "later-0"; }],
  ["复用首次切换失效的引用", ({ args }) => { args.responseId = "old"; }],
  ["复用失败的候选引用", ({ args }) => { args.responseId = "second"; }],
  ["已取消", ({ args }) => { args.next.signal = AbortSignal.abort(); }],
]) {
  test("双端压缩：候选失败后短历史探测前拒绝" + name, async t => {
    const h = await failedSwitch(t, "create", true);
    h.append(user("additional"));
    const r = h.request();
    change({ ...h, ...r });
    assert.ok((await r.run()).reason);
    assert.equal(r.client.probes.length + r.client.creates.length + r.client.sends.length + h.g.counts.settlements, 0);
    assertShortIntact(h.f, h.g);
    assert.ok(!h.reload().getResponse("resumed"));
  });
}

test("双端压缩：候选失败后短历史只需要当前节点，追加问题不依赖被替换的长历史", async t => {
  const { f, g, request, append } = await failedSwitch(t, "before");
  append(user("fresh"));
  const covered = new Set(g.events[g.session.surface.nodes[1]].sourceEventSeqs.slice(2));
  const read = g.session.eventAt;
  g.session.eventAt = seq => {
    if (covered.has(seq)) throw new Error("covered history");
    return read(seq);
  };
  const r = request();
  assert.ok((await r.run()).skipped);
  assert.deepEqual(r.client.sends, [{ jamId: f.short.jamId, text: "fresh" }]);
});

test("双端压缩：候选失败后短历史不能把未返回的原调用当成明确重试", async t => {
  const { f, g, request } = await failedSwitch(t, "before");
  const r = request();
  Object.assign(r.args, { next: g.next, follow: g.follow });
  assert.ok((await r.run()).reason);
  assert.equal(r.client.probes.length + r.client.sends.length, 0);
  assertShortIntact(f, g);
});

for (const state of ["running", "waiting", "unknown", "different"]) {
  test("双端压缩：候选失败后短历史原线程复查为 " + state + " 不占位不投递", async t => {
    const { f, g, request } = await failedSwitch(t, "before");
    const r = request();
    r.args.probe = id => state === "different" ? r.client.probe("another") : { ...r.client.probe(id), status: state };
    assert.equal((await r.run()).reason, "state");
    assert.equal(r.client.probes.length, 1);
    assert.equal(r.client.sends.length, 0);
    assert.equal(attempts(f).length, 1);
    assertShortIntact(f, g);
  });
}

test("双端压缩：候选失败后短历史原通道失联，独立通道不能认领已有占位", async t => {
  const { f, g, request, append } = await failedSwitch(t, "create", false, true);
  await g.relay.close();
  append(user("fresh"));
  const r = request();
  assert.ok((await r.run()).reason);
  assert.equal(r.client.probes.length + r.client.sends.length, 0);
  const other = await nextReplacement(t, f);
  assert.equal((await other.finish()).reason, "attempted");
  assert.equal((await other.transfer.resume(r.args)).reason, "no_origin");
  assertShortIntact(f, g);
});

test("双端压缩：候选失败后短历史不接管原支待办，也不结算或清除旧工具", async t => {
  const { f, g, request, append } = await failedSwitch(t, "stream");
  append(user("fresh"));
  const hub = g.client.hub;
  const id = f.short.jamId;
  hub.register(id, { clientTools: parseClientTools(readTools) });
  let settled = 0;
  assert.ok(hub.hold(id, { handler: "read", params: { path: "sample.txt" }, invocationId: "prior",
    respond: () => { settled++; } }).held);
  const r = request();
  assert.equal((await r.run()).reason, "unavailable");
  assert.ok(hub.hasPending(id));
  assert.equal(r.client.probes.length + r.client.sends.length + g.counts.settlements + settled, 0);
  assertShortIntact(f, g);
});

for (const phase of ["probe", "send"]) {
  test("双端压缩：候选失败后短历史在 " + phase + " 期间原支由另一实例推进", async t => {
    const { f, g, request, append, reload } = await failedSwitch(t, "create");
    append(user("fresh"));
    const r = request();
    const run = r.args[phase];
    r.args[phase] = async input => {
      const result = run(input);
      const messages = [...readPacket(f.previous, "main").messages, f.previousReply, user("other")];
      await f.client.turn(f.scope, { model: "main", messages }, "other");
      return result;
    };
    assert.equal((await r.run()).reason, phase === "probe" ? "unavailable" : "binding");
    assert.equal(r.client.sends.length, Number(phase === "send"));
    const disk = reload();
    assert.ok(disk.getResponse("other") === disk.getResponse("short") && !disk.getResponse("resumed"));
    assert.ok(!r.registry.getResponse("short").busy && !g.counts.settlements);
  });
}

for (const failure of ["send", "timeout", "stream", "tool", "save"]) {
  test("双端压缩：候选失败后短历史恢复投递后 " + failure + " 不重做", async t => {
    const { f, g, request, append, reload } = await failedSwitch(t, "save", true);
    append(user("fresh"));
    const r = request();
    const send = r.args.send;
    r.args.send = input => {
      const result = send(input);
      if (failure === "send") throw new Error("lost");
      if (failure === "timeout") return new Promise(() => {});
      if (failure === "stream") result.pop();
      if (failure === "tool") return [{ type: "held_tool" }];
      if (failure === "save") r.registry.store.commit = () => { throw new Error("offline"); };
      return result;
    };
    if (failure === "timeout") r.args.timeoutMs = 30;
    assert.equal((await r.run()).reason, { send: "send", timeout: "send", stream: "incomplete", tool: "incomplete", save: "binding" }[failure]);
    assert.equal((await request().run()).reason, "consumed");
    assert.equal(r.client.sends.length, 1);
    const entry = r.registry.getResponse("short");
    assert.ok(!entry.busy && entry.prefixHash === f.short.prefixHash);
    assert.ok(!r.registry.getResponse("resumed") && !reload().getResponse("resumed"));
    assertShortIntact(f, g);
  });
}

test("双端压缩：候选失败后短历史在探测期间只接受一个请求，不能在等待时改变新问题来源", async t => {
  const { f, g, request, append } = await failedSwitch(t, "create");
  append(user("fresh"));
  const r = request();
  const gate = pauseTrial({ trial: r.args }, "probe");
  const pending = r.run();
  await gate.wait(pending);
  try {
    assert.equal((await request().run()).reason, "busy");
    g.events.at(-1).data.source.origin = "other";
    r.args.next.messages.at(-1).source.origin = "other";
  } finally { gate.resume(); }
  assert.equal((await pending).reason, "unavailable");
  assert.equal(r.client.sends.length, 0);
  assertShortIntact(f, g);
});

test("双端压缩：候选失败后短历史创建和原支续发竞争同一位置，只允许一方投递", async t => {
  const { f, request, reload } = await failedSwitch(t, "before");
  const r = request();
  const gate = pauseTrial({ trial: r.args }, "probe");
  const pending = r.run();
  await gate.wait(pending);
  try {
    const other = await nextReplacement(t, f);
    other.trial.create = input => { other.client.create(input); throw new Error("lost"); };
    assert.equal((await other.finish()).reason, "create");
    assert.equal(other.client.creates.length, 1);
  } finally { gate.resume(); }
  assert.equal((await pending).reason, "unavailable");
  assert.equal(r.client.sends.length, 0);
  const later = await nextReplacement(t, f);
  assert.equal((await later.finish()).reason, "attempted");
  assert.equal((await later.transfer.resume(request().args)).reason, "no_origin");
  assert.deepEqual(later.activity(), [0, 0, 0, 0, 0]);
  assert.ok(!reload().getResponse("resumed"));
});

// 复现 AgentLoop 实际入队及落盘的顺序，预留 pre-step 压缩位置。
function queueQuestion(session, events, turn, text) {
  const message = { ...user(text), id: "input-" + turn };
  const put = (type, data) => {
    const event = { seq: events.length, type, data };
    events.push(event);
    return event;
  };
  put("agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [structuredClone(message)] });
  put("turn/start", { turn });
  put("agent/inbox/spliced", { target: "next-turn", start: 0, removedCount: 1, inserted: [] });
  return () => {
    put("step/start", { turn, step: 1 });
    const event = put("user/message", message);
    event.surfaceOp = "append";
    session.surface.nodes.push(event.seq);
  };
}

// 不依赖本机安装。模拟会话循环在模型的迭代器内调用 SDK 出口，观察者须同时核对实时帧和持久事件。
async function loopFailure(t, { pressure = false, retry = false, cancel = false, before = false,
  extra, untracked = false, noGap = false } = {}) {
  const f = await shortHistory(t);
  const g = await nextReplacement(t, f, { pressure, loop: true });
  const { session, events, trial } = g;
  const old = new AbortController();
  const position = { turn: 3, step: 1 };
  const failure = { code: "INVALID_REQUEST", message: "offline" };
  const put = (type, data) => events.push({ seq: events.length, type, data });
  const first = events.length;
  g.next.signal = old.signal;
  const usage = { type: "usage", usage: {} };
  const finish = { type: "finish", reason: { kind: "error", failure } };
  if (before) trial.probe = id => ({ ...g.client.probe(id), status: "running" });
  trial.create = input => { g.client.create(input); throw new Error("offline"); };
  async function call(request, action, chunks) {
    let result;
    async function* model() {
      result = await action();
      yield* chunks;
    }
    for await (const _ of observeTurn(session, request, model())) {}
    return result;
  }
  const attempts = [];
  async function fail(request, action, chunks) {
    const result = await call(request, action, chunks);
    const stream = chunks.map(chunk => ({ time: 1, chunk: structuredClone(chunk) }));
    const attempt = { ...position, stream };
    attempts.push(attempt);
    if (!noGap) put("assistant/attempt", attempt);
    return result;
  }
  const failed = await fail(g.next, g.finish, [usage, ...extra ? [extra] : [], ...cancel && !retry ? [] : [finish]]);
  assert.equal(failed.reason, before ? "state" : "create");
  assertShortIntact(f, g);
  const registry = new ConversationRegistry({ store: new FileConversationStore({ dir: f.trial.store.dir }) });
  const client = createReplayClient(registry, g.client.hub);
  const input = next => ({ current: session, next, registry, responseId: "resumed", probe: client.probe,
    follow: { request: next, packet: textPacket(session.id, next.model, next.messages) },
    send(item) {
      client.sends.push(item);
      return [{ type: "delta", text: "resumed" }, { type: "done", finishReason: "stop" }];
    } });
  if (retry) {
    const mark = { ...position, retry: 1, retryId: "retry" };
    put("llm/retry", { ...mark, mode: "normal", provider: g.next.provider, failure });
    if (!cancel) {
      put("llm/retry-started", mark);
      const again = { ...g.next };
      const result = await fail(again, () => g.transfer.resume(input(again)), [usage, finish]);
      assert.equal(result.reason, "retry");
      assert.equal(client.probes.length + client.sends.length, 0);
    }
  }
  if (cancel) old.abort({ kind: "user" });
  if (noGap) {
    const seq = events.length;
    events.push({ type: "user/message", seq, surfaceOp: "append", data: user("fresh") });
    session.surface.nodes.push(seq);
  } else {
    put("step/end", { ...position });
    put("turn/end", { turn: 3, reason: cancel ? { kind: "aborted", reason: { kind: "user" } } : { kind: "error", error: failure } });
    queueQuestion(session, events, 4, "fresh")();
  }
  const next = { ...g.next, signal: new AbortController().signal,
    messages: structuredClone(session.surface.nodes.map(seq => events[seq].data)) };
  const args = input(next);
  const resume = () => g.transfer.resume(args);
  const run = () => untracked ? resume() : call(next, resume, []);
  const gap = events.slice(first);
  return { g, f, args, client, run, attempts, gap, registry, old, next };
}

for (const pressure of [false, true]) for (const [name, options] of [
  ["模型报错", {}], ["重试失败", { retry: true }], ["用户取消", { cancel: true }],
  ["等待重试时取消", { cancel: true, retry: true }], ["原线程忙时自动重试", { before: true, retry: true }],
]) {
  test("双端压缩：轮次边界 " + (pressure ? "压力" : "手动") + name + "，仅投递后续新问题", async t => {
    const { f, g, client, run, registry, args } = await loopFailure(t, { ...options, pressure });
    const result = await run();
    assert.equal(result.reason ?? result.committed, "text");
    assert.ok(result.skipped);
    assert.deepEqual(client.sends, [{ jamId: f.short.jamId, text: "fresh" }]);
    assert.deepEqual(client.probes, [f.short.jamId]);
    assert.equal(g.counts.settlements + client.creates.length, 0);
    assert.equal((await g.transfer.resume(args)).reason, "consumed");
    const disk = new ConversationRegistry({ store: registry.store });
    assert.equal(disk.getResponse("resumed"), disk.getResponse("short"));
    assert.equal(disk.getResponse("resumed").jamId, f.short.jamId);
    assert.equal(disk.getResponse("second"), undefined);
  });
}

for (const [name, options, change] of [
  ["失去模型出口", { untracked: true }],
  ["无轮次直接追加", { noGap: true }],
  ["文本流已部分交付", { extra: { type: "text-delta" } }],
  ["工具片段已交付", { extra: { type: "tool-call-delta" } }],
  ["推理片段不能忽略", { extra: { type: "reasoning-delta" } }],
  ["尝试记录中删除已交付的片段", { extra: { type: "text-delta" } }, h => h.attempts[0].stream.splice(1, 1)],
  ["缺结束帧", {}, h => h.attempts[0].stream.pop()],
  ["报错后补造成功", {}, h => { h.gap[2].data.reason.kind = "completed"; }],
  ["不同模型错误", {}, h => { h.gap[2].data.reason.error.code = "OTHER"; }],
  ["取消来源为父进程", { cancel: true }, h => { h.gap[2].data.reason.reason.kind = "parent"; }],
  ["等待重试改成已启动", { cancel: true, retry: true }, h => { h.gap[1].type = "llm/retry-started"; }],
  ["重试缺少来源", { retry: true }, h => { h.gap[1].data.retryId = ""; }],
  ["重试编号不一致", { retry: true }, h => { h.gap[2].data.retryId = "other"; }],
  ["重试来自不同模型供应商", { retry: true }, h => { h.gap[1].data.provider = "other"; }],
  ["重试重复消费原尝试", { retry: true }, h => { h.gap[3].seq = h.gap[0].seq; }],
  ["额外的工具事件", {}, h => { h.gap[0].type = "tool/result"; }],
  ["中断答复", {}, h => { h.gap[0].type = "assistant/message"; }],
  ["步骤错位", {}, h => { h.gap[1].data.step++; }],
  ["没有关闭原轮", {}, h => { h.gap[2].type = "turn/start"; }],
  ["新一轮编号跳跃", {}, h => { h.gap.at(-4).data.turn++; h.gap.at(-2).data.turn++; }],
  ["来自下一步插队", {}, h => { h.gap.at(-5).data.target = "next-step"; }],
  ["未取出原消息", {}, h => { h.gap.at(-3).data.removedCount = 0; }],
  ["同文错位入队", {}, h => { h.gap.at(-5).data.inserted[0].id = "other"; }],
  ["复用旧用户编号", {}, h => {
    for (const m of [h.gap.at(-5).data.inserted[0], h.gap.at(-1).data, h.next.messages.at(-1)]) m.id = "input-3";
  }],
  ["改写原轮入队", {}, h => { h.g.events[h.gap[0].seq - 6].data.inserted[0].id = "other"; }],
  ["有旧调用等待结束", {}, h => { h.g.client.hub.invocations.hasPendingForJam = () => true; }],
  ["原始请求未声明的工具历史", {}, h => { h.next.toolHistory = [{}]; }],
  ["取消本次新请求", {}, h => { h.next.signal = AbortSignal.abort(); }],
  ["请求对象已更换", {}, h => { h.args.next = h.args.follow.request = { ...h.next }; }],
]) {
  test("双端压缩：轮次边界拒绝" + name, async t => {
    const h = await loopFailure(t, options);
    change?.(h);
    assert.ok((await h.run()).reason);
    assert.equal(h.client.probes.length + h.client.sends.length + h.client.creates.length + h.g.counts.settlements, 0);
    assertShortIntact(h.f, h.g);
  });
}

for (const phase of ["probe", "send"]) {
  test("双端压缩：轮次边界在 " + phase + " 期间重写重试来源", async t => {
    const h = await loopFailure(t, { retry: true });
    const action = h.args[phase];
    h.args[phase] = input => {
      h.gap[1].data.retryId = h.gap[2].data.retryId = "other";
      return action(input);
    };
    assert.ok((await h.run()).reason);
    assert.equal(h.client.sends.length, Number(phase === "send"));
    assert.ok(!h.registry.getResponse("resumed") && !h.registry.getResponse("short").busy);
    assertShortIntact(h.f, h.g);
  });
}

function pauseTrial(f, step) {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const original = f.trial[step];
  f.trial[step] = async input => {
    const value = await original(input);
    started.resolve();
    await release.promise;
    return value;
  };
  return {
    wait: result => Promise.race([started.promise, result.then(() => assert.fail("未进入 " + step))]),
    resume: release.resolve,
  };
}

function diskResult(f) {
  const registry = new ConversationRegistry({ store: new FileConversationStore({ dir: f.trial.store.dir }) });
  return ["old", "short", "second"].map(id => registry.getResponse(id)?.jamId);
}

function attempts(f) {
  return readdirSync(f.trial.store.dir).filter(name => name.endsWith(".attempt"));
}

async function freshAttempt(t, source, options) {
  const f = await trialCase(t, { reload: source, responseId: "second", ...options });
  assert.ok((await f.open()).generated);
  const result = await f.finish();
  assert.equal((await f.finish()).reason, "consumed");
  assert.equal(f.seen.summaries.length, 1);
  if (!result.committed) f.intact();
  return { f, result };
}

test("双端压缩：跨实例同时探测，一方创建尚未返回，另一通道不能再次创建", async t => {
  const a = await trialCase(t, { disk: true });
  const b = await trialCase(t, { reload: a, responseId: "second" });
  assert.ok(a.registry !== b.registry && a.relay !== b.relay && a.source.jamId === b.source.jamId);
  for (const f of [a, b]) assert.ok((await f.open()).generated);
  const probe = pauseTrial(b, "probe"), creating = pauseTrial(a, "create");
  const second = b.finish();
  await probe.wait(second);
  const first = a.finish();
  await creating.wait(first);
  const before = diskResult(a);
  const locked = existsSync(a.trial.store.fileOf(a.source.accountKey) + ".lock");
  probe.resume();
  const other = await second;
  creating.resume();
  const result = await first;
  assert.deepEqual(before, [a.source.jamId, undefined, undefined]);
  assert.equal(locked, false);
  assert.deepEqual([a.seen.probes, b.seen.probes, a.seen.creates.length + b.seen.creates.length,
    [result, other].filter(r => r.committed).length], [1, 1, 1, 1]);
  assert.equal(result.committed, "text");
  assert.equal(other.reason, "attempted");
  assert.deepEqual(diskResult(a), [undefined, a.seen.creates[0].jamId, undefined]);
  assert.equal((await b.finish()).reason, "consumed");
  b.intact();
});

test("双端压缩：跨实例重启后重新核对同源事务，创建结果不明时不再投递", async t => {
  const a = await trialCase(t, { disk: true, disconnect: true });
  assert.ok((await a.open()).generated);
  const creating = pauseTrial(a, "create");
  const first = a.finish();
  await creating.wait(first);
  await a.relay.close();
  assert.equal((await first).reason, "create");
  assert.equal((await a.finish()).reason, "consumed");
  a.intact();
  const b = await trialCase(t, { reload: a, responseId: "second" });
  assert.ok((await b.open()).generated);
  const second = await b.finish();
  creating.resume();
  assert.deepEqual([a.seen.creates.length, b.seen.creates.length, Number(Boolean(second.committed))], [1, 0, 0]);
  assert.equal(second.reason, "attempted");
  assert.equal(b.seen.probes, 0);
  assert.deepEqual(diskResult(a), [a.source.jamId, undefined, undefined]);
  assert.equal((await b.finish()).reason, "consumed");
  b.intact();
});

test("双端压缩：跨实例创建进程直接退出，另一进程重建通道也不能再建，普通同文追问仍可用", async t => {
  const a = await trialCase(t, { disk: true });
  const { dir } = a.trial.store;
  const snapshot = a.trial.store.fileOf(a.source.accountKey);
  const before = readFileSync(snapshot);
  assert.equal(JSON.parse(before).version, 1);
  // 子进程从原轮独立开始观察，进入模拟创建后直接退出，不执行宿主 finally。
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { transferCase } from "./tests/fixtures/dsh-compaction.mjs";
    import { createCompactionRelay } from "./scripts/experiments/dsh-compaction/relay.mjs";
    import { createReplayClient } from "./scripts/experiments/dsh-compaction/trial.mjs";
    import { FileConversationStore } from "./src/capy/adapters/capy/conversation-store.mjs";
    import { ToolBridgeHub } from "./src/capy/application/tool-bridge.mjs";
    const relay = createCompactionRelay();
    try {
      const trial = {
        reload: true, store: new FileConversationStore({ dir: process.argv[1] }),
        hub: new ToolBridgeHub(), responseId: "short",
        summarize: () => ({ text: "fact", finishReason: "stop" }),
        probe: id => client.probe(id),
        create(input) {
          client.create(input);
          if (client.creates.length === 1 && client.probes.length === 1) process.exit(42);
        },
      };
      const f = transferCase(relay, process.argv[2], trial);
      const client = createReplayClient(f.input.registry, trial.hub);
      await f.seed();
      await f.open();
      await f.finish();
    } finally { await relay.close(); }
  `, dir, a.session.id], { cwd: new URL("../", import.meta.url), timeout: 15000, windowsHide: true });
  assert.equal(child.status, 42);
  assert.ok(before.equals(readFileSync(snapshot)));
  const files = attempts(a);
  assert.equal(files.length, 1);
  assert.match(files[0], /^trial-[a-f0-9]{32}\.attempt$/u);
  assert.match(readFileSync(join(dir, files[0]), "utf8"), /^[a-f0-9]{32}$/u);
  const { f, result } = await freshAttempt(t, a);
  assert.equal(result.reason, "attempted");
  assert.equal(f.seen.creates.length, 0);
  assert.deepEqual(diskResult(a), [a.source.jamId, undefined, undefined]);
  const messages = [...f.before.slice(0, -1), user("new")];
  const events = await f.client.turn(f.scope, { messages, model: "main" }, "normal");
  assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
  assert.deepEqual(f.seen.sends, [{ jamId: a.source.jamId, text: "new" }]);
  assert.equal(f.seen.creates.length, 0);
  assert.equal(f.registry.getResponse("normal"), f.entry);
});

test("双端压缩：跨实例已占位但在投递前取消，重新核对后可创建一次", async t => {
  const a = await trialCase(t, { disk: true, tool: true });
  const controller = new AbortController();
  a.next.signal = controller.signal;
  const matches = a.registry.matchesDisk.bind(a.registry);
  a.registry.matchesDisk = (...args) => {
    if (attempts(a).length) controller.abort();
    return matches(...args);
  };
  assert.ok((await a.open()).generated);
  assert.equal((await a.finish()).reason, "reservation");
  assert.ok(controller.signal.aborted);
  assert.equal(a.seen.creates.length + a.hub.contexts.size, 0);
  assert.equal(attempts(a).length, 0);
  a.intact();
  const { f, result } = await freshAttempt(t, a);
  assert.equal(result.committed, "text");
  assert.equal(f.seen.creates.length, 1);
  assert.deepEqual(diskResult(a), [undefined, undefined, f.seen.creates[0].jamId]);
});

for (const failure of ["create", "timeout", "cancel", "stream", "save", "tool-save"]) {
  test("双端压缩：跨实例在创建回调开始后保留占位 " + failure, async t => {
    const a = await trialCase(t, { disk: true, tool: failure === "tool-save" });
    const create = a.trial.create;
    const delayed = Promise.withResolvers();
    if (failure === "timeout") a.trial.timeoutMs = 30;
    a.trial.create = async input => {
      const candidate = await create(input);
      if (failure === "create") throw new Error("lost");
      if (failure === "timeout") await delayed.promise;
      if (failure === "cancel") a.next.signal = AbortSignal.abort();
      if (failure === "stream") candidate.events.pop();
      if (failure.endsWith("save")) a.trial.store.commit = () => { throw new Error("offline"); };
      return candidate;
    };
    assert.ok((await a.open()).generated);
    const result = await a.finish();
    assert.equal(result.reason, failure.endsWith("save") ? "binding" : failure === "stream" ? "incomplete" : "create");
    a.intact();
    assert.equal(a.seen.creates.length, 1);
    assert.ok(!a.hub.hasPending(a.seen.creates[0].jamId));
    const { f, result: next } = await freshAttempt(t, a);
    delayed.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(next.reason, "attempted");
    assert.equal(f.seen.probes + f.seen.creates.length + f.seen.settlements.length, 0);
    assert.deepEqual(diskResult(a), [a.source.jamId, undefined, undefined]);
  });
}

test("双端压缩：跨实例同一原支换事务不能抢占，换代后相同历史可独立切换", async t => {
  const a = await trialCase(t, { disk: true });
  a.trial.create = input => { a.client.create(input); throw new Error("lost"); };
  assert.ok((await a.open()).generated);
  assert.equal((await a.finish()).reason, "create");
  const b = await freshAttempt(t, a, { compactionId: "other-transaction" });
  assert.equal(b.result.reason, "conflict");
  assert.equal(b.f.seen.creates.length, 0);
  assert.equal(attempts(a).length, 1);
  const { generation, lastUsed, ...patch } = a.source;
  const current = a.registry.bind(a.source.key, patch);
  // 同一历史换代后必须使用新引用，原引用不能改指新节点。
  a.registry.bindResponse("renewed", current);
  assert.equal(a.registry.getResponse("old"), undefined);
  assert.ok(current.generation > generation);
  assert.ok(current.revision > a.source.revision);
  const c = await freshAttempt(t, a, { sourceResponseId: "renewed" });
  assert.equal(c.f.source.prefixHash, a.source.prefixHash);
  assert.equal(c.f.source.generation, current.generation);
  assert.equal(c.result.committed, "text");
  assert.equal(c.f.seen.creates.length, 1);
  assert.equal(c.f.registry.getResponse("renewed"), undefined);
  assert.equal(attempts(a).length, 2);
  assert.deepEqual(diskResult(a), [undefined, undefined, c.f.seen.creates[0].jamId]);
});

for (const broken of ["", "x".repeat(32)]) {
  test("双端压缩：跨实例不能覆盖" + (broken ? "损坏" : "未写完") + "的占位", async t => {
    const a = await trialCase(t, { disk: true });
    a.trial.create = () => { throw new Error("lost"); };
    assert.ok((await a.open()).generated);
    assert.equal((await a.finish()).reason, "create");
    const file = join(a.trial.store.dir, attempts(a)[0]);
    writeFileSync(file, broken);
    const { f, result } = await freshAttempt(t, a);
    assert.equal(result.reason, "reservation");
    assert.equal(f.seen.probes + f.seen.creates.length, 0);
    assert.equal(readFileSync(file, "utf8"), broken);
    assert.deepEqual(diskResult(a), [a.source.jamId, undefined, undefined]);
  });
}

test("双端压缩：跨实例旧快照缺持久代次时，不用重载后临时补出的代次创建", async t => {
  const a = await trialCase(t, { disk: true });
  const file = a.trial.store.fileOf(a.source.accountKey);
  const doc = JSON.parse(readFileSync(file, "utf8"));
  delete doc.entries[0].generation;
  writeFileSync(file, JSON.stringify(doc));
  const { f, result } = await freshAttempt(t, a);
  assert.equal(result.reason, "reservation");
  assert.equal(f.seen.probes + f.seen.creates.length, 0);
  assert.equal(attempts(a).length, 0);
  assert.deepEqual(diskResult(a), [a.source.jamId, undefined, undefined]);
});

test("双端压缩：跨实例探测期间新引用已被占用，创建前拒绝且不改写引用", async t => {
  const a = await trialCase(t, { disk: true });
  const b = new ConversationRegistry({ store: new FileConversationStore({ dir: a.trial.store.dir }) });
  a.trial.probe = id => {
    b.bindResponse("short", b.getResponse("old"));
    return a.client.probe(id);
  };
  assert.ok((await a.open()).generated);
  assert.equal((await a.finish()).reason, "reservation");
  assert.equal(a.seen.creates.length + attempts(a).length, 0);
  assert.deepEqual(diskResult(a), [a.source.jamId, a.source.jamId, undefined]);
  a.intact();
});

test("双端压缩：跨实例竞争不能取得候选工具，原桥可交付回填一次", async t => {
  const a = await trialCase(t, { disk: true, tool: true });
  assert.ok((await a.open()).generated);
  const creating = pauseTrial(a, "create");
  const first = a.finish();
  await creating.wait(first);
  const jamId = a.seen.creates[0].jamId;
  assert.ok(a.hub.hasPending(jamId));
  let b;
  try {
    b = await freshAttempt(t, a, { tool: true });
  } finally {
    creating.resume();
  }
  const result = await first;
  assert.equal(b.result.reason, "attempted");
  assert.equal(b.f.seen.creates.length + b.f.seen.probes + b.f.hub.contexts.size, 0);
  assert.equal(result.committed, "tool");
  assert.equal(result.calls.length, 1);
  assert.deepEqual(diskResult(a), [undefined, jamId, undefined]);
  assert.equal(a.seen.settlements.length, 0);
  const messages = [...readPacket(a.follow.packet, "main").messages,
    { role: "assistant", content: "", toolCalls: result.calls },
    { role: "tool", toolCallId: result.calls[0].id, content: "ok" }];
  const events = await a.client.turn(a.scope, { messages, model: "main", tools: readTools }, "returned");
  assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
  assert.deepEqual(a.seen.settlements, [true]);
  assert.equal(a.seen.creates.length, 1);
  assert.equal(a.seen.sends.length + b.f.seen.settlements.length, 0);
  assert.equal(a.registry.getResponse("returned")?.jamId, jamId);
});

test("双端压缩：隔离摘要只生成一次，原锁可用，核对后以短输入提交并使旧引用失效", async t => {
  const f = await trialCase(t);
  const { registry, source, seen } = f;
  const opened = await f.open();
  assert.equal(opened.generated?.text, "fact");
  assert.equal(seen.summaries.length, 1);
  assert.deepEqual(Object.keys(seen.summaries[0]).sort(), ["messages", "model"]);
  assert.equal(seen.summaries[0].model, "summary");
  assert.ok(seen.summaries[0].messages.length === f.request.messages.length);
  assert.equal((await f.open()).reason, "consumed");
  assert.equal(seen.summaries.length, 1);
  assert.equal(seen.probes + seen.creates.length, 0);
  const lease = await registry.acquire(source.key);
  assert.ok(lease.isCurrent());
  lease.release();
  f.intact();
  const result = await f.finish();
  assert.equal(result.committed, "text");
  assert.equal(result.text, "short-answer");
  assert.equal(seen.creates.length, 1);
  assert.equal(seen.probes, 1);
  assert.equal(seen.sends.length, 0);
  const current = registry.getResponse("short");
  assert.ok(current && current === registry.get(source.key) && current.generation > source.generation);
  assert.equal(registry.getResponse("old"), undefined);
  assert.equal(current.jamId, seen.creates[0].jamId);
  assert.ok(!current.busy && !current.heldTool && current.replyHash === replyDigest(reply(result.text)));
  const wire = readPacket(f.follow.packet, "main");
  assert.ok(current.sentCount === wire.messages.length && current.prefixHash === hashMessages(wire.messages));
  assert.equal(seen.creates[0].modelId, "main");
  const prompt = seen.creates[0].message;
  assert.ok(prompt === buildPrompt(wire.messages, { allowTruncation: false, nonce: "offline-check" }));
  assert.ok(!prompt.includes("old-segment") && !prompt.includes("task"));
  for (const word of ["rules", "fact", "recent", "three", "new"]) assert.equal(prompt.split(word).length, 2);
  assert.equal((await f.finish()).reason, "consumed");
  assert.equal(seen.creates.length, 1);
});

for (const [name, change] of [
  ["摘要生成抛错", f => { f.trial.summarize = () => { throw new Error("offline"); }; }],
  ["摘要生成超时", f => { f.trial.summarize = () => { throw new DOMException("offline", "TimeoutError"); }; }],
  ["模型输出截断", f => { f.trial.summarize = () => ({ text: "fact", finishReason: "length" }); }],
  ["模型返回不同摘要", f => { f.trial.summarize = () => ({ text: "other", finishReason: "stop" }); }],
  ["摘要模型仅返回空白", f => { f.trial.summarize = () => ({ text: " ", finishReason: "stop" }); }],
  ["保存失败", f => { f.done.data.kind = "error"; }],
  ["缺少命令结果", f => { f.events.pop(); }],
  ["同文替换来源不同", f => { f.next.messages[1].source.kind = "user"; }],
  ["存在同文分支", f => { f.bind("ambiguous", f.sent); }],
  ["追问取消", f => { f.next.signal = AbortSignal.abort(); }],
  ["原桥还有待办", f => { f.hub.register(f.source.jamId, { clientTools: parseClientTools(readTools) }); f.hold(f.source.jamId); }],
  ["存在隧道预留", f => { f.hub.invocations.hasPendingForJam = () => true; }],
  ["原分支有待恢复工具", f => { f.entry.toolRecovery = { invalid: true }; }],
  ["未验证的原输入", f => { f.entry.rotationHistoryComplete = false; }],
  ["原线程状态未知", f => { f.trial.probe = async id => ({ id }); }],
  ["原线程仍在执行", f => { f.trial.probe = async id => ({ id, status: "running" }); }],
  ["等待人工选择", f => { f.trial.probe = async id => ({ id, status: "idle", ask: {} }); }],
  ["探测到另一线程", f => { f.trial.probe = async () => ({ id: "other", status: "idle" }); }],
  ["探测返回后取消", f => { f.trial.probe = async id => { f.next.signal = AbortSignal.abort(); return { id, status: "idle" }; }; }],
  ["探测期间新增同文分支", f => { f.trial.probe = async id => { f.bind("ambiguous", f.sent); return { id, status: "idle" }; }; }],
  ["等待探测时检查点已换代", f => { f.trial.probe = async id => { f.session.surface.replaceGeneration++; return { id, status: "idle" }; }; }],
  ["等待探测时覆盖了下一轮", f => { f.trial.probe = async id => { f.next.messages.pop(); return { id, status: "idle" }; }; }],
  ["不能沿用上一轮响应编号", f => { f.trial.responseId = "old"; }],
]) {
  test("双端压缩：隔离摘要后禁止创建 " + name, async t => {
    const f = await trialCase(t);
    change(f);
    const opened = await f.open();
    const result = await f.finish();
    assert.ok(opened.reason || result.reason);
    assert.equal(f.seen.creates.length, 0);
    assert.equal(f.seen.settlements.length, 0);
    f.intact();
    assert.equal((await f.finish()).reason, "consumed");
  });
}

test("双端压缩：生成后通道失联不调用候选模型或重放原请求", async t => {
  const f = await trialCase(t, { disconnect: true });
  assert.ok((await f.open()).generated);
  await f.relay.close();
  assert.equal((await f.finish()).reason, "disconnected");
  assert.equal(f.seen.summaries.length, 1);
  assert.equal(f.seen.probes + f.seen.creates.length, 0);
  f.intact();
});

for (const step of ["summarize", "probe", "create", "stream"]) {
  test("双端压缩：模拟模型超时后迟到的结果不能提交 " + step, async t => {
    const f = await trialCase(t);
    const pending = Promise.withResolvers();
    let calls = 0, delayed;
    f.trial.timeoutMs = 25;
    if (step === "stream") {
      const create = f.trial.create;
      f.trial.create = async input => {
        const result = await create(input);
        result.events = (async function* () {
          calls++;
          yield { type: "delta", text: "partial" };
          await pending.promise;
          yield { type: "done", finishReason: "stop" };
        })();
        return result;
      };
    } else {
      const run = f.trial[step];
      f.trial[step] = async input => {
        calls++;
        delayed = await run(input);
        await pending.promise;
        return delayed;
      };
    }
    const opened = await f.open();
    const result = await f.finish();
    assert.equal(calls, 1);
    assert.ok(step === "summarize" ? opened.reason === "generation" : result.reason);
    assert.equal(f.seen.creates.length, Number(step === "create" || step === "stream"));
    f.intact();
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.finish()).reason, "consumed");
    f.intact();
  });
}

for (const size of [2000, 1_000_001]) {
  test("双端压缩：检查点" + (size > 1e6 ? "超过预算不裁剪" : "增大输入") + "时不创建", async t => {
    const f = await trialCase(t);
    for (const message of [f.replacement.data, f.next.messages[1], f.follow.packet.body.messages[1]])
      message.content[0].text = "x".repeat(size);
    assert.ok((await f.open()).generated);
    assert.equal((await f.finish()).reason, "prompt");
    assert.equal(f.seen.probes + f.seen.creates.length, 0);
    f.intact();
  });
}

test("双端压缩：候选待交付的工具被撤下时不提交", async t => {
  const f = await trialCase(t, { tool: true });
  const create = f.trial.create;
  f.trial.create = async input => {
    const candidate = await create(input);
    f.hub.register(input.jamId, { clientTools: [] });
    return candidate;
  };
  assert.ok((await f.open()).generated);
  assert.equal((await f.finish()).reason, "tool");
  assert.equal(f.hub.hasPending(f.seen.creates[0].jamId), false);
  f.intact();
});

test("双端压缩：原轮在隔离摘要期间仍可追问，先前摘要不能覆盖推进后的前缀", async t => {
  const f = await trialCase(t);
  const during = Promise.withResolvers(), resume = Promise.withResolvers();
  const summarize = f.trial.summarize;
  f.trial.summarize = async input => {
    during.resolve();
    await resume.promise;
    return summarize(input);
  };
  const opening = f.open();
  await during.promise;
  const messages = [...f.before.slice(0, -1), user("before-finish")];
  const events = await f.client.turn(f.scope, { model: "main", messages }, "normal");
  resume.resolve();
  assert.ok((await opening).generated);
  assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
  assert.ok((await f.finish()).reason);
  assert.ok(f.registry.getResponse("old") === f.entry && f.registry.getResponse("normal") === f.entry);
  assert.ok(f.entry.prefixHash === hashMessages(messages) && !f.entry.busy);
  assert.deepEqual(f.seen.sends, [{ jamId: f.source.jamId, text: "before-finish" }]);
  assert.equal(f.seen.probes + f.seen.creates.length, 0);
});

test("双端压缩：创建结果不明时不自动再建，重载后原答复仍可用于普通追问", async t => {
  const f = await trialCase(t, { disk: true });
  const create = f.trial.create;
  f.trial.create = async input => { await create(input); throw new Error("offline"); };
  assert.ok((await f.open()).generated);
  assert.equal((await f.finish()).reason, "create");
  assert.equal((await f.finish()).reason, "consumed");
  f.intact();
  const loaded = new ConversationRegistry({ store: f.trial.store });
  const client = createReplayClient(loaded);
  assert.equal(loaded.getResponse("old")?.jamId, f.source.jamId);
  assert.equal(loaded.getResponse("short"), undefined);
  const messages = [...f.before.slice(0, -1), user("after-failure")];
  const events = await client.turn(f.scope, { model: "main", messages }, "normal");
  assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
  assert.equal(f.seen.creates.length, 1);
  assert.equal(client.creates.length, 0);
  assert.deepEqual(client.sends, [{ jamId: f.source.jamId, text: "after-failure" }]);
});

for (const [name, change] of [
  ["创建结果不明", () => { throw new Error("lost"); }],
  ["返回原线程", (v, f) => { v.id = f.source.jamId; }],
  ["返回其他编号", v => { v.id = "other"; }],
  ["返回非设备线程", v => { v.primaryMachine.kind = "cloud"; }],
  ["正文后断流", v => { v.events.pop(); }],
  ["仅推理", v => { v.events = [{ type: "reasoning", text: "thought" }, v.events.at(-1)]; }],
  ["只收到结束", v => { v.events = [v.events.at(-1)]; }],
  ["空正文", v => { v.events = [{ type: "delta", text: " " }, v.events.at(-1)]; }],
  ["输出截断", v => { v.events.at(-1).finishReason = "length"; }],
  ["首轮报错", v => { v.events.push({ type: "done" }); v.events[1] = { type: "error" }; }],
  ["无声明的工具事件", v => { v.events = [{ type: "held_tool" }]; }],
  ["取消", (v, f) => { f.next.signal = AbortSignal.abort(); }],
  ["候选期间已启动新事务", (v, f) => { f.events.push({ type: "compaction/start" }); }],
  ["绑定前失联", async (v, f) => { await f.relay.close(); }],
  ["旧桥迟到待办", (v, f) => { f.hub.register(f.source.jamId, { clientTools: parseClientTools(readTools) }); f.hold(f.source.jamId); }],
  ["原前缀出现同文分支", (v, f) => { f.bind("ambiguous", f.sent); }],
  ["快照保存失败", (v, f) => { f.registry.store = { save() { throw new Error("offline"); } }; }],
]) {
  test("双端压缩：候选回滚保留原映射与引用，只尝试创建一次 " + name, async t => {
    const f = await trialCase(t, { disconnect: name === "绑定前失联" });
    const create = f.trial.create;
    f.trial.create = async input => {
      const candidate = await create(input);
      await change(candidate, f);
      return candidate;
    };
    assert.ok((await f.open()).generated);
    assert.ok((await f.finish()).reason);
    assert.equal((await f.finish()).reason, "consumed");
    f.intact();
    assert.equal(f.seen.creates.length, 1);
    assert.equal(f.seen.settlements.length, 0);
    assert.equal(f.hub.hasPending(f.seen.creates[0].jamId), false);
    const lease = await f.registry.acquire(f.source.key);
    assert.ok(lease.isCurrent());
    lease.release();
  });
}

test("双端压缩：首批工具的绑定失败不会交付，也不留下候选待办", async t => {
  const f = await trialCase(t, { tool: true, disk: true });
  f.trial.store.commit = () => { throw new Error("offline"); };
  assert.ok((await f.open()).generated);
  assert.equal((await f.finish()).reason, "binding");
  f.intact();
  assert.equal(f.seen.creates.length, 1);
  assert.equal(f.hub.hasPending(f.seen.creates[0].jamId), false);
  assert.equal(f.hub.contextOf(f.seen.creates[0].jamId), undefined);
});

for (const tool of [false, true]) {
  test("双端压缩：" + (tool ? "首轮工具绑定后回填" : "首轮正文后新工具回填") + "，重载后追问仍走短线程", async t => {
    const f = await trialCase(t, { tool, disk: true });
    assert.ok((await f.open()).generated);
    const result = await f.finish();
    assert.equal(result.committed, tool ? "tool" : "text");
    const current = f.registry.getResponse("short");
    assert.ok(current && current === f.registry.get(f.source.key) && !current.busy);
    assert.equal(current.heldTool, tool);
    const { jamId } = current;
    const messages = readPacket(f.follow.packet, "main").messages;
    const chat = createReplayClient(f.registry, f.hub, tool ? undefined : f.hold);
    const turn = responseId => chat.turn(f.scope, { model: "main", messages, tools: readTools }, responseId);
    let calls = result.calls;
    if (!tool) {
      messages.push(reply(result.text), user("read-next"));
      const events = await turn("new-read");
      assert.deepEqual(events.map(e => e.type), ["tool"]);
      calls = events[0].calls;
    }
    assert.equal(calls.length, 1);
    assert.ok(f.hub.hasPending(jamId) && f.hub.contextOf(jamId).offeredCallIds.has(calls[0].id));
    assert.equal(f.seen.settlements.length, 0);
    messages.push({ role: "assistant", content: "", toolCalls: calls },
      { role: "tool", toolCallId: calls[0].id, content: "ok" });
    const after = await turn("returned");
    assert.deepEqual(after.map(e => e.type), ["delta", "done"]);
    assert.equal(f.hub.hasPending(jamId), false);
    assert.deepEqual(f.seen.settlements, [true]);
    assert.equal(chat.creates.length, 0);
    assert.equal(chat.sends.length, tool ? 0 : 1);
    assert.ok(chat.sends.every(s => s.jamId === jamId && s.text === "read-next"));
    const loaded = new ConversationRegistry({ store: f.trial.store });
    assert.equal(loaded.getResponse("old"), undefined);
    assert.equal(loaded.getResponse("short")?.jamId, jamId);
    assert.equal(loaded.getResponse("returned")?.jamId, jamId);
    const client = createReplayClient(loaded);
    messages.push(reply("ok"), user("one-more"));
    const events = await client.turn(f.scope, { model: "main", messages }, "later");
    assert.deepEqual(events.map(e => e.type), ["delta", "done"]);
    assert.equal(client.creates.length, 0);
    assert.deepEqual(client.sends, [{ jamId, text: "one-more" }]);
    assert.equal(loaded.getResponse("later")?.jamId, jamId);
    assert.equal((await f.finish()).reason, "consumed");
    assert.equal(f.seen.creates.length, 1);
    assert.deepEqual(f.seen.settlements, [true]);
  });
}

for (const when of ["probe", "create"]) {
  test("双端压缩：另一个实例在 " + when + " 时推进磁盘映射，旧实例不覆盖新进度", async t => {
    const f = await trialCase(t, { disk: true });
    const other = new ConversationRegistry({ store: f.trial.store });
    const run = f.trial[when];
    f.trial[when] = async input => {
      const result = await run(input);
      const current = other.getResponse("old");
      assert.ok(other.bindIfCurrent(current.key, current, { replyHash: replyDigest(reply("changed")) }));
      return result;
    };
    assert.ok((await f.open()).generated);
    assert.ok((await f.finish()).reason);
    f.intact();
    assert.equal(f.seen.creates.length, when === "create" ? 1 : 0);
    const disk = new ConversationRegistry({ store: f.trial.store });
    assert.equal(disk.getResponse("short"), undefined);
    assert.ok(disk.getResponse("old")?.replyHash === replyDigest(reply("changed")));
  });
}
