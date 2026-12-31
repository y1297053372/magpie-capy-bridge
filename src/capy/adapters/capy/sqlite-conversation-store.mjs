import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { openSqliteDatabase } from "../platform/sqlite-adapter.mjs";
import { FileConversationStore } from "./conversation-store.mjs";

const VERSION = 1;
const SELECT_ROWS = `
  SELECT a.account_key, a.version, r.kind, r.row_key, r.payload
  FROM conversation_accounts AS a
  LEFT JOIN conversation_rows AS r ON r.account_key = a.account_key`;

function indexBy(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const id = row?.[key];
    if (!id || typeof id !== "string" || result.has(id)) throw new Error("invalid snapshot");
    result.set(id, row);
  }
  return result;
}

// 与 FileConversationStore 的私有 reconcile 保持相同的三方合并规则。
// 额外记录本地增删改，未改变的行即使已被其他实例删除也不会写回。
function reconcile(base, next, disk, guard, max) {
  const changes = [];
  function mergeRows(kind, key, old, current, check) {
    const local = indexBy(next[kind], key);
    const result = new Map(current);
    for (const id of new Set([...old.keys(), ...local.keys()])) {
      const prev = old.get(id);
      const row = local.get(id);
      if (same(row, prev)) continue;
      if (!same(prev, current.get(id))) throw new Error("snapshot conflict");
      check(prev, row);
      if (row) result.set(id, row);
      else result.delete(id);
      changes.push({ kind, id, row });
    }
    return result;
  }

  const loaded = indexBy(base.entries, "key");
  const current = indexBy(disk.entries, "key");
  const checkEntry = key => {
    if (key && !same(loaded.get(key), current.get(key))) throw new Error("stale mapping");
  };
  checkEntry(guard);
  const entries = mergeRows("entries", "key", loaded, current, (prev, row) => {
    if (prev && (prev.jamId !== row?.jamId || prev.generation !== row?.generation)) {
      const refs = snapshot => snapshot.responses.filter(r => r.entryKey === prev.key);
      if (!same(refs(base), refs(disk))) throw new Error("references changed");
    }
  });
  const responses = mergeRows("responses", "responseId", indexBy(base.responses, "responseId"),
    indexBy(disk.responses, "responseId"), (prev, row) => {
      checkEntry(prev?.entryKey);
      checkEntry(row?.entryKey);
    });
  if (entries.size > max || responses.size > max) throw new Error("snapshot capacity");
  for (const ref of responses.values())
    if (!entries.has(ref.entryKey)) throw new Error("unbound response");
  return changes;
}

function decode(rows) {
  const { account_key: accountKey, version } = rows[0];
  if (version !== VERSION || !accountKey.trim()) throw new Error("invalid conversation snapshot");
  const doc = { version, accountKey, entries: [], responses: [] };
  for (const { kind, row_key: id, payload } of rows) {
    if (kind === null) continue; // LEFT JOIN 的空账户
    const row = JSON.parse(payload);
    const key = kind === "entries" ? "key" : kind === "responses" ? "responseId" : null;
    if (!key || !id || row?.[key] !== id) throw new Error("invalid conversation snapshot");
    doc[kind].push(row);
  }
  return doc;
}

export class SqliteConversationStore {
  #db;
  #closed = false;
  #legacy;

  constructor({ dir, onWarn } = {}) {
    this.#legacy = new FileConversationStore({ dir, onWarn });
    this.dir = this.#legacy.dir;
    this.onWarn = onWarn;
  }

  prepare() {
    if (!this.dir || this.#db) return;
    if (this.#closed) throw new Error("会话存储已关闭");
    let db;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const file = path.join(this.dir, "conversations.sqlite");
      if (process.platform !== "win32") {
        fs.chmodSync(this.dir, 0o700);
        // WAL 和共享内存文件继承主文件的权限，须在打开数据库之前设置。
        fs.closeSync(fs.openSync(file, "a", 0o600));
        fs.chmodSync(file, 0o600);
      }
      db = openSqliteDatabase(file);
      // 清空后保留账户标记，避免重启时从保留的旧 JSON 复活已删除的会话。
      db.exec(`CREATE TABLE IF NOT EXISTS conversation_accounts (
        account_key TEXT NOT NULL PRIMARY KEY, version INTEGER NOT NULL
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS conversation_rows (
        seq INTEGER PRIMARY KEY, account_key TEXT NOT NULL, kind TEXT NOT NULL,
        row_key TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(account_key, kind, row_key)
      )`);
      // 已有同名表时 IF NOT EXISTS 不检查列，须在工厂还能安全回退时验证。
      db.all(SELECT_ROWS + " ORDER BY r.seq LIMIT 0");
      this.#db = db;
    } catch {
      try { db?.close(); } catch {}
      throw new Error("SQLite 会话存储初始化失败");
    }
  }

  #read(accountKey) {
    const rows = this.#db.all(SELECT_ROWS + " WHERE a.account_key = ? ORDER BY r.seq", accountKey);
    return rows.length ? decode(rows) : undefined;
  }

