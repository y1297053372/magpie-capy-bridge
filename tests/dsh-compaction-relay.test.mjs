import assert from "node:assert/strict";
import test from "node:test";
import { createCompactionInbox, readPacket, sdkPacket } from "../scripts/experiments/dsh-compaction/inbox.mjs";
import { createCompactionRelay } from "../scripts/experiments/dsh-compaction/relay.mjs";

const purpose = "x-deepseek-harness-compact";
const msg = (content, role = "user") => ({ role, content });
const reply = text => msg(text, "assistant");
const blocks = messages => messages.map(({ role, content }) => ({ role, content: [{ type: "text", text: content }] }));

// 直接测试接收端时，send 表示来自专用父进程通道的一帧。普通请求体不能选择操作或提供提交依据。
function sample(id = "one") {
  const packet = (messages, compact = false) => ({
    headers: { "x-session-id": id, ...compact && { [purpose]: "1" } },
    body: { model: compact ? "summary" : "main", messages },
  });
  const old = [msg("first"), reply("one"), msg("second"), reply("two")];
  const recent = [msg("latest"), reply("three")];
  const previous = packet([...old, recent[0]]);
  const summary = packet([...old, msg("summarize")], true);
  const follow = packet([msg("fact"), ...recent, msg("next")]);
  const scope = readPacket(previous, "main").key;
  const origin = { key: scope, generation: 1 };
  const seed = { action: "seed", packet: previous, reply: recent[1], origin };
  const open = { action: "open", scope, packet: summary, origin };
  const finish = { action: "finish", packet: follow, expected: blocks(follow.body.messages), evidence: { covered: 4, retained: 3 } };
  return { seed, open, finish };
}

function opened(options) {
  const send = createCompactionInbox(options);
  const f = sample();
  assert.equal(send(f.seed).seeded, true);
  const { ticket } = send(f.open);
  assert.ok(ticket);
  f.finish.ticket = ticket;
  return { ...f, send };
}

test("双端压缩：同文两会话交错到达，先完成第二个，重放均不再核对", () => {
  const a = opened();
  const b = sample("two");
  a.send(b.seed);
  b.finish.ticket = a.send(b.open).ticket;
  assert.ok(b.finish.ticket && b.finish.ticket !== a.finish.ticket);
  assert.deepEqual(a.send(b.finish), { matched: true });
  assert.deepEqual(a.send(a.finish), { matched: true });
  for (const f of [a, b]) assert.deepEqual(a.send(f.finish), { reason: "unknown" });
});

test("双端压缩：真实子进程只读原轮，结束后不接受下一条消息", async t => {
  const relay = createCompactionRelay();
  t.after(() => relay.close());
  const { packet, reply, origin } = sample().seed;
  assert.deepEqual(await relay.seed(packet, reply, origin), { seeded: true });
  await relay.close();
  assert.deepEqual(await relay.seed(packet, reply, origin), { reason: "disconnected" });
});

test("双端压缩：通道关闭时已发出的多个请求均结束，不等待下一进程应答", async () => {
  const relay = createCompactionRelay();
  const { packet, reply, origin } = sample().seed;
  const sends = [relay.seed(packet, reply, origin), relay.seed(packet, reply, origin)];
  await relay.close();
  assert.deepEqual(await Promise.all(sends), [{ reason: "disconnected" }, { reason: "disconnected" }]);
});

test("双端压缩：SDK 只取路由相关字段，额外请求头不能携带提交依据", () => {
  const headers = new Headers({ "x-session-id": "one", [purpose]: "1", "x-commit": "success", "x-other": "ignore" });
  assert.deepEqual(Object.keys(sdkPacket(headers, {}).headers), ["x-session-id", purpose]);
});

test("双端压缩：不能用工具答复初始化纯文本原轮", () => {
  const { seed } = sample();
  seed.reply.toolCalls = [{}];
  assert.deepEqual(createCompactionInbox()(seed), { reason: "reply" });
});

test("双端压缩：接收端有两支同样吻合，不能凭父进程指定的分支认领", () => {
  const a = opened();
  a.send({ ...a.seed, origin: { key: "fork", generation: 2 } });
  assert.deepEqual(a.send(a.finish), { reason: "branch" });
});

test("双端压缩：同一会话的其他分支更新不能覆盖正在核对的分支", () => {
  const a = opened();
  const other = structuredClone(a.seed);
  other.origin = { key: "fork", generation: 2 };
  other.packet.body.messages.at(-1).content = "different";
  assert.ok(a.send(other).seeded);
  assert.deepEqual(a.send(a.finish), { matched: true });
});

