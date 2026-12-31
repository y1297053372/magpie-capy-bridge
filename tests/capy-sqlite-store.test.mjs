import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { detectSqliteRuntime, openSqliteDatabase } from "../src/capy/adapters/platform/sqlite-adapter.mjs";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { SqliteConversationStore } from "../src/capy/adapters/capy/sqlite-conversation-store.mjs";
import { createConversationStore, resolveStoreBackend } from "../src/capy/adapters/capy/store-factory.mjs";
import { ConversationRegistry } from "../src/capy/application/conversation.mjs";

const empty = { entries: [], responses: [] };
const owner = "sample";
const entry = { key: "main", jamId: "original", generation: 1, orgId: "team" };
const ref = { responseId: "r1", entryKey: "main" };
const initial = { entries: [entry], responses: [ref] };
const extra = { key: "extra", jamId: "other", generation: 2 };
const extraRef = { responseId: "r2", entryKey: "extra" };
const additional = { entries: [extra], responses: [extraRef] };
const both = { entries: [entry, extra], responses: [ref, extraRef] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "capy-sqlite-"));
  const dir = path.join(root, "state");
  const file = path.join(dir, "conversations.sqlite");
  const warnings = [];
  const onWarn = message => warnings.push(message);
  const handles = [];
  function track(handle) {
    handles.push(handle);
    return handle;
  }
  t.after(() => {
    for (const handle of handles.reverse()) handle.close?.();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    root, dir, file, onWarn, warnings, track,
    open: () => track(new SqliteConversationStore({ dir, onWarn })),
    db: () => track(openSqliteDatabase(file)),
  };
}

function mockVersion(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(process.versions, key);
  Object.defineProperty(process.versions, key, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(process.versions, key, original);
    else delete process.versions[key];
  });
}

test("SQLite 适配器：实际 WAL、同步级别、超时、内存临时表及事务返回值与回滚", t => {
  const { root, track } = fixture(t);
  const file = path.join(root, "adapter.sqlite");
  const db = track(openSqliteDatabase(file));
  assert.deepEqual(db.get("PRAGMA journal_mode"), { journal_mode: "wal" });
  assert.equal(db.get("PRAGMA synchronous").synchronous, 1);
  assert.equal(db.get("PRAGMA busy_timeout").timeout, 5000);
  assert.equal(db.get("PRAGMA temp_store").temp_store, 2);
  db.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY, note TEXT)");
  const reader = track(openSqliteDatabase(file, { busyTimeoutMs: 25 }));
  assert.equal(reader.get("PRAGMA busy_timeout").timeout, 25);
  assert.equal(db.transaction(() => {
    db.run("INSERT INTO probe VALUES (?, ?)", 1, "first");
    assert.deepEqual(reader.all("SELECT * FROM probe"), []);
    assert.throws(() => reader.transaction(() => {}), /SQLite/);
    return 17;
  }), 17);
  assert.throws(() => db.transaction(() => {
    db.run("INSERT INTO probe VALUES (?, ?)", 2, "second");
    throw new Error("stop");
  }), /stop/);
  assert.deepEqual(reader.all("SELECT * FROM probe"), [{ id: 1, note: "first" }]);
  assert.equal(db.get("SELECT * FROM probe WHERE id = ?", 2), undefined);
  assert.throws(() => db.exec("SELECT private_column FROM private_table"), /^Error: SQLite 操作失败$/);
  assert.throws(() => openSqliteDatabase(file, { busyTimeoutMs: "1; SELECT 2" }), RangeError);
  db.close();
  db.close();
});