  #apply(accountKey, changes) {
    for (const { kind, id, row } of changes) {
      if (!row) {
        this.#db.run("DELETE FROM conversation_rows WHERE account_key = ? AND kind = ? AND row_key = ?",
          accountKey, kind, id);
      } else {
        // 更新保留 seq，维持原快照的插入顺序（包括响应淘汰顺序）。
        this.#db.run(`INSERT INTO conversation_rows (account_key, kind, row_key, payload)
          VALUES (?, ?, ?, ?) ON CONFLICT(account_key, kind, row_key) DO UPDATE SET payload = excluded.payload`,
          accountKey, kind, id, JSON.stringify(row));
      }
    }
  }

  #insert(accountKey, doc) {
    this.#db.run("INSERT INTO conversation_accounts (account_key, version) VALUES (?, ?)", accountKey, VERSION);
    // 原样保留版本 1 行，过期或悬空的旧引用由 ConversationRegistry 加载时清理。
    for (const [kind, key] of [["entries", "key"], ["responses", "responseId"]]) {
      const rows = indexBy(doc[kind], key);
      this.#apply(accountKey, Array.from(rows, ([id, row]) => ({ kind, id, row })));
    }
  }

  #import(doc) {
    return this.#db.transaction(() => {
      // 等待写锁期间另一宿主可能已迁移、修改，甚至清空该账户。
      const current = this.#read(doc.accountKey);
      if (current) return current;
      this.#insert(doc.accountKey, doc);
      return doc;
    });
  }

  #migrateFiles() {
    const names = new Set(fs.readdirSync(this.dir).filter(n => n.startsWith("threads-") && n.endsWith(".json")));
    if (!names.size) return;
    for (const { account_key } of this.#db.all("SELECT account_key FROM conversation_accounts"))
      names.delete(path.basename(this.#legacy.fileOf(account_key)));
    for (const name of names) {
      try {
        const file = path.join(this.dir, name);
        const doc = JSON.parse(fs.readFileSync(file, "utf8"));
        if (doc?.version !== VERSION || typeof doc.accountKey !== "string" || !doc.accountKey.trim()
          || !Array.isArray(doc.entries) || !Array.isArray(doc.responses) || file !== this.#legacy.fileOf(doc.accountKey))
          continue;
        this.#import(doc);
      } catch {
        this.onWarn?.("迁移线程复用缓存失败，已保留原文件");
      }
    }
  }

  loadAll() {
    if (!this.dir) return [];
    this.prepare();
    try {
      this.#migrateFiles();
      const rows = this.#db.all(SELECT_ROWS + " ORDER BY a.account_key, r.seq");
      const docs = [];
      for (const group of Map.groupBy(rows, row => row.account_key).values()) {
        try {
          const doc = decode(group);
          if (doc.entries.length || doc.responses.length) docs.push(doc);
        } catch {
          this.onWarn?.("读取线程复用缓存失败，已保留原数据");
        }
      }
      return docs;
    } catch {
      throw new Error("读取 SQLite 会话快照失败");
    }
  }

  readAccount(accountKey) {
    if (!this.dir) return { entries: [], responses: [] };
    this.prepare();
    try {
      let doc = this.#read(accountKey);
      if (!doc) {
        const legacy = this.#legacy.readAccount(accountKey);
        if (!legacy.version) return legacy;
        doc = this.#import(legacy);
      }
      return doc.entries.length || doc.responses.length ? doc : { entries: [], responses: [] };
    } catch {
      throw new Error("invalid conversation snapshot");
    }
  }

  matches(accountKey, baseline, key, family, scope = key) {
    if (!this.dir) return true;
    try {
      const current = this.readAccount(accountKey).entries;
      const pick = rows => rows.find(row => row.key === key);
      if (!same(pick(baseline), pick(current))) return false;
      if (!family) return true;
      const forks = rows => rows.filter(row => row.key === scope || row.forkOf === family)
        .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
      return same(forks(baseline), forks(current));
    } catch {
      return false;
    }
  }

  commit(accountKey, base, next, guard, max) {
    if (!this.dir || !accountKey) return;
    this.prepare();
    try {
      this.#db.transaction(() => {
        let disk = this.#read(accountKey);
        if (!disk) {
          disk = this.#legacy.readAccount(accountKey);
          this.#insert(accountKey, disk);
        }
        this.#apply(accountKey, reconcile(base, next, disk, guard, max));
      });
    } catch {
      throw new Error("会话快照已变化或不可用，本次未保存");
    }
  }

  close() {
    this.#closed = true;
    this.#db?.close();
    this.#db = undefined;
  }
}
