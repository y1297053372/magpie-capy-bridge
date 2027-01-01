import { isDeepStrictEqual as same } from "node:util";

export const VERSION = 1;

export function validSnapshot(doc) {
  return doc?.version === VERSION && typeof doc.accountKey === "string" && !!doc.accountKey.trim()
    && Array.isArray(doc.entries) && Array.isArray(doc.responses);
}

export function indexBy(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const id = row?.[key];
    if (!id || typeof id !== "string" || result.has(id)) throw new Error("invalid snapshot");
    result.set(id, row);
  }
  return result;
}

// 只在本实例已知的行中选择淘汰对象。租约和活跃交付由会话层判定，不能从磁盘猜测。
// 会话按最后使用时间淘汰（同时间保留插入顺序），响应先去掉悬空引用，再按插入顺序淘汰。
export function planSnapshotEvictions(entries, responses, max, protectedKeys) {
  const evicted = new Set();
  const removed = new Set();
  if (entries.size > max) {
    const candidates = [...entries.values()].filter(entry => !entry.busy && !protectedKeys.has(entry.key))
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const entry of candidates) {
      if (entries.size - evicted.size <= max) break;
      evicted.add(entry);
    }
    for (const [id, record] of responses)
      if (evicted.has(record.entry)) removed.add(id);
  }
  if (responses.size - removed.size > max) {
    for (const [id, record] of responses) {
      if (responses.size - removed.size <= max) break;
      if (!protectedKeys.has(record.entry.key)) removed.add(id);
    }
  }
  return { evicted, removed };
}

// 只把本地相对基线的增删改应用到锁内重读的行。未改动的旧行不能复活。
// 文件使用完整快照，SQLite 只写 changes，更新均保留原有的插入顺序。
export function reconcileSnapshot(base, next, disk, guard, max) {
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
  // 会话层按活跃租约和交付状态选择淘汰行。合并后仍超限或有悬空引用时，
  // 不得擅自裁掉其他宿主的行，整笔拒绝。
  if (entries.size > max || responses.size > max) throw new Error("snapshot capacity");
  for (const ref of responses.values())
    if (!entries.has(ref.entryKey)) throw new Error("unbound response");
  return { snapshot: { entries: [...entries.values()], responses: [...responses.values()] }, changes };
}

export function matchesSnapshot(baseline, current, key, family, scope = key) {
  const pick = rows => rows.find(row => row.key === key);
  if (!same(pick(baseline), pick(current))) return false;
  if (!family) return true;
  const forks = rows => rows.filter(row => row.key === scope || row.forkOf === family)
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return same(forks(baseline), forks(current));
}
