import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { SqliteConversationStore } from "../src/capy/adapters/capy/sqlite-conversation-store.mjs";
import { ConversationRegistry, entrySections, messageDigestsOf } from "../src/capy/application/conversation.mjs";
import { digest } from "../src/capy/application/history-digest.mjs";
import { finalizeTurnThread } from "../src/capy/application/turn-finalize.mjs";

const backends = { file: FileConversationStore, sqlite: SqliteConversationStore };
const owner = "demo";
const initial = { accountKey: owner, orgId: "team", jamId: "original", sentCount: 1, prefixHash: digest("first"), heldTool: false };
const delivery = {
  heldTool: true, sentCount: 2, prefixHash: digest("next"),
  toolRecovery: {
    scope: "declared", state: "offered", count: 1, sentCount: 2, prefixHash: digest("next"), timedOut: false,
    batchHash: digest("calls"), rootHash: digest("root"), batchId: digest("batch"),
    ownerResponseHash: digest("next"), bridgeEpoch: digest("bridge"),
  },
};

function fixture(t, Store) {
  const dir = mkdtempSync(join(tmpdir(), "capy-commit-"));
  const stores = [];
  let clock = 1000;
  t.after(() => {
    for (const store of stores) store.close?.();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return (options = {}) => {
    const store = new Store({ dir });
    stores.push(store);
    return new ConversationRegistry({ store, now: () => ++clock, ...options });
  };
}

function seed(registry) {
  const entry = registry.bind("main", initial);
  assert.ok(entry);
  assert.equal(registry.bindResponse("first", entry), true);
  return entry;
}

// 验证对象身份、内容、顺序和成功基线。失败后旧租约仍须可以提交。
function unchanged(registry, entry) {
  const { entries, responses, nextGeneration, store } = registry;
  const base = registry.savedAccounts.get(owner);
  const raw = registry.loadedRows.get(entry);
  const memory = structuredClone({ entries, responses });
  const disk = store.readAccount(owner);
  const refs = [...responses];
  return () => {
    assert.equal(registry.entries, entries);
    assert.equal(registry.entries.get(entry.key), entry);
    assert.equal(registry.responses, responses);
    assert.deepEqual({ entries, responses }, memory);
    for (const [id, record] of refs) assert.equal(responses.get(id), record);
    assert.equal(registry.savedAccounts.get(owner), base);
    assert.equal(registry.loadedRows.get(entry), raw);
    assert.equal(registry.nextGeneration, nextGeneration);
    assert.deepEqual(store.readAccount(owner), disk);
  };
}

test("纯内存提交保留条目身份，旧响应只可查找，新响应绑定到新节点", async () => {
  const registry = new ConversationRegistry();
  const lease = await registry.acquire("main");
  const { entry } = lease;
  assert.equal(registry.bindIfCurrent("main", entry, initial), true);
  assert.equal(registry.bindResponse("first", entry), true);
  const old = registry.responses.get("first").node;
  assert.equal(registry.commitTurn({ key: "main", entry, patch: delivery, responseId: "next" }), true);
  assert.equal(registry.getResponse("first"), entry);
  assert.equal(registry.responses.get("first").node, old);
  assert.equal(registry.isCurrentResponse("first", entry), false);
  assert.equal(registry.isCurrentResponse("next", entry), true);
  assert.equal(registry.bindResponse("first", entry), false);
  assert.equal(registry.commitTurn({ key: "main", entry, responseId: "next" }), false);
  assert.equal(entry.revision, 2);
  lease.release();
});

test("entrySections 只读分组覆盖扁平条目，嵌套对象与数组均不借用或冻结原数据", () => {
  const registry = new ConversationRegistry();
  const entry = registry.bind("main", {
    ...initial, ...delivery, target: { kind: "device" }, rewindPoints: [{ count: 1 }], msgDigests: ["first"],
  });
  const before = structuredClone(entry);
  const groups = entrySections(entry);
  assert.deepEqual(Object.keys(groups), ["identity", "history", "lineage", "delivery", "recovery", "lifecycle"]);
  assert.deepEqual(Object.assign({}, ...Object.values(groups)), before);
  assert.ok(Object.isFrozen(groups) && Object.values(groups).every(Object.isFrozen));
  assert.throws(() => { groups.recovery.toolRecovery.state = "partial"; }, TypeError);
  assert.throws(() => { groups.history.rewindPoints[0].count++; }, TypeError);
  assert.throws(() => { groups.history.msgDigests.push("next"); }, TypeError);
  assert.deepEqual(entry, before);
  entry.target.kind = "other";
  assert.equal(groups.identity.target.kind, "device");
});

const failures = {
  抛异常: () => { throw new Error("unavailable"); },
  拒写: () => false,
  冲突: () => ({ conflict: true }),
};

for (const [backend, Store] of Object.entries(backends)) {
  test(`${backend} 收尾拒写时工具、响应节点与附件都不发布，只释放一次租约`, async t => {
    const open = fixture(t, Store);
    const registry = open();
    const entry = seed(registry);
    const check = unchanged(registry, entry);
    const acquired = await registry.acquire(entry.key);
    const messages = [{ role: "user", content: "next" }];
    const commit = t.mock.method(registry, "commitTurn");
    const write = t.mock.method(registry.store, "commit", () => false);
    const separate = t.mock.method(registry, "bindResponse", assert.fail);
    const release = t.mock.fn(acquired.release);
    const ctx = {
      turn: {}, run: { responseId: "next" }, thread: { id: entry.jamId }, clock: registry,
      entry, key: entry.key, acquired, release, conversations: registry, reused: true, reuseAllowed: true,
      messages, inputDigests: () => messageDigestsOf(messages), declaredScope: entry.key,
      keepForTool: true, calls: [{ id: "read-1", name: "read", arguments: "{}" }],
      toolBridgeHub: { contextOf: () => ({ clientRoot: "root" }) }, offersByEntry: new WeakMap(),
      attachmentTypes: new Map([["image", "image/png"]]), attachmentTypesByEntry: new WeakMap(),
    };
    assert.throws(() => finalizeTurnThread(ctx), { kind: "upstream_unavailable", message: /未交付本轮工具/u });
    finalizeTurnThread(ctx);
    assert.equal(commit.mock.callCount(), 1);
    assert.equal(write.mock.callCount(), 1);
    const [account, , next, guard] = write.mock.calls[0].arguments;
    assert.deepEqual([account, guard], [owner, entry.key]);
    assert.equal(next.entries[0].heldTool, true);
    assert.equal(next.responses.at(-1).responseId, "next");
    assert.equal(next.responses.at(-1).node.nodeId, next.entries[0].nodeId);
    assert.equal(separate.mock.callCount(), 0);
    assert.equal(release.mock.callCount(), 1);
    assert.equal(ctx.offersByEntry.has(entry), false);
    assert.equal(ctx.attachmentTypesByEntry.has(entry), false);
    check();
  });

  test(`${backend} 无会话键首轮按响应编号原子新建，拒写不留映射`, t => {
    const open = fixture(t, Store);
    const registry = open();
    const messages = [{ role: "user", content: "first" }];
    const ctx = {
      run: { responseId: "r" }, thread: { id: "jam" }, account: owner, orgId: "team", clock: registry,
      key: "", startGeneration: 0, reuseAllowed: true, conversations: registry, release() {},
      messages, inputDigests: () => messageDigestsOf(messages), replyText: "answer",
      offersByEntry: new WeakMap(), attachmentTypes: new Map(),
    };
    const commit = t.mock.method(registry, "commitTurn");
    const reject = t.mock.method(registry.store, "commit", () => false);
    assert.throws(() => finalizeTurnThread({ ...ctx, turn: {} }), { kind: "upstream_unavailable" });
    assert.equal(registry.entries.size, 0);
    assert.equal(registry.responses.size, 0);
    assert.equal(reject.mock.callCount(), 1);
    reject.mock.restore();
    const save = t.mock.method(registry.store, "commit");
    finalizeTurnThread({ ...ctx, turn: {} });
    assert.equal(commit.mock.callCount(), 2);
    assert.equal(save.mock.callCount(), 1);
    const fresh = open();
    assert.equal(fresh.isCurrentResponse("r", fresh.get("resp:r")), true);
  });

  for (const [failure, fail] of Object.entries(failures)) {
    test(`${backend} 提交${failure}时关键绑定、换代和分支全部回滚`, async t => {
      const open = fixture(t, Store);
      seed(open());
      const registry = open({ max: 2 });
      const lease = await registry.acquire("main");
      const { entry } = lease;
      const check = unchanged(registry, entry);
      const attempt = t.mock.method(registry.store, "commit", fail);
      const cases = {
        heldTool: () => registry.bindIfCurrent("main", entry, { heldTool: true }),
        toolRecovery: () => registry.bindIfCurrent("main", entry, { toolRecovery: delivery.toolRecovery }),
        strict: () => registry.bindIfCurrent("main", entry, { sentCount: 7 }, true, true),
        response: () => registry.bindResponse("next", entry),
        turn: () => registry.commitTurn({ key: "main", entry, patch: delivery, responseId: "next" }),
        plainTurn: () => registry.commitTurn({ key: "main", entry, patch: { sentCount: 5 } }),
        responseOnly: () => registry.commitTurn({ key: "main", entry, responseId: "next", strict: false }),
        rotate: () => registry.replaceJamIfCurrent("main", entry, "replacement", {}, "next"),
        fork: () => registry.replaceJamIfCurrent("main", entry, "fork", delivery, "next", true),
        bind: () => registry.bind("main", { ...initial, jamId: "replacement" }),
      };
      for (const [label, run] of Object.entries(cases)) {
        const calls = attempt.mock.callCount();
        assert.equal(run(), false, label);
        assert.equal(attempt.mock.callCount(), calls + 1, label);
        assert.equal(attempt.mock.calls.at(-1).arguments[3], "main", label);
        assert.equal(lease.isCurrent(), true, label);
        check();
      }
      attempt.mock.restore();
      assert.equal(registry.commitTurn({ key: "main", entry, patch: delivery, responseId: "next" }), true);
      lease.release();
      const restored = open();
      assert.equal(restored.isCurrentResponse("next", restored.get("main")), true);
    });
  }

  test(`${backend} 新线程拒写保留空占位和代次，再次提交只写一次条目与不可变节点`, async t => {
    const open = fixture(t, Store);
    const registry = open();
    const lease = await registry.acquire("main");
    const { entry } = lease;
    const check = unchanged(registry, entry);
    const blocked = t.mock.method(registry.store, "commit", () => false);
    assert.equal(registry.bindIfCurrent("main", entry, initial), false);
    assert.equal(lease.isCurrent(), true);
    check();
    blocked.mock.restore();

    const save = registry.store.commit.bind(registry.store);
    let visible;
    const attempt = t.mock.method(registry.store, "commit", (...args) => {
      visible = [entry.jamId, entry.generation, registry.responses.has("next"), lease.isCurrent()];
      return save(...args);
    });
    const patch = { ...initial, ...delivery, msgDigests: ["runtime"] };
    assert.equal(registry.commitTurn({ key: "main", entry, patch, responseId: "next" }), true);
    assert.deepEqual(visible, ["", 0, false, true]);
    assert.equal(attempt.mock.callCount(), 1);
    const [account, base, next, guard] = attempt.mock.calls[0].arguments;
    assert.deepEqual([account, guard, base], [owner, "main", { entries: [], responses: [] }]);
    assert.deepEqual(registry.store.readAccount(owner), { version: 1, accountKey: owner, ...next });
    assert.equal(next.entries.length, 1);
    assert.equal(next.responses.length, 1);
    assert.equal(next.responses[0].node.nodeId, next.entries[0].nodeId);
    assert.equal(next.responses[0].node.batchId, delivery.toolRecovery.batchId);
    assert.equal(next.entries[0].generation, 1);
    assert.equal("msgDigests" in next.entries[0], false);
    assert.equal("identity" in next.entries[0], false);
    assert.ok(Object.isFrozen(registry.responses.get("next").node));
    assert.equal(registry.isCurrentResponse("next", entry), true);
    assert.equal(registry.commitTurn({ key: "main", entry, patch: { accountKey: "other" } }), false);
    assert.equal(registry.commitTurn({ key: "main", entry, responseId: "next" }), false);
    assert.equal(attempt.mock.callCount(), 1);
    lease.release();
    const fresh = open();
    assert.equal(fresh.isCurrentResponse("next", fresh.get("main")), true);
  });

  for (const race of ["推进条目", "抢先绑定同号响应"]) {
    test(`${backend} 预检之后另一宿主${race}，原提交整笔拒绝`, t => {
      const open = fixture(t, Store);
      const left = open();
      const entry = seed(left);
      const right = open();
      const winner = right.get("main");
      const before = structuredClone(entry);
      const ref = left.responses.get("first");
      const base = left.savedAccounts.get(owner);
      const save = left.store.commit.bind(left.store);
      let won;
      const write = t.mock.method(left.store, "commit", (...args) => {
        won = race === "推进条目"
          ? right.commitTurn({ key: "main", entry: winner, patch: { sentCount: 8 }, responseId: "winner" })
          : right.bindResponse("next", winner);
        return save(...args);
      });
      assert.equal(left.commitTurn({ key: "main", entry, patch: delivery, responseId: "next" }), false);
      assert.equal(won, true);
      assert.equal(write.mock.callCount(), 1);
      assert.equal(left.get("main"), entry);
      assert.deepEqual(entry, before);
      assert.equal(left.responses.get("first"), ref);
      assert.equal(left.responses.has("next"), false);
      assert.equal(left.savedAccounts.get(owner), base);
      const fresh = open();
      const current = fresh.get("main");
      assert.equal(current.heldTool, false);
      assert.equal(current.nodeId, winner.nodeId);
      assert.equal(fresh.isCurrentResponse(race === "推进条目" ? "winner" : "next", current), true);
      assert.equal(fresh.responses.size, 2);
    });
  }

  test(`${backend} 拒写不消耗已加载工具的宿主证据，普通进度可按原基线重存`, t => {
    const open = fixture(t, Store);
    const writer = open({ pid: 101 });
    const original = writer.bind("main", { ...initial, ...delivery });
    assert.equal(writer.bindResponse("next", original), true);
    const registry = open({ pid: 202, isOwnerExited: () => true });
    const entry = registry.get("main");
    assert.equal(registry.isHostRestartedHeld(entry), true);
    const check = unchanged(registry, entry);
    const fail = t.mock.method(registry.store, "commit", () => false);
    const clear = { heldTool: false, toolRecovery: undefined };
    assert.equal(registry.bindIfCurrent("main", entry, clear), false);
    assert.equal(registry.isHostRestartedHeld(entry), true);
    check();
    fail.mock.restore();
    assert.equal(registry.bindIfCurrent("main", entry, clear), true);
    assert.equal(registry.isHostRestartedHeld(entry), false);

    const base = registry.savedAccounts.get(owner);
    const reject = t.mock.method(registry.store, "commit", () => false);
    assert.equal(registry.bindIfCurrent("main", entry, { sentCount: 7 }), true);
    assert.equal(entry.sentCount, 7);
    assert.equal(registry.savedAccounts.get(owner), base);
    assert.equal(open().get("main").sentCount, 2);
    reject.mock.restore();
    assert.equal(registry.persistAccounts([owner]), true);
    assert.equal(open().get("main").sentCount, 7);
  });

  test(`${backend} 容量已满时拒写保留旧响应和淘汰候选，成功后才通知`, t => {
    const open = fixture(t, Store);
    const events = [];
    const registry = open({ max: 1, onEvict: entry => events.push(entry.key) });
    const entry = seed(registry);
    const check = unchanged(registry, entry);
    const reject = t.mock.method(registry.store, "commit", () => false);
    assert.equal(registry.bindResponse("next", entry), false);
    check();
    assert.equal(registry.commitTurn({ key: "main", entry, responseId: "next", patch: delivery }), false);
    check();
    assert.equal(registry.bind("other", { ...initial, jamId: "other" }), false);
    check();
    assert.deepEqual(events, []);
    assert.equal(reject.mock.callCount(), 3);
    reject.mock.restore();
    assert.equal(registry.commitTurn({ key: "main", entry, responseId: "next", patch: { sentCount: 3 } }), true);
    assert.equal(registry.responses.has("first"), false);
    assert.equal(open().getResponse("next").sentCount, 3);
    assert.ok(registry.bind("other", { ...initial, jamId: "other" }));
    assert.deepEqual(events, ["main"]);
    assert.equal(entry.dropped, true);
    assert.equal(registry.responses.size, 0);
    assert.equal(open().responses.size, 0);
  });

  test(`${backend} 满额分支不能淘汰父线程，普通淘汰跳过活跃交付并移除悬空响应`, t => {
    const open = fixture(t, Store);
    const registry = open({ max: 2 });
    const parent = registry.bind("main", { ...initial, ...delivery });
    assert.equal(registry.bindResponse("next", parent), true);
    const other = registry.bind("other", { ...initial, jamId: "other" });
    assert.equal(registry.bindResponse("other", other), true);
    const check = unchanged(registry, parent);
    assert.equal(registry.replaceJamIfCurrent("main", parent, "fork", {}, "fork", true), false);
    check();
    registry.offerBridges.set(parent, { hasPending: jam => jam === parent.jamId });
    const third = registry.bind("third", { ...initial, jamId: "third" });
    assert.equal(registry.bindResponse("third", third), true);
    assert.equal(other.dropped, true);
    assert.equal(registry.getResponse("next"), parent);
    assert.deepEqual([...registry.responses.keys()], ["next", "third"]);
    const restored = open();
    assert.deepEqual([...restored.entries.keys()], ["main", "third"]);
    assert.deepEqual([...restored.responses.keys()], ["next", "third"]);
  });

  test(`${backend} advance=false 保持当前节点，复用和重新加载均不改写祖先证据`, t => {
    const open = fixture(t, Store);
    const registry = open();
    const entry = seed(registry);
    const node = registry.responses.get("first").node;
    assert.equal(registry.commitTurn({ key: "main", entry, patch: { needsProbe: true }, advance: false }), true);
    assert.equal(registry.isCurrentResponse("first", entry), true);
    assert.equal(registry.commitTurn({ key: "main", entry, patch: { sentCount: 3 }, responseId: "next" }), true);
    assert.equal(entry.revision, node.revision + 1);
    assert.equal(registry.responses.get("first").node, node);
    const fresh = open();
    assert.deepEqual(fresh.responses.get("first").node, node);
    assert.equal(fresh.isCurrentResponse("first", fresh.get("main")), false);
    assert.equal(fresh.isCurrentResponse("next", fresh.get("main")), true);
  });
}

test("文件与 SQLite 对同一基线、并发修改、守卫、悬空引用及容量淘汰给出相同快照", t => {
  const empty = { entries: [], responses: [] };
  const a = { ...initial, key: "a", generation: 1, lastUsed: 10 };
  const b = { ...a, key: "b", jamId: "b", generation: 2, lastUsed: 20, forkOf: "family" };
  const ref = { responseId: "first", entryKey: "a", lastUsed: 10 };
  const base = { entries: [a, b], responses: [ref] };
  const advanced = { ...a, sentCount: 5 };
  const disk = { entries: [advanced, b], responses: [ref] };
  const local = { entries: [a, { ...b, sentCount: 4 }], responses: [ref] };
  const inputs = structuredClone([base, disk, local]);
  function run(Store) {
    const open = fixture(t, Store);
    const { store } = open();
    const trace = [];
    function apply(before, next, guard, reject = false) {
      const write = () => store.commit(owner, before, next, guard, 2);
      if (reject) assert.throws(write, /未保存/u);
      else write();
      const snapshot = store.readAccount(owner);
      if (reject) assert.deepEqual(snapshot, trace.at(-1));
      trace.push(snapshot);
    }
    apply(empty, base, "a");
    apply(base, disk, "a");
    assert.equal(store.matches(owner, base.entries, "b"), true);
    assert.equal(store.matches(owner, base.entries, "b", "family", "a"), false);
    apply(base, local, "a", true);
    apply(base, { ...base, responses: [...base.responses, { ...ref, responseId: "stale" }] }, "b", true);
    apply(base, local, "b");
    const merged = trace.at(-1);
    assert.deepEqual(merged.entries, [advanced, local.entries[1]]);
    apply(merged, { ...merged, responses: [{ ...ref, entryKey: "missing" }] }, "b", true);
    apply(empty, { entries: [{ ...b, key: "c" }], responses: [] }, "c", true);
    const registry = open({ max: 1 });
    assert.deepEqual([...registry.entries.keys()], ["b"]);
    assert.equal(registry.responses.size, 0);
    trace.push(store.readAccount(owner));
    assert.deepEqual(trace.at(-1), { version: 1, accountKey: owner, entries: [local.entries[1]], responses: [] });
    return trace;
  }
  assert.deepEqual(run(FileConversationStore), run(SqliteConversationStore));
  assert.deepEqual([base, disk, local], inputs);
});
