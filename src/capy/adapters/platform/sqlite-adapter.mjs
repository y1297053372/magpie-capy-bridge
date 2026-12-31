import { createRequire, isBuiltin } from "node:module";

// 只探测能力。加载 node:sqlite 本身就可能向 stderr 写 ExperimentalWarning。
export function detectSqliteRuntime() {
  if (Boolean(process.versions?.bun)) return "bun";
  if (process.getBuiltinModule && isBuiltin("node:sqlite")) return "node";
  return "none";
}

function sqliteCall(fn) {
  try {
    return fn();
  } catch {
    // 两种驱动的异常都可能带文件名、SQL 片段或绑定值。
    throw new Error("SQLite 操作失败");
  }
}

function enableWal(db, busyTimeoutMs) {
  // 两个宿主同时打开空库时，切换日志模式要从共享锁升级到排他锁。
  // 为避免互相等待，SQLite 可能跳过 busy_handler 直接返回 SQLITE_BUSY。
  // 只在这一步重新执行已结束的 PRAGMA，绝不重放事务或业务回调。
  const deadline = performance.now() + busyTimeoutMs;
  let sleeper;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      const busy = error?.code === "SQLITE_BUSY" || ((error?.errcode ?? error?.errno) & 0xff) === 5;
      const remaining = deadline - performance.now();
      if (!busy || remaining <= 0) throw error;
      sleeper ??= new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(sleeper, 0, 0, Math.min(5, remaining));
    }
  }
}

export function openSqliteDatabase(filePath, { busyTimeoutMs = 5000 } = {}) {
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 0x7fffffff)
    throw new RangeError("无效的 SQLite 等待时间");

  const runtime = detectSqliteRuntime();
  const db = sqliteCall(() => {
    if (runtime === "bun") {
      const { Database } = createRequire(import.meta.url)("bun:sqlite");
      return new Database(filePath, { create: true, readwrite: true });
    }
    const { DatabaseSync } = process.getBuiltinModule?.("node:sqlite") ?? {};
    return new DatabaseSync(filePath);
  });

  const statement = sql => runtime === "bun" ? db.query(sql) : db.prepare(sql);
  const exec = sql => sqliteCall(() => { db.exec(sql); });
  let closed = false;
  function close() {
    if (closed) return;
    sqliteCall(() => db.close());
    closed = true;
  }

  try {
    exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    sqliteCall(() => enableWal(db, busyTimeoutMs));
    // 部分文件系统不支持 WAL，PRAGMA 可能成功返回原来的日志模式。
    if (filePath !== ":memory:" && sqliteCall(() => statement("PRAGMA journal_mode").get())?.journal_mode !== "wal")
      throw new Error("SQLite WAL 不可用");
    exec("PRAGMA synchronous = NORMAL");
    exec("PRAGMA temp_store = MEMORY");
  } catch (error) {
    try { close(); } catch {}
    throw error;
  }

  return {
    exec,
    get(sql, ...params) {
      const row = sqliteCall(() => statement(sql).get(...params));
      return row == null ? undefined : { ...row };
    },
    all(sql, ...params) {
      return sqliteCall(() => statement(sql).all(...params)).map(row => ({ ...row }));
    },
    run(sql, ...params) {
      return sqliteCall(() => statement(sql).run(...params));
    },
    transaction(fn) {
      // 在读基线前取得写锁。BEGIN 失败时不能回滚外层事务。
      exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        if (typeof result?.then === "function") throw new TypeError("SQLite 事务需要同步回调");
        exec("COMMIT");
        return result;
      } catch (error) {
        try { exec("ROLLBACK"); } catch {}
        throw error;
      }
    },
    close,
  };
}
