import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { StateFileLock } from "../platform/state-file-lock.mjs";

const VERSION = 1;
const PREFIX = "threads-";
const SUFFIX = ".json";
const REPLACE_DELAYS_MS = [1, 2, 4, 8, 16];
const REPLACE_MAX_MS = 64;
const REPLACE_BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

// 不携带系统异常的 message、path、dest 或 cause，告警只暴露固定操作名和错误码。
class SnapshotIOError extends Error {
  constructor(operation, error) {
    const code = /^E[A-Z0-9_]{1,31}$/u.test(error?.code) ? error.code : "UNKNOWN";
    super(`会话快照 ${operation} 失败（${code}），本次未保存`);
    this.code = code;
    this.operation = operation;
  }
}

function snapshotIO(operation, ...args) {
  try {
    return fs[operation](...args);
  } catch (error) {
    throw new SnapshotIOError(operation, error);
  }
}

// 临时文件已关闭。始终持有同一代锁，退避后连其他进程新增的独立行也不能覆盖。
function replaceSnapshot(tmp, file, lock, owner, unchanged) {
  let deadline, sleeper;
  for (let attempt = 0; ; attempt++) {
    if (!lock.owns(owner)) throw new Error("lost lock");
    try {
      snapshotIO("renameSync", tmp, file);
      return;
    } catch (error) {
      const delay = REPLACE_DELAYS_MS[attempt];
      if (os.platform() !== "win32" || !REPLACE_BUSY.has(error.code) || !delay) throw error;
      if (!lock.owns(owner)) throw new Error("lost lock");
      deadline ??= performance.now() + REPLACE_MAX_MS;
      if (performance.now() + delay > deadline) throw error;
      sleeper ??= new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      Atomics.wait(sleeper, 0, 0, delay);
      if (!lock.owns(owner)) throw new Error("lost lock");
      if (performance.now() >= deadline) throw error;
      if (!unchanged()) throw new Error("snapshot conflict");
      if (performance.now() >= deadline) throw error;
    }
  }
}

function safeName(accountKey) {
  const safe = String(accountKey ?? "").replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 120);
  return safe || "default";
}

function shortHash(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 8);
}

function validSnapshot(doc) {
  return doc?.version === VERSION && typeof doc.accountKey === "string" && !!doc.accountKey.trim()
    && Array.isArray(doc.entries) && Array.isArray(doc.responses);
}

function indexBy(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const id = row?.[key];
    if (!id || typeof id !== "string" || map.has(id)) throw new Error("invalid snapshot");
    map.set(id, row);
  }
  return map;
}

// 比较本实例上次读写的版本与本次提交。仅将本机修改应用到锁内重读的快照。
// 从未修改的旧行不能复活。响应引用还必须核对其目标会话，避免指向后来同键的线程。
function mergeRows(before, next, disk, key, check = () => {}) {
  const old = indexBy(before, key);
  const local = indexBy(next, key);
  const result = new Map(disk);
  for (const id of new Set([...old.keys(), ...local.keys()])) {
    const prev = old.get(id);
    const row = local.get(id);
    if (same(row, prev)) continue;
    if (!same(prev, disk.get(id))) throw new Error("snapshot conflict");
    check(prev, row);
    if (row) result.set(id, row);
    else result.delete(id);
  }
  return result;
}

function reconcile(base, next, disk, guard, max) {
  const loaded = indexBy(base.entries, "key");
  const current = indexBy(disk.entries, "key");
  const checkEntry = key => {
    if (key && !same(loaded.get(key), current.get(key))) throw new Error("stale mapping");
  };
  checkEntry(guard);
  const entries = mergeRows(base.entries, next.entries, current, "key", (prev, row) => {
    if (prev && (prev.jamId !== row?.jamId || prev.generation !== row?.generation)) {
      const refs = snapshot => snapshot.responses.filter(r => r.entryKey === prev.key);
      if (!same(refs(base), refs(disk))) throw new Error("references changed");
    }
  });
  const responses = mergeRows(base.responses, next.responses, indexBy(disk.responses, "responseId"),
    "responseId", (prev, row) => {
      checkEntry(prev?.entryKey);
      checkEntry(row?.entryKey);
    });
  if (entries.size > max || responses.size > max) throw new Error("snapshot capacity");
  for (const ref of responses.values())
    if (!entries.has(ref.entryKey)) throw new Error("unbound response");
  return { entries: [...entries.values()], responses: [...responses.values()] };
}

export class FileConversationStore {
  dir;
  onWarn;
  prepared = false;

  constructor({ dir, onWarn } = {}) {
    this.dir = dir ? path.resolve(dir) : "";
    this.onWarn = onWarn;
  }

  prepare() {
    if (this.prepared || !this.dir)
      return;
    this.prepared = true;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch {}
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(this.dir, 0o700);
      } catch {}
    }
  }

  fileOf(accountKey) {
    return path.join(this.dir, `${PREFIX}${safeName(accountKey)}-${shortHash(accountKey)}${SUFFIX}`);
  }

  loadAll() {
    if (!this.dir)
      return [];
    let names;
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const docs = [];
    for (const name of names) {
      if (!name.startsWith(PREFIX) || !name.endsWith(SUFFIX))
        continue;
      const file = path.join(this.dir, name);
      try {
        const doc = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!validSnapshot(doc) || file !== this.fileOf(doc.accountKey))
          continue;
        docs.push(doc);
      } catch (error) {
        this.onWarn?.("读取线程复用缓存失败，已保留原文件");
      }
    }
    return docs;
  }

  readAccount(accountKey) {
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(this.fileOf(accountKey), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return { entries: [], responses: [] };
      if (error?.code) throw new SnapshotIOError("readFileSync", error);
      throw new Error("invalid conversation snapshot");
    }
    if (!validSnapshot(doc) || doc.accountKey !== accountKey)
      throw new Error("invalid conversation snapshot");
    return doc;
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
    const file = this.fileOf(accountKey);
    const lock = new StateFileLock(file);
    const owner = lock.acquireLock();
    if (!owner) throw new Error("线程缓存正在写入，本次未保存");
    const tmp = `${file}.${owner}.tmp`;
    let staged = false;
    try {
      const disk = this.readAccount(accountKey);
      const merged = reconcile(base, next, disk, guard, max);
      if (!merged.entries.length && !merged.responses.length) {
        if (!lock.owns(owner)) throw new Error("lost lock");
        if (fs.existsSync(file)) snapshotIO("unlinkSync", file);
        return;
      }
      const doc = { version: VERSION, accountKey, ...merged };
      const fd = snapshotIO("openSync", tmp, "wx", 0o600);
      staged = true;
      try {
        snapshotIO("writeFileSync", fd, JSON.stringify(doc, null, 2), "utf8");
      } finally {
        snapshotIO("closeSync", fd);
      }
      replaceSnapshot(tmp, file, lock, owner, () => same(disk, this.readAccount(accountKey)));
      staged = false;
    } catch (error) {
      if (error instanceof SnapshotIOError) throw error;
      throw new Error("会话快照已变化或不可用，本次未保存");
    } finally {
      if (staged) {
        try { fs.unlinkSync(tmp); } catch {}
      }
      lock.releaseLock(owner);
    }
  }
}