for (const runtime of ["bun", "node"]) {
  test("SQLite 适配器：按需加载并适配 " + runtime + ":sqlite", t => {
    const loaded = [], calls = [];
    let busy = true;
    class Database {
      constructor(file, options) {
        calls.push(["open", file, options]);
      }
      exec(sql) {
        calls.push(sql);
        if (busy && sql === "PRAGMA journal_mode = WAL") {
          busy = false;
          throw Object.assign(new Error("busy"), runtime === "bun" ? { code: "SQLITE_BUSY" } : { errcode: 5 });
        }
      }
      close() { calls.push("close"); }
      [runtime === "bun" ? "query" : "prepare"](sql) {
        return {
          get: value => {
            if (sql === "PRAGMA journal_mode") return { journal_mode: "wal" };
            return value ? { sql, value } : runtime === "bun" ? null : undefined;
          },
          all: (...values) => [{ sql, values }],
          run: (...values) => { calls.push([sql, ...values]); return { changes: 1 }; },
        };
      }
    }
    if (runtime === "bun") mockVersion(t, "bun", "1.3.0");
    const load = Module._load;
    t.mock.method(Module, "_load", function (name, ...args) {
      if (name !== "bun:sqlite") return load.call(this, name, ...args);
      loaded.push(name);
      return { Database };
    });
    const builtin = process.getBuiltinModule;
    t.mock.method(process, "getBuiltinModule", name => {
      if (name !== "node:sqlite") return builtin(name);
      loaded.push(name);
      return { DatabaseSync: Database };
    });
    assert.equal(detectSqliteRuntime(), runtime);
    assert.deepEqual(loaded, []);
    const db = openSqliteDatabase("dummy");
    assert.deepEqual(loaded, [runtime + ":sqlite"]);
    assert.deepEqual(calls[0], ["open", "dummy", runtime === "bun" ? { create: true, readwrite: true } : undefined]);
    assert.deepEqual(calls.slice(1), [
      "PRAGMA busy_timeout = 5000", "PRAGMA journal_mode = WAL", "PRAGMA journal_mode = WAL",
      "PRAGMA synchronous = NORMAL", "PRAGMA temp_store = MEMORY",
    ]);
    assert.deepEqual(db.get("one", 4), { sql: "one", value: 4 });
    assert.equal(db.get("none"), undefined);
    assert.deepEqual(db.all("many", 1, 2), [{ sql: "many", values: [1, 2] }]);
    assert.equal(db.transaction(() => db.run("write", 3, 4)).changes, 1);
    assert.throws(() => db.transaction(() => { throw new Error("abort"); }), /abort/);
    db.close();
    db.close();
    assert.deepEqual(calls.slice(6), [
      "BEGIN IMMEDIATE", ["write", 3, 4], "COMMIT", "BEGIN IMMEDIATE", "ROLLBACK", "close",
    ]);
  });
}

test("工厂：显式选择优先，Bun 自动使用 SQLite，旧版 Node 不加载实验模块", t => {
  const choose = (runtime, value) => resolveStoreBackend({ runtime, env: { MAGPIE_CAPY_STORE: value } });
  assert.equal(choose("bun"), "sqlite");
  assert.equal(choose("bun", " file "), "file");
  assert.equal(choose("none"), "file");
  assert.equal(choose("node", "SQLITE"), "sqlite");
  mockVersion(t, "node", "22.24.0");
  for (const [version, expected] of [
    ["22.24.0", "file"], ["23.4.0", "file"], ["24.14.0", "file"], ["24.15.0", "sqlite"],
    ["25.6.0", "file"], ["25.7.0", "sqlite"], ["26.0.0", "sqlite"],
  ]) {
    Object.defineProperty(process.versions, "node", { value: version });
    assert.equal(choose("node", "auto"), expected);
  }
});

