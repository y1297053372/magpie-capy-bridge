import { StateFileLock } from "../adapters/platform/state-file-lock.mjs";
import { ToolOutputCache } from "./tool-outputs.mjs";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// 只比较协议中的 JSON 值。对象键顺序无关，数组顺序和每个值的类型都参与比较。
function signature(handler, params) {
  const text = JSON.stringify([handler, params], (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value);
  return createHash("sha256").update(text).digest("hex");
}

const LEDGER_VERSION = 1;
const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_RECORDS = 256;
const SETTLEMENT_RETRY_MS = [25, 100, 400];
const REASONS = new Set([
  "client_result", "upstream_cancel", "tool_timeout", "missing_result", "declaration_changed",
  "unregister", "caller_abort", "fail_all", "tool_failure", "device_result",
]);

export function settlementReason(reason) {
  return REASONS.has(reason) ? reason : "tool_failure";
}

function digest(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function validRecord(item) {
  const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  return item && hash(item.key) && hash(item.lookupKey) && hash(item.signature)
    && (item.outputKey === undefined || hash(item.outputKey))
    && (item.nonce === undefined || (typeof item.nonce === "string" && /^[a-f0-9]{16,64}$/u.test(item.nonce)))
    && Number.isFinite(item.at) && (item.state === "pending" || item.state === "completed");
}

// 只保存防重所需的摘要，不保存调用编号、jam、处理器、参数、工具结果或认证资料。
export class InvocationLedger {
  file;
  now;
  ttl;
  maxRecords;
  onWarn;
  records = new Map();
  warned = false;
  diskUnavailable = false;
  lockFile;

  constructor(file, { now = Date.now, ttlMs = DEFAULT_TTL_MS, maxRecords = DEFAULT_MAX_RECORDS, onWarn } = {}) {
    this.file = typeof file === "string" && file.trim() ? path.resolve(file) : "";
    this.now = now;
    this.ttl = Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_TTL_MS;
    this.maxRecords = Number.isInteger(maxRecords) && maxRecords > 0 ? maxRecords : DEFAULT_MAX_RECORDS;
    this.onWarn = onWarn;
    this.lock = this.file ? new StateFileLock(this.file) : null;
  }

  warn(message) {
    if (!this.warned) {
      this.warned = true;
      this.onWarn?.(message);
    }
  }

  acquireLock() {
    if (!this.lock || this.diskUnavailable) return null;
    const owner = this.lock.acquireLock();
    if (!owner) this.warn("调用防重锁暂不可用，已停止新的工具执行");
    return owner;
  }

  releaseLock(owner) {
    this.lock?.releaseLock(owner);
  }

  keyOf(scope, jamId, invocationId) {
    return digest([String(scope ?? ""), String(jamId ?? ""), String(invocationId ?? "")]);
  }

  lookupKeyOf(scope, invocationId) {
    return digest([String(scope ?? ""), String(invocationId ?? "")]);
  }

  // 每次写入都在锁内重读。原子替换可能有相同的 mtime，不能用它判断代次。
  refresh() {
    if (!this.file || this.diskUnavailable)
      return true;
    try {
      const doc = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (doc?.version !== LEDGER_VERSION || !Array.isArray(doc.records))
        throw new Error("invalid ledger");
      const next = new Map();
      for (const item of doc.records) {
        if (!validRecord(item) || next.has(item.key))
          throw new Error("invalid record");
        const { key, lookupKey, signature, nonce = key, state, at } = item;
        next.set(key, { key, lookupKey, signature, nonce, state, at,
          ...(state === "completed" && item.outputKey ? { outputKey: item.outputKey } : {}) });
      }
      this.records = next;
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") {
        this.records.clear();
        return true;
      }
      if (error?.code === "EISDIR" || error?.code === "ENOTDIR") {
        this.diskUnavailable = true;
        this.warn("调用防重路径不可用，当前进程仍会使用内存防重");
        return true;
      }
      // 不能把临时读取失败或未知版本当作空表，后续请求可以重新读取。
      this.warn("无法读取调用防重记录，已保留原文件并停止新的工具执行");
      return false;
    }
  }

  find(scope, jamId, invocationId) {
    if (!this.file || !invocationId)
      return null;
    if (!this.refresh())
      return { blocked: true };
    const item = this.records.get(this.keyOf(scope, jamId, invocationId));
    return item && item.at > this.now() - this.ttl ? item : null;
  }

  findUnique(scope, invocationId) {
    if (!this.file || !invocationId)
      return null;
    if (!this.refresh())
      return { blocked: true };
    return this.unique(scope, invocationId, this.now() - this.ttl);
  }

  unique(scope, invocationId, cutoff) {
    const lookupKey = this.lookupKeyOf(scope, invocationId);
    let found = null;
    for (const item of this.records.values()) {
      if (item.at <= cutoff || item.lookupKey !== lookupKey)
        continue;
      if (found)
        return { conflict: true };
      found = item;
    }
    return found;
  }

  update(change) {
    const owner = this.acquireLock();
    if (owner === null)
      return null;
    if (!owner)
      return { blocked: true };
    try {
      if (!this.refresh())
        return { blocked: true };
      const now = this.now();
      const outcome = change(now);
      if (!outcome?.changed)
        return outcome;
      for (const [key, item] of this.records) {
        if (item.at <= now - this.ttl)
          this.records.delete(key);
      }
      return this.flush(owner) ? outcome : { blocked: true };
    } finally {
      this.releaseLock(owner);
    }
  }

  claim(scope, jamId, invocationId, itemSignature) {
    if (!this.file || !invocationId)
      return null;
    return this.update((now) => {
      const key = this.keyOf(scope, jamId, invocationId);
      const cutoff = now - this.ttl;
      const existing = jamId ? this.records.get(key) : this.unique(scope, invocationId, cutoff);
      if (existing?.conflict || (existing && existing.key !== key))
        return { conflict: true };
      if (existing && existing.at > cutoff)
        return { item: existing, created: false };

      // 容量压力不能淘汰在途操作。全部在途时拒绝新占用，不扩大文件上限。
      const active = [...this.records.values()].filter((item) => item.at > cutoff);
      if (active.length >= this.maxRecords) {
        const count = active.length - this.maxRecords + 1;
        const completed = active.filter((item) => item.state === "completed").sort((a, b) => a.at - b.at);
        if (completed.length < count)
          return { blocked: true };
        for (let i = 0; i < count; i += 1)
          this.records.delete(completed[i].key);
      }
      const item = {
        key, lookupKey: this.lookupKeyOf(scope, invocationId), signature: itemSignature,
        nonce: randomBytes(12).toString("hex"), state: "pending", at: now
      };
      this.records.set(key, item);
      return { item, created: true, changed: true };
    });
  }

  complete(item, onSuperseded) {
    this.settle(item, this.now(), onSuperseded);
  }

  release(item) {
    this.settle(item, null);
  }

  // 只补写已发生的结算或释放，不重做占用、工具执行或响应。延迟不延长 TTL。
  settle(item, completedAt, onSuperseded, attempt = 0) {
    if (!item?.key)
      return;
    const outcome = this.update(() => {
      const current = this.records.get(item.key);
      if (!current || current.nonce !== item.nonce)
        return { superseded: true };
      if (current.state !== "pending")
        return;
      this.records.delete(item.key);
      // 同一毫秒完成时也按完成顺序淘汰。
      if (completedAt !== null)
        this.records.set(item.key, { ...current, state: "completed", at: completedAt,
          ...(item.outputKey ? { outputKey: item.outputKey } : {}) });
      return { changed: true };
    });
    if (outcome?.superseded)
      onSuperseded?.();
    if (outcome?.blocked && attempt < SETTLEMENT_RETRY_MS.length) {
      const timer = setTimeout(() => this.settle(item, completedAt, onSuperseded, attempt + 1),
        SETTLEMENT_RETRY_MS[attempt]);
      timer.unref?.();
    }
  }

  flush(owner) {
    const temp = `${this.file}.${owner}.tmp`;
    let staged = false;
    try {
      const records = [...this.records.values()];
      const fd = fs.openSync(temp, "wx", 0o600);
      staged = true;
      try {
        fs.writeFileSync(fd, JSON.stringify({ version: LEDGER_VERSION, records }), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      if (!this.lock.owns(owner))
        return false;
      fs.renameSync(temp, this.file);
      staged = false;
      return true;
    } catch {
      this.warn("调用防重记录写入失败，未确认登记的新调用不会执行");
      return false;
    } finally {
      if (staged) {
        try { fs.unlinkSync(temp); } catch {}
      }
    }
  }
}

// 终态与其缓存共享交付状态。隧道有流控时，只有异步写入成功才算送达响应方。
function deliver(respond, envelope, result) {
  if (!respond) return;
  const written = success => {
    if (success === false || !result || result.delivered || envelope === unavailable) return;
    result.delivered = true;
    for (const listener of result.listeners ?? []) listener();
    result.listeners?.clear();
  };
  try {
    const sent = respond(envelope);
    // 流控返回的 Promise 表示响应方已接手，写入最终仍可能失败。
    if (sent !== false && envelope !== unavailable) result.accepted = true;
    if (typeof sent?.then === "function")
      Promise.resolve(sent).then(written, () => {});
    else
      written(sent);
  } catch {
    // 单条响应链路失败不能阻止其他等待者拿到结果。
  }
}

const unavailable = {
  status: "failed",
  error: {
    code: "MachineServer.ResultUnavailable",
    message: "无法确认调用结果。请检查文件或进程状态，不要盲目原样重试。"
  }
};

// 一个实例跨隧道重连共享。落盘只保存防重摘要，不保存原始参数或持久化结果。
export class InvocationRegistry {
  pending = new Map();
  results = new Map();
  bytes = 0;
  ledger;
  constructor(options = {}) {
    const { now = Date.now, resultTtlMs = DEFAULT_TTL_MS, resultMaxBytes = 32 * 1024 * 1024, invocationLedgerFile, onWarn } = options;
    this.outputs = new ToolOutputCache(options);
    this.now = now;
    this.ttl = resultTtlMs;
    this.maxBytes = resultMaxBytes;
    this.ledger = invocationLedgerFile ? new InvocationLedger(invocationLedgerFile, { now, ttlMs: resultTtlMs, onWarn }) : null;
  }
  toolOutput(entry, handler, params, root, { bridged = false } = {}) {
    if (!entry?.scope || entry.outputOwnerKnown === false || !entry.jamId || !entry.key || this.pending.get(entry.key) !== entry)
      return null;
    return this.outputs.handle(this, entry, handler, params, root, bridged);
  }
  prune() {
    this.outputs.prune();
    const cutoff = this.now() - this.ttl;
    for (const [key, item] of this.results) {
      if (item.at > cutoff && this.results.size <= DEFAULT_MAX_RECORDS)
        continue;
      this.bytes -= item.bytes;
      this.results.delete(key);
    }
    if (this.bytes <= this.maxBytes)
      return;
    // 保留调用标识和签名，防止大结果被淘汰后同一 POST 再次触发写操作。
    for (const item of this.results.values()) {
      if (item.bytes === 0)
        continue;
      this.bytes -= item.bytes;
      item.bytes = 0;
      item.envelope = unavailable;
      if (this.bytes <= this.maxBytes)
        break;
    }
  }
  // 只用于解释已拒绝的回填。仅查本实例未过期的结算记录，不读磁盘或恢复调用。
  timedOutWaitMs(jamId, callIds) {
    if (!jamId || !callIds.size) return;
    const cutoff = this.now() - this.ttl;
    for (const item of this.results.values()) {
      if (item.timedOutAfterMs && item.jamId === jamId && item.at > cutoff && callIds.has(item.callId))
        return item.timedOutAfterMs;
    }
  }
  // 续聊必须核实整批。隧道在加入桥队列之前就可能已为同一线程预留了调用。
  hasPendingForJam(jamId) {
    for (const item of this.pending.values()) if (item.jamId === jamId) return true;
    return false;
  }
  // 旧版防重摘要无法按 jam 反查，存在任何未过期的在途记录时都不能据此放行。
  legacyRecoveryReady() {
    const ledger = this.ledger;
    if (this.pending.size || !ledger?.refresh() || ledger.diskUnavailable) return false;
    const cutoff = this.now() - this.ttl;
    for (const row of ledger.records.values()) if (row.state === "pending" && row.at > cutoff) return false;
    return true;
  }
  allTimedOut(jamId, offered) {
    if (!jamId || !offered?.size || this.hasPendingForJam(jamId)) return false;
    const cutoff = this.now() - this.ttl;
    const remaining = new Set(offered);
    for (const item of this.results.values()) {
      if (item.jamId === jamId && item.at > cutoff && item.timedOutAfterMs)
        remaining.delete(item.callId);
    }
    return remaining.size === 0;
  }
  // 与防重结果共用同一代次、TTL 和容量。只投影元数据，不向恢复层暴露信封或签名。
  terminalOf(jamId, callId) {
    if (!jamId || !callId) return;
    const cutoff = this.now() - this.ttl;
    for (const item of this.results.values()) {
      if (item.jamId !== jamId || item.callId !== callId || item.at <= cutoff) continue;
      const { deliveryId, generation, settlementReason, offered, invocationState, clientState, delivered, accepted } = item;
      return { jamId, callId, deliveryId, generation, settlementReason, offered, settledAt: item.at,
        invocationState, clientState, delivered, accepted };
    }
  }
  // 整批核对成功后才允许标记迟到。该标记不延长 TTL，也不改变上游终态或写回状态。
  cancelledBatch(jamId, deliveries, { markLate = false } = {}) {
    if (!jamId || !deliveries?.size || this.hasPendingForJam(jamId)) return false;
    const cutoff = this.now() - this.ttl;
    const matched = new Map();
    for (const item of this.results.values()) {
      if (item.jamId !== jamId || item.at <= cutoff || !deliveries.has(item.callId)) continue;
      const expected = deliveries.get(item.callId);
      if (matched.has(item.callId) || !item.offered || item.settlementReason !== "upstream_cancel"
        || !item.generation || item.generation !== expected.generation || item.deliveryId !== expected.deliveryId) return false;
      matched.set(item.callId, item);
    }
    if (matched.size !== deliveries.size) return false;
    if (markLate) for (const item of matched.values()) item.clientState = "late_returned";
    return true;
  }
  lookup(invocationId, { scope = "", jamId = "" } = {}) {
    this.prune();
    if (!invocationId)
      return {};
    let entry;
    if (jamId) {
      const key = JSON.stringify([scope, jamId, invocationId]);
      entry = this.pending.get(key) ?? this.results.get(key);
    } else {
      // GET 和取消可以省略 jam。本机唯一命中仍可能与另一进程的调用冲突。
      for (const map of [this.pending, this.results]) {
        for (const item of map.values()) {
          if (item.scope !== scope || item.invocationId !== invocationId)
            continue;
          if (entry)
            return { conflict: true };
          entry = item;
        }
      }
    }
    const persisted = jamId
      ? this.ledger?.find(scope, jamId, invocationId)
      : this.ledger?.findUnique(scope, invocationId);
    if (persisted?.conflict || (entry && persisted?.key && entry.ledgerKey?.key !== persisted.key))
      return { conflict: true };
    if (persisted?.blocked)
      return { entry: { settled: true, envelope: unavailable } };
    if (persisted && persisted.nonce !== entry?.ledgerKey?.nonce) {
      // 只读快照不加入本机结果队列。后续查询必须重新核对代次、到期时间和唯一性。
      return { entry: { settled: true, envelope: unavailable, signature: persisted.signature, ledgerKey: persisted } };
    }
    return { entry };
  }
  wait(entry, respond, target) {
    if (target && entry.deliveryId) target.deliveryId = entry.deliveryId;
    if (entry.settled) {
      deliver(respond, entry.envelope, entry);
      return { held: true, cached: true };
    }
    const waiter = (result) => {
      if (target && entry.deliveryId) target.deliveryId = entry.deliveryId;
      return respond ? respond(result) : false;
    };
    entry.waiters.push(waiter);
    return {
      held: true,
      callId: entry.callId,
      detach: () => {
        const index = entry.waiters.indexOf(waiter);
        if (index >= 0)
          entry.waiters.splice(index, 1);
      }
    };
  }
  begin(jamId, { scope = "", invocationId, handler, params, respond }, target) {
    const id = typeof invocationId === "string" && invocationId.trim() ? invocationId : "";
    const entry = { scope, jamId, invocationId: id, respond, waiters: [], settled: false, invocationState: "pending" };
    if (id) {
      entry.key = JSON.stringify([scope, jamId, id]);
      entry.generation = Symbol();
      entry.signature = signature(handler, params);
      const prior = this.lookup(id, { scope, jamId });
      if (prior.conflict || (prior.entry?.signature && prior.entry.signature !== entry.signature)
          || (prior.entry?.jamId && prior.entry.jamId !== jamId)
          || (!jamId && prior.entry?.ledgerKey && prior.entry.ledgerKey.key !== this.ledger.keyOf(scope, jamId, id)))
        return { conflict: true };
      if (prior.entry)
        return this.wait(prior.entry, respond, target);
      const ledgerClaim = this.ledger?.claim(scope, jamId, id, entry.signature);
      if (ledgerClaim?.conflict || (ledgerClaim?.item && ledgerClaim.item.signature !== entry.signature))
        return { conflict: true };
      if (ledgerClaim && !ledgerClaim.created)
        return this.wait({ settled: true, envelope: unavailable }, respond);
      if (ledgerClaim)
        entry.ledgerKey = ledgerClaim.item;
      this.pending.set(entry.key, entry);
    }
    return { entry, detach: () => { entry.respond = undefined; } };
  }
  release(entry) {
    if (!entry.key || this.pending.get(entry.key) !== entry)
      return;
    this.pending.delete(entry.key);
    this.ledger?.release(entry.ledgerKey);
  }
  complete(entry, envelope, { reason = "device_result" } = {}) {
    if (entry.settled || (entry.key && this.pending.get(entry.key) !== entry))
      return false;
    entry.settled = true;
    entry.settlementReason = settlementReason(reason);
    entry.invocationState = reason === "upstream_cancel" ? "cancelled" : reason === "tool_timeout" ? "timed_out" : "completed";
    if (reason === "client_result") entry.clientState = "returned";
    const result = entry.completion = {
      accepted: false, delivered: false, offered: entry.offered === true,
      settlementReason: entry.settlementReason, invocationState: entry.invocationState, clientState: entry.clientState,
    };
    if (entry.key) {
      if (this.pending.get(entry.key) === entry)
        this.pending.delete(entry.key);
      const { scope, jamId, invocationId, signature, key, ledgerKey } = entry;
      const bytes = Buffer.byteLength(JSON.stringify(envelope));
      Object.assign(result, {
        scope, jamId, invocationId, signature, settled: true, at: this.now(), bytes, envelope, ledgerKey,
        deliveryId: entry.deliveryId, callId: entry.callId, generation: entry.generation,
        timedOutAfterMs: entry.timedOutAfterMs,
      });
      this.results.set(key, result);
      this.bytes += bytes;
      const completion = ledgerKey && entry.outputKey ? { ...ledgerKey, outputKey: entry.outputKey } : ledgerKey;
      this.ledger?.complete(completion, () => {
        const cached = this.results.get(key);
        if (cached && cached.ledgerKey === ledgerKey) {
          this.bytes -= cached.bytes;
          this.results.delete(key);
        }
      });
      this.prune();
    }
    // 回调可能同步触发下一次查询，必须先发布终态。
    const respond = entry.respond;
    entry.respond = undefined;
    deliver(respond, envelope, result);
    for (const waiter of entry.waiters.splice(0))
      deliver(waiter, envelope, result);
    return true;
  }
}