test("双端压缩：同一作用域只容纳一个摘要，遇到另一作用域满额也不驱逐", () => {
  const a = opened({ limit: 1 });
  assert.deepEqual(a.send(a.open), { reason: "busy" });
  const b = sample("two");
  a.send(b.seed);
  assert.deepEqual(a.send(b.open), { reason: "capacity" });
  assert.ok(a.send(a.finish).matched);
  assert.ok(a.send(b.open).ticket);
});

test("双端压缩：新宿主加载相同历史也不能使用旧通道的编号", () => {
  const a = opened(), b = opened();
  assert.deepEqual(b.send(a.finish), { reason: "unknown" });
  assert.ok(b.send(b.finish).matched);
});

test("双端压缩：过期边界拒绝迟到续轮，旧撤销不影响新一轮", () => {
  let time = 0;
  const a = opened({ now: () => time, ttlMs: 5 });
  time = 5;
  assert.deepEqual(a.send(a.finish), { reason: "expired" });
  const next = a.send(a.open);
  assert.ok(next.ticket);
  assert.deepEqual(a.send({ action: "cancel", ticket: a.finish.ticket }), { reason: "unknown" });
  assert.ok(a.send({ ...a.finish, ticket: next.ticket }).matched);
});

test("双端压缩：没收到结束帧时，过期项在下次申请时释放容量", () => {
  let time = 2;
  const a = opened({ now: () => time, ttlMs: 10, limit: 1 });
  time = 13;
  const b = sample("two");
  a.send(b.seed);
  assert.ok(a.send(b.open).ticket);
  assert.deepEqual(a.send(a.finish), { reason: "unknown" });
});

for (const [name, change, reason] of [
  ["下轮串到另一会话", a => { a.finish.packet = sample("two").finish.packet; }, "routing"],
  ["续轮误用摘要模型", a => { a.finish.packet.body.model = "summary"; }, "routing"],
  ["用途残留", a => { a.finish.packet.headers[purpose] = "1"; }, "routing"],
  ["会话头被移除", a => { delete a.finish.packet.headers["x-session-id"]; }, "routing"],
  ["会话头被元数据替换", a => {
    delete a.finish.packet.headers["x-session-id"];
    a.finish.packet.body.metadata = { session_id: "one" };
  }, "routing"],
  ["只有请求自报成功", a => {
    a.finish.packet.body.metadata = { evidence: a.finish.evidence, success: true };
    delete a.finish.evidence;
  }, "no_commit"],
  ["序号缺失", a => { delete a.finish.evidence.covered; }, "no_commit"],
  ["原分支已换代", a => { a.send(a.seed); }, "unavailable"],
  ["切换到工具请求", a => { a.finish.packet.body.tools = [{}]; }, "unsupported"],
  ["下轮正文被换掉", a => { a.finish.packet.body.messages.at(-1).content = "other"; }, "wire_projection"],
  ["错误的摘要覆盖范围", a => { a.finish.evidence.covered--; }, "bounds"],
  ["取消后到达", a => { a.send({ action: "cancel", ticket: a.finish.ticket }); }, "unknown"],
]) {
  test("双端压缩：进程间拒绝并消耗本次核对 " + name, () => {
    const a = opened();
    const original = structuredClone(a.finish);
    change(a);
    assert.deepEqual(a.send(a.finish), { reason });
    assert.deepEqual(a.send(original), { reason: "unknown" });
  });
}

test("双端压缩：仅有追问正文及元数据不能恢复进程间归属", () => {
  const a = opened();
  const copy = structuredClone(a.finish);
  copy.packet.body.metadata = { ticket: copy.ticket, success: true };
  delete copy.ticket;
  assert.deepEqual(a.send(copy), { reason: "unknown" });
  assert.ok(a.send(a.finish).matched);
});

for (const [name, change] of [
  ["分支编号不同", a => { a.open.origin = { key: "fork", generation: 1 }; }],
  ["登记前已换代", a => { a.open.origin = { ...a.open.origin, generation: 2 }; }],
  ["只有元数据指明分支", a => { a.open.packet.body.metadata = { origin: a.open.origin }; delete a.open.origin; }],
  ["摘要没有用途", a => { delete a.open.packet.headers[purpose]; }],
  ["摘要会话错误", a => { a.open.packet = sample("two").open.packet; }],
  ["原分支未知", a => { a.open.scope = "other"; }],
  ["摘要带工具", a => { a.open.packet.body.tools = [{}]; }],
  ["模型缺失", a => { delete a.open.packet.body.model; }],
]) {
  test("双端压缩：接收端不登记 " + name, () => {
    const a = sample(), send = createCompactionInbox();
    send(a.seed);
    const original = structuredClone(a.open);
    change(a);
    assert.ok(send(a.open).reason);
    assert.ok(send(original).ticket);
  });
}