test("工厂：仅导入与使用 file 后端不触发 SQLite 实验警告", t => {
  const { dir } = fixture(t);
  const url = new URL("../src/capy/adapters/capy/store-factory.mjs", import.meta.url);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { createConversationStore } from ${JSON.stringify(url.href)};
    createConversationStore({ dir: process.env.MAGPIE_CAPY_STATE_DIR, backend: "file" }).loadAll();
  `], { windowsHide: true, encoding: "utf8", timeout: 10_000, env: { ...process.env, MAGPIE_CAPY_STATE_DIR: dir } });
  assert.equal(child.status, 0);
  assert.doesNotMatch(child.stderr, /ExperimentalWarning/);
});

test("工厂：env 与 backend 优先级，初始化出错关闭连接并只报告一次固定告警", t => {
  const { track, dir, onWarn, warnings } = fixture(t);
  const env = { MAGPIE_CAPY_STORE: "sqlite" };
  assert.ok(createConversationStore({ dir, env, backend: "file" }) instanceof FileConversationStore);
  const sql = track(createConversationStore({ dir, onWarn, env }));
  assert.ok(sql instanceof SqliteConversationStore);
  sql.close();
  let closed = 0;
  const builtin = process.getBuiltinModule;
  t.mock.method(process, "getBuiltinModule", name => name !== "node:sqlite" ? builtin(name) : {
    DatabaseSync: class {
      exec() { throw new Error(dir + " private-data SELECT *"); }
      close() { closed++; }
    },
  });
  const store = createConversationStore({ dir, onWarn, backend: "sqlite" });
  assert.ok(store instanceof FileConversationStore);
  assert.equal(closed, 1);
  store.commit(owner, empty, initial, "main", 10);
  assert.deepEqual(store.readAccount(owner).entries, [entry]);
  assert.deepEqual(warnings, ["SQLite 会话存储初始化失败，已使用文件存储"]);
});

test("工厂：实际数据库表不兼容时保留数据库并降级，告警不含路径或 SQL", t => {
  const { dir, db, onWarn, warnings } = fixture(t);
  fs.mkdirSync(dir);
  const raw = db();
  raw.exec("CREATE TABLE conversation_accounts (private_column TEXT)");
  raw.run("INSERT INTO conversation_accounts VALUES (?)", "private-data");
  const fallback = createConversationStore({ dir, onWarn, backend: "sqlite" });
  assert.ok(fallback instanceof FileConversationStore);
  assert.equal(raw.get("SELECT private_column FROM conversation_accounts").private_column, "private-data");
  assert.deepEqual(warnings, ["SQLite 会话存储初始化失败，已使用文件存储"]);
});

test("SQLite 存储：重复准备、隔离账户、关闭后重开、无目录时禁用", t => {
  const { open, dir, file } = fixture(t);
  const store = open();
  store.prepare();
  store.prepare();
  assert.ok(fs.statSync(file).isFile());
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.deepEqual(store.loadAll(), []);
  assert.deepEqual(store.readAccount(owner), empty);
  const other = "账号/二'号";
  store.commit(owner, empty, initial, "main", 1);
  store.commit(other, empty, additional, "extra", 1);
  store.close();
  store.close();
  assert.throws(() => store.readAccount(owner), /关闭/);
  const reload = open();
  assert.deepEqual(reload.loadAll(), [
    { version: 1, accountKey: owner, ...initial },
    { version: 1, accountKey: other, ...additional },
  ]);
  reload.commit(owner, initial, empty, "main", 1);
  assert.deepEqual(reload.readAccount(owner), empty);
  assert.deepEqual(reload.loadAll().map(doc => doc.accountKey), [other]);
  const disabled = new SqliteConversationStore();
  disabled.commit(owner, empty, initial, "main", 10);
  assert.deepEqual(disabled.loadAll(), []);
  assert.equal(disabled.matches(owner, [], "main"), true);
  disabled.close();
});

for (const first of ["loadAll", "readAccount", "commit"]) {
  test("SQLite 迁移：" + first + " 首次导入旧快照，原文件不变，清空后不能复活", t => {
    const { dir, open, warnings } = fixture(t);
    const old = new FileConversationStore({ dir });
    const account = "旧/账户";
    const legacy = {
      entries: [{ ...entry, sentHistory: { count: 2, hash: "a".repeat(32) }, heldTool: true,
        toolRecovery: { count: 2, hash: "b".repeat(32) }, target: { type: "worktree" } }],
      responses: [{ ...ref, lastUsed: 5 }],
    };
    old.commit(account, empty, legacy, "main", 10);
    const name = old.fileOf(account);
    const original = fs.readFileSync(name);
    const doc = old.readAccount(account);
    const store = open();
    if (first === "loadAll") assert.deepEqual(store.loadAll(), [doc]);
    if (first === "readAccount") assert.deepEqual(store.readAccount(account), doc);
    const merged = { entries: [...legacy.entries, extra], responses: [...legacy.responses, extraRef] };
    store.commit(account, empty, additional, "extra", 10);
    store.close();
    const reload = open();
    assert.deepEqual(reload.readAccount(account), { version: 1, accountKey: account, ...merged });
    assert.deepEqual(reload.loadAll(), [reload.readAccount(account)]);
    reload.commit(account, merged, empty, "main", 10);
    reload.close();
    const cleared = open();
    assert.deepEqual(cleared.loadAll(), []);
    assert.deepEqual(cleared.readAccount(account), empty);
    assert.deepEqual(fs.readFileSync(name), original);
    assert.deepEqual(warnings, []);
  });
}

test("SQLite 迁移：已迁移账户跳过旧文件，新账户仍可导入，伪造文件名不能串号", t => {
  const { dir, open, warnings } = fixture(t);
  const old = new FileConversationStore({ dir });
  old.commit(owner, empty, initial, "main", 10);
  const store = open();
  assert.deepEqual(store.readAccount(owner), old.readAccount(owner));
  fs.writeFileSync(old.fileOf(owner), "{");
  old.commit("other", empty, additional, "extra", 10);
  fs.writeFileSync(old.fileOf("wrong"), JSON.stringify({ version: 1, accountKey: "forged", ...initial }));
  assert.deepEqual(store.loadAll().map(doc => doc.accountKey).sort(), ["other", owner]);
  assert.deepEqual(store.readAccount(owner).entries, [entry]);
  assert.deepEqual(store.readAccount("forged"), empty);
  assert.deepEqual(warnings, []);
});

test("SQLite 迁移：旧引用清理由会话层执行，新增行只持久化会话层筛选过的字段", t => {
  const { dir, open, onWarn, warnings, db } = fixture(t);
  const old = new FileConversationStore({ dir });
  old.commit(owner, empty, initial, "main", 10);
  const legacy = old.readAccount(owner);
  legacy.responses.push({ entryKey: "missing", responseId: "orphan" });
  fs.writeFileSync(old.fileOf(owner), JSON.stringify(legacy));
  const store = open();
  assert.deepEqual(store.readAccount(owner), legacy);
  const registry = new ConversationRegistry({ store, onWarn });
  assert.ok(registry.get("main"));
  assert.deepEqual(store.readAccount(owner).responses.map(row => row.responseId), ["r1"]);
  registry.bind("new", { accountKey: owner, orgId: "team", jamId: "new", prompt: "private-prompt" });
  const rows = db().all("SELECT payload FROM conversation_rows WHERE account_key = ?", owner);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => !row.payload.includes("private-prompt")));
  assert.deepEqual(warnings, []);
});

test("SQLite 合并：与文件后端逐步对照守卫、代次、引用变动、防复活及独立更新", t => {
  const { open, root } = fixture(t);
  const store = open();
  const file = new FileConversationStore({ dir: path.join(root, "reference") });
  const rotated = { entries: [{ ...entry, jamId: "new", generation: 2 }], responses: [] };
  const linked = { entries: [entry], responses: [ref, { responseId: "late", entryKey: "main" }] };
  const advanced = { entries: [{ ...entry, sentCount: 3 }], responses: [ref] };
  function compare(base, next, guard, reject = false) {
    for (const backend of [file, store]) {
      const commit = () => backend.commit(owner, base, next, guard, 10);
      if (reject) assert.throws(commit, /未保存/);
      else commit();
    }
    assert.deepEqual(store.readAccount(owner), file.readAccount(owner));
  }
  compare(empty, initial, "main");
  compare(initial, linked, "main");
  compare(initial, rotated, "main", true);
  compare(initial, empty, undefined, true);
  compare(linked, advanced, "main");
  compare(initial, both, "main", true);
  compare(initial, linked, undefined, true);
  compare(initial, rotated, undefined, true);
  compare(advanced, rotated, "main");
  compare(advanced, empty, undefined, true);
  compare(advanced, { ...advanced, responses: [] }, undefined, true);
  compare(rotated, empty, "main");
  compare(initial, both, "extra");
  assert.deepEqual(store.readAccount(owner), { version: 1, accountKey: owner, ...additional });
});

test("SQLite 守卫：跨连接核对分支集合与行内容，拒绝把引用转移给已更新的目标", t => {
  const { open } = fixture(t);
  const a = open(), b = open();
  a.commit(owner, empty, initial, "main", 10);
  const prior = b.readAccount(owner);
  const fork = { ...extra, forkOf: "family" };
  const branched = { entries: [entry, fork], responses: [ref] };
  a.commit(owner, initial, branched, "main", 10);
  assert.equal(b.matches(owner, prior.entries, "main"), true);
  assert.equal(b.matches(owner, prior.entries, "main", "family"), false);
  assert.equal(b.matches(owner, [fork, entry], "main", "family"), true);
  const changed = { entries: [entry, { ...fork, sentCount: 5 }], responses: [ref] };
  a.commit(owner, branched, changed, "extra", 10);
  assert.equal(b.matches(owner, branched.entries, "extra"), false);
  const transfer = { ...branched, responses: [{ ...ref, entryKey: "extra" }] };
  assert.throws(() => b.commit(owner, branched, transfer, "main", 10), /未保存/);
  assert.deepEqual(a.readAccount(owner).responses, [ref]);
});

test("SQLite 增量写入：未改动行不被重写，修改保持原顺序，后续写失败整笔回滚", t => {
  const { open, db } = fixture(t);
  const store = open();
  store.commit(owner, empty, both, undefined, 10);
  const control = db();
  control.exec(`CREATE TRIGGER keep_extra BEFORE UPDATE ON conversation_rows
    WHEN OLD.row_key = 'extra' BEGIN SELECT RAISE(ABORT, 'unchanged'); END`);
  const updated = { entries: [{ ...entry, sentCount: 3 }, extra], responses: [ref, extraRef] };
  store.commit(owner, both, updated, "main", 10);
  const saved = store.readAccount(owner);
  assert.deepEqual(saved.entries, updated.entries);
  const blocked = { entries: [entry, { ...extra, sentCount: 4 }], responses: [ref, extraRef] };
  assert.throws(() => store.commit(owner, saved, blocked, "main", 10), /未保存/);
  assert.deepEqual(store.readAccount(owner), saved);
});

test("SQLite 容量：会话层淘汰最旧映射及响应，存储层拒绝跨实例合并溢出", t => {
  const { open, warnings } = fixture(t);
  const store = open();
  let now = 100;
  const registry = new ConversationRegistry({ store, now: () => ++now, max: 2 });
  for (const key of ["a", "b", "c"])
    registry.bindResponse(key, registry.bind(key, { accountKey: owner, orgId: "team", jamId: key }));
  const saved = store.readAccount(owner);
  assert.deepEqual(saved.entries.map(row => row.key), ["b", "c"]);
  assert.deepEqual(saved.responses.map(row => row.responseId), ["b", "c"]);
  assert.throws(() => store.commit(owner, empty, initial, "main", 2), /未保存/);
  const tooMany = { ...saved, responses: [...saved.responses, { responseId: "d", entryKey: "b" }] };
  assert.throws(() => store.commit(owner, saved, tooMany, "b", 2), /未保存/);
  assert.deepEqual(store.readAccount(owner), saved);
  const reload = new ConversationRegistry({ store: open(), now: () => now, max: 1 });
  assert.equal(reload.getResponse("c"), reload.get("c"));
  assert.deepEqual(store.readAccount(owner).entries.map(row => row.key), ["c"]);
  assert.deepEqual(warnings, []);
});

test("SQLite 坏数据：重复标识、孤立响应、错误版本、损坏文件和坏行不能覆盖有效数据", t => {
  const { dir, open, db, warnings } = fixture(t);
  const store = open();
  const old = new FileConversationStore({ dir });
  store.commit(owner, empty, initial, "main", 10);
  for (const invalid of [
    { entries: [entry, entry], responses: [] }, { entries: [entry], responses: [ref, ref] },
    { entries: [null], responses: [] }, { entries: [], responses: [ref] },
  ]) assert.throws(() => store.commit(owner, initial, invalid, "main", 10), /未保存/);
  const broken = "{ private-data";
  fs.writeFileSync(old.fileOf("broken"), broken);
  fs.writeFileSync(old.fileOf("future"), JSON.stringify({ version: 2, accountKey: "future", ...initial }));
  for (const key of ["broken", "future"]) {
    assert.throws(() => store.readAccount(key), /invalid conversation snapshot/);
    assert.throws(() => store.commit(key, empty, initial, "main", 10), /未保存/);
  }
  assert.equal(fs.readFileSync(old.fileOf("broken"), "utf8"), broken);
  store.commit("damaged", empty, both, undefined, 10);
  const raw = db();
  raw.run("UPDATE conversation_rows SET payload = ? WHERE account_key = ? AND row_key = ?", broken, "damaged", "main");
  assert.deepEqual(store.loadAll(), [{ version: 1, accountKey: owner, ...initial }]);
  assert.equal(store.matches("damaged", both.entries, "extra"), false);
  assert.throws(() => store.readAccount("damaged"), /^Error: invalid conversation snapshot$/);
  assert.throws(() => store.commit("damaged", both, empty, "main", 10), /未保存/);
  assert.equal(raw.get("SELECT payload FROM conversation_rows WHERE account_key = ? AND row_key = ?",
    "damaged", "main").payload, broken);
  assert.equal(warnings.length, 2);
  for (const message of warnings) {
    assert.ok(!message.includes(dir));
    assert.doesNotMatch(message, /private-data|SELECT|damaged|broken/);
  }
});

// 子进程只使用本测试的临时状态目录，不依赖额外的 fixture 文件或应用入口。
const storeUrl = new URL("../src/capy/adapters/capy/sqlite-conversation-store.mjs", import.meta.url);
const writer = `
  import { once } from "node:events";
  import { SqliteConversationStore } from ${JSON.stringify(storeUrl.href)};
  const store = new SqliteConversationStore({ dir: process.env.MAGPIE_CAPY_STATE_DIR });
  const empty = { entries: [], responses: [] };
  try {
    for (let i = 0; i < 80; i++) {
      const key = process.argv[1] + i;
      const next = {
        entries: [{ key, jamId: key, pad: "汉".repeat(128) }],
        responses: [{ responseId: key, entryKey: key }],
      };
      // 不重试。任何一次写失败（包括 EPERM 或 SQLITE_BUSY）都必须导致测试失败。
      store.commit("shared", empty, next, key, 256);
      if (i === 0) {
        const start = once(process, "message");
        process.send("ready");
        if ((await start)[0] !== "start") throw new Error("unexpected barrier");
      }
    }
  } finally {
    store.close();
  }
`;

test("SQLite WAL 并发：两个独立进程各写 80 个键和响应，父进程每毫秒读到完整快照", async t => {
  const { root, dir, open, db, warnings } = fixture(t);
  const reader = open();
  const children = [], exits = [], ready = [];
  let errors = "";
  try {
    for (const name of ["a", "b"]) {
      const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", writer, name], {
        env: { ...process.env, MAGPIE_CAPY_STATE_DIR: dir }, cwd: root, windowsHide: true,
        timeout: 20_000, stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      children.push(child);
      child.stderr.setEncoding("utf8").on("data", data => { errors += data; });
      const exit = once(child, "close").then(([code]) => code);
      exits.push(exit);
      ready.push(Promise.race([once(child, "message").then(([value]) => value), exit]));
    }
    assert.deepEqual(await Promise.all(ready), ["ready", "ready"]);
    let last = 0;
    function observe() {
      const { entries, responses } = reader.readAccount("shared");
      const keys = entries.map(row => row.key);
      assert.ok(keys.length >= last);
      assert.equal(new Set(keys).size, keys.length);
      assert.ok(entries.every(row => row.key === row.jamId && row.pad === "汉".repeat(128)));
      assert.deepEqual(responses.map(row => row.entryKey), keys);
      assert.deepEqual(responses.map(row => row.responseId), keys);
      last = keys.length;
      return keys;
    }
    assert.equal(observe().length, 2);
    for (const child of children) child.send("start");
    let done = false;
    const finished = Promise.all(exits).then(codes => { done = true; return codes; });
    let reads = 0;
    while (!done) {
      observe();
      reads++;
      await wait(1);
    }
    assert.deepEqual(await finished, [0, 0]);
    assert.ok(reads > 0);
    assert.ok(!errors.includes("EPERM"));
    assert.equal(errors.length, 0);
    assert.deepEqual(warnings, []);
    const expected = ["a", "b"].flatMap(name => Array.from({ length: 80 }, (_, i) => name + i));
    assert.deepEqual(observe().sort(), expected.sort());
    const control = db();
    assert.equal(control.get("PRAGMA integrity_check").integrity_check, "ok");
    control.close();
    reader.close();
    assert.deepEqual(fs.readdirSync(dir), ["conversations.sqlite"]);
    t.diagnostic(`160/160，写入期间读取 ${reads} 次，EPERM 0，损坏 0`);
  } finally {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
    await Promise.allSettled(exits);
  }
});
