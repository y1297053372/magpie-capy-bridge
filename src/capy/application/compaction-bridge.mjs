import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { StateFileLock } from "../adapters/platform/state-file-lock.mjs";
import { hashDigests, shiftedHistoryOffset } from "./conversation.mjs";
import { hasValidCompactionTail } from "./compaction-detect.mjs";

const SUMMARY_TTL = 60_000;
const COMMIT_TTL = 300_000;
const BODY_LIMIT = 256 * 1024;
const TRIGGERS = new Set(["manual", "pressure", "context-overflow"]);

const identifier = value => typeof value === "string" && value.length > 0 && value.length <= 512
  && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
const digest = value => typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const paired = (messages, digests) => Array.isArray(messages) && Array.isArray(digests) && messages.length === digests.length;

function requireFields(valid) {
  if (!valid) throw new TypeError("invalid_compaction_fields");
}

// 原始下标与非系统前缀各自成对核对，不能混用两种计数和哈希。
function matchesSource(ticket, entry, hasPending, hasReservation) {
  if (!entry?.jamId || entry.dropped || entry.heldTool || entry.toolRecovery || entry.recoveryAttempt
    || (entry.modelId && entry.modelId !== ticket.mainModel) || entry.replyHash !== ticket.originalReplyHash)
    return false;
  const raw = entry.sentCount === ticket.originalCount && entry.prefixHash === ticket.originalPrefixHash;
  const shifted = entry.sentHistory?.count === ticket.originalCount && entry.sentHistory.hash === ticket.originalPrefixHash;
  return (raw || shifted) && !hasPending?.(entry.jamId) && !hasReservation?.(entry.jamId);
}

// 旧票据使用原始下标。DSH 的非系统计数只与非系统哈希成对使用，end 始终是原始下标。
function matchesCheckpoint(ticket, messages, digests) {
  const { checkpointCount: count, checkpointHash: hash } = ticket;
  if (!paired(messages, digests) || digests.length < count) return false;
  const end = hashDigests(digests.slice(0, count)) === hash ? count : shiftedHistoryOffset(digests, { count, hash });
  if (end < 0) return false;
  // 检查点可以包含新问题。若另有追加，问题必须来自追加段，不能把保留的旧问题当作本轮输入。
  return hasValidCompactionTail(messages, end === messages.length ? 0 : end);
}

// 票据只保存关联字段和摘要。定时清理之外，每次读取都以注入时钟复核有效期。
export class CompactionBridge {
  #summaries = new Map();
  #commits = new Map();
  #consumed = new Map();
  #now;
  #timer;

  constructor({ clock = Date, now = () => clock.now() } = {}) {
    this.#now = now;
  }

  #sweep() {
    const now = this.#now();
    for (const table of [this.#summaries, this.#commits, this.#consumed]) {
      for (const [key, row] of table) if (row.expiresAt <= now) table.delete(key);
    }
  }

