import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { StateFileLock } from "../platform/state-file-lock.mjs";
import { VERSION, matchesSnapshot, reconcileSnapshot, validSnapshot } from "./snapshot-reconciler.mjs";

const PREFIX = "threads-";
const SUFFIX = ".json";
const RETRY_DELAYS_MS = [1, 2, 4, 8, 16];
const RETRY_MAX_MS = 64;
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

// Windows 上打开目标文件的读句柄会阻止 renameSync 覆盖。连续轮询不能在写者
// 每次退避时重新占用目标。只在打开前让行，不拿锁、不回收锁，也不缓存旧读数。
function yieldToWriter(file) {
  if (os.platform() !== "win32") return;
  const { lockFile } = new StateFileLock(file);
  if (!fs.existsSync(lockFile)) return;
  const deadline = performance.now() + RETRY_MAX_MS;
  const sleeper = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  for (const delay of RETRY_DELAYS_MS) {
    if (performance.now() + delay > deadline) break;
    Atomics.wait(sleeper, 0, 0, delay);
    if (!fs.existsSync(lockFile)) break;
  }
  // 连续写入或遗留锁也不能阻塞读取。检查后新来的写者仍由原子替换和锁内重试保护。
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
      const delay = RETRY_DELAYS_MS[attempt];
      if (os.platform() !== "win32" || !REPLACE_BUSY.has(error.code) || !delay) throw error;
      if (!lock.owns(owner)) throw new Error("lost lock");
      deadline ??= performance.now() + RETRY_MAX_MS;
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
        yieldToWriter(file);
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
    const file = this.fileOf(accountKey);
    yieldToWriter(file);
    return this.#readSnapshot(accountKey, file);
  }

  #readSnapshot(accountKey, file) {
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return { entries: [], responses: [] };
      if (error?.code) throw new SnapshotIOError("readFileSync", error);
      throw new Error("invalid conversation snapshot");
    }
    if (!validSnapshot(doc) || doc.accountKey !== accountKey)
      throw new Error("invalid conversation snapshot");
    return doc;
  }

  matches(accountKey, baseline, key, family, scope) {
    if (!this.dir) return true;
    try {
      const current = this.readAccount(accountKey).entries;
      return matchesSnapshot(baseline, current, key, family, scope);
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
      // 已持有写锁，首次读取与替换重试均不能等待自己的锁。
      const disk = this.#readSnapshot(accountKey, file);
      const { snapshot: merged } = reconcileSnapshot(base, next, disk, guard, max);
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
      replaceSnapshot(tmp, file, lock, owner, () => same(disk, this.#readSnapshot(accountKey, file)));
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