  #store(table, key, row, ttl, limit) {
    this.#sweep();
    if (!table.has(key) && table.size >= limit) throw new RangeError("compaction_capacity");
    table.set(key, { ...row, expiresAt: this.#now() + ttl });
    this.#schedule();
  }

  #schedule() {
    clearTimeout(this.#timer);
    let next = Infinity;
    for (const table of [this.#summaries, this.#commits, this.#consumed])
      for (const row of table.values()) next = Math.min(next, row.expiresAt);
    if (Number.isFinite(next)) {
      this.#timer = setTimeout(() => {
        this.#sweep();
        this.#schedule();
      }, Math.max(1, next - this.#now()));
      this.#timer.unref?.();
    }
  }

  dispose() {
    clearTimeout(this.#timer);
    this.#summaries.clear();
    this.#commits.clear();
    this.#consumed.clear();
  }

  openSummary({ sessionId, compactionId, summaryModel, mainModel, messageCount, messagesHash }) {
    const model = summaryModel || mainModel;
    requireFields(identifier(sessionId) && identifier(compactionId) && identifier(model)
      && (summaryModel == null || summaryModel === "" || identifier(summaryModel))
      && count(messageCount) && messageCount > 0 && digest(messagesHash));
    const ticketId = randomUUID();
    this.#store(this.#summaries, sessionId, { ticketId, compactionId, model, messageCount, messagesHash }, SUMMARY_TTL, 16);
    return ticketId;
  }

  closeSummary(ticketId) {
    requireFields(identifier(ticketId));
    this.#sweep();
    for (const [key, row] of this.#summaries)
      if (row.ticketId === ticketId) return this.#summaries.delete(key);
    return false;
  }

  matchSummary({ sessionId, modelId, messages, digests }) {
    this.#sweep();
    const row = this.#summaries.get(sessionId);
    if (!row || row.model !== modelId || !paired(messages, digests)) return null;
    // 摘要请求必须整段命中，不能把包含同一前缀的普通追问当成摘要。
    const { messageCount: count, messagesHash: hash } = row;
    if (digests.length === count ? hashDigests(digests) !== hash
      : shiftedHistoryOffset(digests, { count, hash }) !== digests.length) return null;
    this.#summaries.delete(sessionId);
    return { ticketId: row.ticketId, compactionId: row.compactionId };
  }

  commitCompaction({ sessionId, compactionId, trigger, mainModel, originalCount, originalPrefixHash,
    originalReplyHash, checkpointCount, checkpointHash, shadowedCount, retainedCount }) {
    requireFields(identifier(sessionId) && identifier(compactionId) && TRIGGERS.has(trigger) && identifier(mainModel)
      && count(originalCount) && originalCount > 0 && digest(originalPrefixHash) && digest(originalReplyHash)
      && count(checkpointCount) && checkpointCount > 0 && digest(checkpointHash)
      && count(shadowedCount) && count(retainedCount));
    this.#sweep();
    const id = hashDigests([sessionId, compactionId]);
    if (this.#consumed.has(id)) return false;
    const prior = this.#commits.get(sessionId);
    if (prior?.inFlight && prior.id === id) return false;
    const ticket = Object.freeze({ sessionId, compactionId, trigger, mainModel, originalCount, originalPrefixHash,
      originalReplyHash, checkpointCount, checkpointHash, shadowedCount, retainedCount });
    this.#store(this.#commits, sessionId, { ticket, id, inFlight: false }, COMMIT_TTL, 32);
    return true;
  }

  abortCompaction({ sessionId, compactionId }) {
    requireFields(identifier(sessionId) && identifier(compactionId));
    this.#sweep();
    return this.#commits.get(sessionId)?.ticket.compactionId === compactionId && this.#commits.delete(sessionId);
  }

  // 已确认的请求不能在重试时绕过票据，落到普通对账或整段重建。原键替换后仍属同一作用域。
  wasAttempted({ sessionId, entry, modelId, digests }) {
    this.#sweep();
    if (!this.#consumed.size || !entry?.key) return false;
    const scope = hashDigests([sessionId, modelId, entry.key]);
    let inputHash;
    for (const row of this.#consumed.values()) {
      if (row.scope === scope && row.inputHash === (inputHash ??= hashDigests(digests))) return true;
    }
    return false;
  }

  claimSwitch({ sessionId, entry, modelId, messages, digests, hasPending, hasReservation }) {
    this.#sweep();
    const row = this.#commits.get(sessionId);
    if (!row || row.inFlight || row.ticket.mainModel !== modelId) return null;
    const { ticket } = row;
    const sourceMatches = () => matchesSource(ticket, entry, hasPending, hasReservation);
    if (!sourceMatches() || !matchesCheckpoint(ticket, messages, digests)) return null;

    // 每次认领都有独立身份。旧的 release/confirm 不能解开后来的认领，等待中也可能撤销或换票。
    const claim = Symbol();
    row.inFlight = claim;
    return {
      ticket,
      release: () => {
        if (row.inFlight === claim) row.inFlight = false;
      },
      confirm: () => {
        this.#sweep();
        if (row.inFlight !== claim || this.#commits.get(sessionId) !== row || !sourceMatches()) return false;
        // 保留有界的已消费编号，防止 HTTP 提交重送让同一事务重新生效。
        this.#store(this.#consumed, row.id, {
          scope: hashDigests([sessionId, modelId, entry.key]), inputHash: hashDigests(digests),
        }, COMMIT_TTL, 256);
        this.#commits.delete(sessionId);
        return true;
      },
    };
  }
}

function authorized(header, token) {
  const match = /^Bearer ([a-f0-9]{64})$/iu.exec(header ?? "");
  return Boolean(match && timingSafeEqual(Buffer.from(match[1]), Buffer.from(token)));
}

function serve(bridge, token) {
  const routes = new Map([
    ["/v1/compaction/summary/open", body => ({ ticketId: bridge.openSummary(body) })],
    ["/v1/compaction/summary/close", body => ({ closed: bridge.closeSummary(body.ticketId) })],
    ["/v1/compaction/commit", body => ({ committed: bridge.commitCompaction(body) })],
    ["/v1/compaction/abort", body => ({ aborted: bridge.abortCompaction(body) })],
  ]);
  return (req, res) => {
    const send = (status, fields) => {
      res.writeHead(status, {
        "Content-Type": "application/json", "Cache-Control": "no-store",
        ...status === 405 ? { Allow: "POST" } : {},
      });
      res.end(JSON.stringify({ ok: status === 200, ...fields }));
    };
    req.on("error", () => res.destroy());
    if (req.method !== "POST") return send(405);
    if (!authorized(req.headers.authorization, token)) return send(401);
    const handler = routes.get(req.url);
    if (!handler) return send(404);
    if (Number(req.headers["content-length"]) > BODY_LIMIT) {
      // 不缓存超限正文。排空在途数据，避免提前关连接使客户端只收到连接重置。
      req.resume();
      return send(413);
    }
    const chunks = [];
    let bytes = 0;
    req.on("data", chunk => {
      if (bytes > BODY_LIMIT) return;
      bytes += chunk.length;
      if (bytes > BODY_LIMIT) return send(413);
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (bytes > BODY_LIMIT) return;
      try {
        const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        requireFields(body && typeof body === "object" && !Array.isArray(body));
        send(200, handler(body));
      } catch (error) {
        send(error instanceof RangeError ? 429 : 400);
      }
    });
  };
}

// 发布和按归属删除共用一把短文件锁。锁内只有同步文件操作，不等待监听或网络请求。
function withDiscoveryLock(file, action) {
  const lock = new StateFileLock(file);
  const owner = lock.acquireLock();
  if (!owner) throw new Error("compaction_discovery_busy");
  try {
    action();
  } finally {
    lock.releaseLock(owner);
  }
}

function publish(file, record) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("compaction_directory_invalid");
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  withDiscoveryLock(file, () => {
    const temp = file + "." + randomUUID() + ".tmp";
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(record));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  });
}

export async function startCompactionBridgeServer({ bridge, stateDir, logger, clock = Date, onWarn }) {
  const file = path.join(stateDir, "compaction-bridge.json");
  const token = randomBytes(32).toString("hex");
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, serve(bridge, token));
  const warn = () => {
    if (onWarn) onWarn("compaction_bridge_unavailable");
    else logger?.warn?.("compaction_bridge_unavailable");
  };
  let closing;
  function close() {
    if (closing) return closing;
    closing = new Promise(resolve => server.close(() => resolve()));
    server.closeAllConnections?.();
    try {
      withDiscoveryLock(file, () => {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 1024) return;
        const record = JSON.parse(fs.readFileSync(file, "utf8"));
        if (record.pid === process.pid && record.token === token) fs.unlinkSync(file);
      });
    } catch (error) {
      if (error.code !== "ENOENT") warn();
    }
    return closing;
  }

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", warn);
    server.unref?.();
    const { port } = server.address();
    publish(file, { version: 1, pid: process.pid, port, token, startedAt: clock.now() });
    return { port, token, file, close };
  } catch {
    server.close();
    server.closeAllConnections?.();
    warn();
    throw new Error("compaction_bridge_unavailable");
  }
}
