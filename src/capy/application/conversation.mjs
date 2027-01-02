import { isDeepStrictEqual as same } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { planSnapshotEvictions, validSnapshot } from "../adapters/capy/snapshot-reconciler.mjs";
import { advanceHead, matchesHead, ownsBatch, responseRecord, storedHead } from "./response-lineage.mjs";
import { textOfContent } from "../domain/chat.mjs";
import { planReusedPatch } from "../domain/thread-fsm.mjs";
import {
  advanceRewindPoints, ambiguousHistoryChange, clean, digest, findPrefixMismatch, hashDigests,
  hashMessages, isRuntimeMemory, isSystemRole, memoryPrefix, messageDigestsOf, normalizedPoints,
  normalizedSentHistory, normalizedToolRecovery, replyDigest, rewindPointOf, sentHistoryOf,
  shiftedHistoryOffset, validDigest, verifiedPoints,
} from "./history-digest.mjs";
export {
  advanceRewindPoints, ambiguousHistoryChange, findPrefixMismatch, hashDigests,
  hashMessages, isRuntimeMemory, memoryPrefix, messageDigestsOf, replyDigest, rewindPointOf,
  sentHistoryOf, shiftedHistoryOffset,
} from "./history-digest.mjs";

export const DEFAULT_THREAD_TTL_MS = 6 * 60 * 60_000;
export const DEFAULT_THREAD_MAX = 256;
// 先照顾交付后立即退出的宿主，最多再等 2.5 秒。存活超时不能替代退出证据。
const OWNER_EXIT_DELAYS_MS = [25, 50, 100, 200, 375, 500, 500, 750];
// 过期 entry 会被 onEvict 清理掉服务端 jam；6 小时覆盖一整天的工作间隔，
// 只有真正跨天闲置才回收。活跃期间由 STALE_PROBE 确认线程状态。
// 无声明会话头时用首条 user 消息派生会话种子。不能把 system/developer 算进去：
// DSH 等客户端会在会话中途追加或改写 system（如 "The following replaces the earlier instructions…"、
// 记忆快照），system 一变种子就变，线程复用键随之失配，只能整段重建提示词。
export function derivedSeed(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const firstUser = list.find((message) => message.role === "user");
  if (!firstUser)
    return "";
  const text = textOfContent(firstUser.content).trim();
  if (!text)
    return "";
  return digest(text).slice(0, 24);
}

export function hasConversationId(conversation = {}) {
  return Boolean(clean(conversation.sessionId) || clean(conversation.subagentId) || clean(conversation.parentSubagentId) || clean(conversation.conversationId));
}

export function conversationKeyOf({ accountKey, orgId, modelId, targetKey, conversation = {}, messages = [], allowShort = false, clientWorkDir }) {
  const sessionId = clean(conversation.sessionId);
  const subagentId = clean(conversation.subagentId);
  const parentSubagentId = clean(conversation.parentSubagentId);
  const conversationId = clean(conversation.conversationId);
  const clientFingerprint = clean(conversation.clientFingerprint);
  const declared = hasConversationId(conversation) || conversation.declared;
  if (!declared && !allowShort && messages.length < 3)
    return "";
  const parts = [
    String(accountKey ?? ""),
    String(orgId ?? ""),
    String(modelId ?? ""),
    String(targetKey ?? ""),
  ];
  if (clientFingerprint)
    parts.push(`client:${clientFingerprint}`);
  if (sessionId)
    parts.push(`session:${sessionId}`);
  if (subagentId)
    parts.push(`subagent:${subagentId}`);
  if (parentSubagentId)
    parts.push(`parent:${parentSubagentId}`);
  if (conversationId)
    parts.push(`conv:${conversationId}`);
  if (conversation.identityHash) parts.push(`identity:${conversation.identityHash}`);
  if (!sessionId && !subagentId && !parentSubagentId && !conversationId) {
    const seed = derivedSeed(messages);
    if (!seed)
      return "";
    // clientWorkDir 已由入口校验并解析为绝对目录，缺失时使用独立作用域。
    parts.push(`derived:${seed}`, `root:${clean(clientWorkDir)}`);
  }
  return digest(parts.join("\0"));
}

// 首问只用于查找候选。额外的非系统前缀允许中途插入、移除 system，
// 增量切片始终回到原始下标。快照中只保存固定长度摘要和数量。
export function derivedHistory(scope, messages, messageDigests = messageDigestsOf(messages)) {
  const positions = [];
  const digests = [];
  for (const [index, message] of messages.entries()) {
    if (isSystemRole(message.role)) continue;
    positions.push(index);
    digests.push(messageDigests[index]);
  }
  const count = digests.length;
  const hash = hashDigests(digests);
  const prefixes = new Map([[count, hash]]);
  function offset(entry) {
    const prior = entry.derived;
    if (!prior || prior.scope !== scope || prior.count > count) return -1;
    if (!prefixes.has(prior.count))
      prefixes.set(prior.count, hashDigests(digests.slice(0, prior.count)));
    if (prefixes.get(prior.count) !== prior.hash) return -1;
    if (prior.count === count) return messages.length;
    const start = positions[prior.count];
    // held 工具的归属由挂起 call ID 校验，客户端可合法改写工具卡片。
    if (!entry.heldTool && !entry.toolRecovery?.interrupted && (!entry.replyHash || replyDigest(messages[start]) !== entry.replyHash)) return -1;
    return start;
  }
  return { snapshot: { scope, count, hash }, offset };
}


function normalizedDerived(raw) {
  if (validDigest(raw?.scope) && validDigest(raw.hash) && Number.isSafeInteger(raw.count) && raw.count > 0)
    return { scope: raw.scope, count: raw.count, hash: raw.hash };
  return undefined;
}

export function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (message.role !== "user")
      continue;
    const text = textOfContent(message.content).trim();
    if (text)
      return text;
  }
  return "";
}

function processExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid)
    return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

function exitedOwner(entry, registry) {
  return entry.hostClosed === true || Boolean(entry.ownerPid && entry.ownerPid !== registry.pid
    && registry.isOwnerExited(entry.ownerPid) === true);
}

// 其他宿主的活跃父桥只能凭存活的持有进程保守保护。此证据不能用来接管调用。
function foreignHeld(entry, registry) {
  return entry?.heldTool === true && !entry.hostClosed && !entry.recoveryAttempt && !entry.toolRecovery?.timedOut
    && Number.isSafeInteger(entry.ownerPid) && entry.ownerPid > 0 && entry.ownerPid <= 0x7fffffff
    && entry.ownerPid !== registry.pid && !exitedOwner(entry, registry);
}

function normalizeEntry(raw, accountKey, now, ttlMs) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const key = clean(raw.key);
  const jamId = clean(raw.jamId);
  const owner = clean(raw.accountKey) || accountKey;
  const orgId = clean(raw.orgId);
  if (!key || !jamId || !owner || !orgId || owner !== accountKey)
    return null;
  const lastUsed = Number.isFinite(Number(raw.lastUsed)) ? Number(raw.lastUsed) : now;
  if (now - lastUsed > ttlMs)
    return null;
  const sentCount = Number.isInteger(raw.sentCount) && raw.sentCount >= 0 ? raw.sentCount : 0;
  const sentHistory = normalizedSentHistory(raw.sentHistory, sentCount);
  const toolRecovery = normalizedToolRecovery(raw.toolRecovery, sentCount);
  return {
    key,
    jamId,
    accountKey: owner,
    ...storedHead(raw),
    orgId,
    modelId: clean(raw.modelId),
    targetKey: clean(raw.targetKey),
    ...raw.target && typeof raw.target === "object" && !Array.isArray(raw.target) ? { target: raw.target } : {},
    useHeadless: raw.useHeadless === true,
    sentCount,
    prefixHash: clean(raw.prefixHash),
    sentHistory,
    ...raw.filteredToolHistory === true ? { filteredToolHistory: true } : {},
    rewindPoints: normalizedPoints(raw.rewindPoints, sentHistory?.count),
    ...raw.toolRecovery ? { toolRecovery: toolRecovery ?? { invalid: true } } : {},
    ...raw.recoveryAttempt ? { recoveryAttempt: validDigest(raw.recoveryAttempt) ? raw.recoveryAttempt : true } : {},
    ...raw.recoveryRootHash ? { recoveryRootHash: validDigest(raw.recoveryRootHash) ? raw.recoveryRootHash : "invalid" } : {},
    ...validDigest(raw.isolationScope) ? { isolationScope: raw.isolationScope } : {},
    ...validDigest(raw.lastBatchRoot) ? { lastBatchRoot: raw.lastBatchRoot } : {},
    ...validDigest(raw.forkOf) ? { forkOf: raw.forkOf } : {},
    ...validDigest(raw.previousPrefixHash) ? { previousPrefixHash: raw.previousPrefixHash } : {},
    ...validDigest(raw.replyHash) ? { replyHash: raw.replyHash } : {},
    derived: normalizedDerived(raw.derived),
    rotationHistoryComplete: raw.rotationHistoryComplete === true,
    rotationAwaitingLow: raw.rotationAwaitingLow === true,
    toolHash: clean(raw.toolHash),
    needsProbe: raw.needsProbe === true,
    heldTool: raw.heldTool === true,
    ...raw.heldTool === true && Number.isSafeInteger(raw.ownerPid) && raw.ownerPid > 0 && raw.ownerPid <= 0x7fffffff
      ? { ownerPid: raw.ownerPid } : {},
    ...raw.heldTool === true && raw.hostClosed === true ? { hostClosed: true } : {},
    lastUsed,
    ...raw.lastRotationAt != null && Number.isFinite(Number(raw.lastRotationAt)) ? { lastRotationAt: Number(raw.lastRotationAt) } : {},
    busy: false,
    dropped: false,
    generation: Number.isInteger(raw.generation) && raw.generation > 0 ? raw.generation : 0,
  };
}

function storedEntry(entry) {
  return {
    key: entry.key,
    ...storedHead(entry),
    jamId: entry.jamId,
    accountKey: entry.accountKey,
    orgId: entry.orgId,
    modelId: entry.modelId ?? "",
    targetKey: entry.targetKey ?? "",
    ...entry.target ? { target: entry.target } : {},
    useHeadless: entry.useHeadless === true,
    sentCount: entry.sentCount ?? 0,
    prefixHash: entry.prefixHash ?? "",
    ...entry.sentHistory ? { sentHistory: entry.sentHistory } : {},
    ...entry.filteredToolHistory ? { filteredToolHistory: true } : {},
    ...entry.rewindPoints ? { rewindPoints: entry.rewindPoints } : {},
    ...entry.toolRecovery ? { toolRecovery: entry.toolRecovery } : {},
    ...entry.recoveryAttempt ? { recoveryAttempt: entry.recoveryAttempt } : {},
    ...entry.recoveryRootHash ? { recoveryRootHash: entry.recoveryRootHash } : {},
    ...entry.isolationScope ? { isolationScope: entry.isolationScope } : {},
    ...entry.lastBatchRoot ? { lastBatchRoot: entry.lastBatchRoot } : {},
    ...entry.forkOf ? { forkOf: entry.forkOf } : {},
    ...validDigest(entry.previousPrefixHash) ? { previousPrefixHash: entry.previousPrefixHash } : {},
    ...validDigest(entry.replyHash) ? { replyHash: entry.replyHash } : {},
    ...entry.derived ? { derived: entry.derived } : {},
    rotationHistoryComplete: entry.rotationHistoryComplete === true,
    ...entry.rotationAwaitingLow ? { rotationAwaitingLow: true } : {},
    toolHash: entry.toolHash ?? "",
    needsProbe: entry.needsProbe === true,
    heldTool: entry.heldTool === true,
    ...entry.heldTool === true && Number.isSafeInteger(entry.ownerPid) && entry.ownerPid > 0 && entry.ownerPid <= 0x7fffffff
      ? { ownerPid: entry.ownerPid } : {},
    ...entry.heldTool === true && entry.hostClosed === true ? { hostClosed: true } : {},
    lastUsed: entry.lastUsed,
    ...Number.isFinite(entry.lastRotationAt) ? { lastRotationAt: entry.lastRotationAt } : {},
    generation: entry.generation,
  };
}

// 分组只供读取。条目仍是扁平对象，磁盘编解码继续使用独立的版本 1 字段白名单。
const SECTION_FIELDS = {
  identity: ["key", "jamId", "accountKey", "orgId", "modelId", "targetKey", "target", "useHeadless", "isolationScope"],
  history: ["sentCount", "prefixHash", "previousPrefixHash", "replyHash", "msgDigests", "sentHistory", "filteredToolHistory", "rewindPoints", "derived"],
  lineage: ["generation", "revision", "nodeId", "ownerHash", "conversationHash", "forkOf"],
  delivery: ["toolHash", "heldTool", "ownerPid", "hostClosed", "lastBatchRoot"],
  recovery: ["toolRecovery", "recoveryAttempt", "recoveryRootHash"],
  lifecycle: ["lastUsed", "busy", "dropped", "needsProbe", "lastRotationAt", "rotationHistoryComplete", "rotationAwaitingLow"],
};

export function entrySections(entry) {
  const sections = {};
  for (const [name, fields] of Object.entries(SECTION_FIELDS)) {
    sections[name] = Object.fromEntries(fields.filter(key => Object.hasOwn(entry, key)).map(key => [key, entry[key]]));
  }
  function freeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) freeze(child);
    }
    return value;
  }
  return freeze(structuredClone(sections));
}

function deliveryOwner(patch, pid) {
  return { ownerPid: patch?.heldTool === true ? pid : undefined, hostClosed: undefined };
}

export class ConversationRegistry {
  entries = new Map;
  holders = new WeakMap();
  savedAccounts = new Map();
  loadedRows = new WeakMap();
  persistedHeld = new WeakSet();
  offerBridges = new WeakMap();
  isolatedJams = new Map();
  responses = new Map;
  ttlMs;
  max;
  now;
  store;
  onWarn;
  onEvict;
  pid;
  isOwnerExited;
  retiring = false;
  #inflight = 0;
  #beforeDrain = new WeakSet();
  nextGeneration = 1;

  constructor({ ttlMs = DEFAULT_THREAD_TTL_MS, max = DEFAULT_THREAD_MAX, now = () => Date.now(), store, onWarn, onEvict,
    pid = process.pid, isOwnerExited = processExited } = {}) {
    this.ttlMs = Math.max(1_000, Number(ttlMs) || DEFAULT_THREAD_TTL_MS);
    this.max = Math.max(1, Number(max) || DEFAULT_THREAD_MAX);
    this.now = now;
    this.store = store ?? null;
    this.onWarn = onWarn;
    this.onEvict = onEvict;
    this.pid = Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff ? pid : process.pid;
    this.isOwnerExited = typeof isOwnerExited === "function" ? isOwnerExited : processExited;
    this.loadPersisted();
  }

  rememberLoaded(entry, raw) {
    this.entries.set(entry.key, entry);
    if (entry.heldTool && entry.toolRecovery && !entry.toolRecovery.invalid
      && !entry.toolRecovery.timedOut && !entry.toolRecovery.interrupted)
      this.persistedHeld.add(entry);
    if (this.store.commit) this.loadedRows.set(entry, { raw, normalized: JSON.stringify(storedEntry(entry)) });
    if (entry.generation > 0)
      this.nextGeneration = Math.max(this.nextGeneration, entry.generation + 1);
  }

  loadPersisted() {
    if (!this.store?.loadAll)
      return;
    const now = this.now();
    let docs;
    try {
      docs = this.store.loadAll();
    } catch (error) {
      this.onWarn?.(`读取线程复用缓存失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const dirtyAccounts = new Set();
    for (const doc of Array.isArray(docs) ? docs : []) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc))
        continue;
      const accountKey = clean(doc.accountKey);
      if (!accountKey)
        continue;
      const rawEntries = Array.isArray(doc.entries) ? doc.entries : [];
      const rawResponses = Array.isArray(doc.responses) ? doc.responses : [];
      if (this.store.commit)
        this.savedAccounts.set(accountKey, structuredClone({ entries: rawEntries, responses: rawResponses }));
      if (rawEntries.length === 0 && rawResponses.length === 0)
        dirtyAccounts.add(accountKey);
      for (const raw of rawEntries) {
        const entry = normalizeEntry(raw, accountKey, now, foreignHeld(raw, this) ? Infinity : this.ttlMs);
        if (!entry) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        this.rememberLoaded(entry, raw);
      }
      for (const raw of rawResponses) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        const responseId = clean(raw.responseId);
        const entryKey = clean(raw.entryKey);
        if (!responseId || !entryKey) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        const entry = this.entries.get(entryKey);
        if (!entry || entry.dropped || entry.accountKey !== accountKey) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        const lastUsed = Number.isFinite(Number(raw.lastUsed)) ? Number(raw.lastUsed) : entry.lastUsed;
        if (now - lastUsed > this.ttlMs && !this.activeOffer(entry)) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        this.responses.set(responseId, responseRecord(entry, lastUsed, raw.node ?? {}));
      }
    }
    for (const entry of this.entries.values()) {
      if (!entry.generation)
        entry.generation = this.nextGeneration++;
    }
    for (const accountKey of this.trim())
      dirtyAccounts.add(accountKey);
    this.persistAccounts(dirtyAccounts);
  }

  persistAccount(accountKey, guard, view = this) {
    if (!this.store) return true;
    const owner = clean(accountKey);
    if (!owner) return false;
    try {
      const entries = [], responses = [], changed = [];
      for (const entry of view.entries.values()) {
        if (entry.accountKey !== owner || entry.dropped || !entry.jamId) continue;
        const stored = storedEntry(entry);
        const original = this.loadedRows.get(entry);
        // 版本 1 旧记录可能没有可选字段。只读时补出的默认值不属于本实例的改动。
        if (original && original.normalized === JSON.stringify(stored)) entries.push(original.raw);
        else {
          if (original) changed.push(entry);
          entries.push(stored);
        }
      }
      for (const [responseId, record] of view.responses) {
        const entry = record?.entry;
        if (!entry || entry.dropped || entry.accountKey !== owner) continue;
        responses.push({ responseId, entryKey: entry.key, lastUsed: record.lastUsed, ...record.node ? { node: record.node } : {} });
      }
      if (this.store.commit) {
        // 对照基线只表示本进程实际持有的行，不能把别的实例的新行当作本进程下次可删除的行。
        const base = this.savedAccounts.get(owner) ?? { entries: [], responses: [] };
        const next = JSON.parse(JSON.stringify({ entries, responses }));
        const result = this.store.commit(owner, base, next, guard, this.max);
        // 现有后端成功时无返回值。显式拒写与抛异常一样，不能推进基线。
        if (result === false || result?.conflict === true || result?.ok === false) return false;
        if (entries.length) this.savedAccounts.set(owner, next);
        else this.savedAccounts.delete(owner);
      } else if (entries.length === 0 && responses.length === 0) {
        if (this.store.remove?.(owner) === false) return false;
      } else if (this.store.save?.(owner, { entries, responses }) === false) return false;
      for (const entry of changed) this.loadedRows.delete(entry);
      return true;
    } catch (error) {
      this.onWarn?.(`写入线程复用缓存失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  persistAccounts(accountKeys) {
    // 缓存整理允许稍后重存。失败账户仍以最后成功的基线合并下一次保存。
    let saved = true;
    for (const accountKey of accountKeys ?? [])
      if (this.persistAccount(accountKey) === false) saved = false;
    return saved;
  }

  activeOffer(entry, source = entry) {
    if (!entry?.heldTool || entry.dropped) return false;
    const hub = this.offerBridges.get(source);
    if (!hub) return foreignHeld(entry, this);
    return Boolean(hub.hasPending?.(entry.jamId) || hub.invocations?.hasPendingForJam?.(entry.jamId)
      || hub.sessionOf?.(entry.jamId));
  }

  sweep() {
    const now = this.now();
    const affected = new Set();
    for (const [key, entry] of this.entries) {
      if (!entry.busy && now - entry.lastUsed > this.ttlMs && !this.activeOffer(entry)) {
        entry.dropped = true;
        this.entries.delete(key);
        this.notifyEvict(entry);
        if (entry.accountKey)
          affected.add(entry.accountKey);
      }
    }
    for (const [responseId, record] of this.responses) {
      if (record.entry?.dropped || (now - record.lastUsed > this.ttlMs && !this.activeOffer(record.entry))) {
        this.responses.delete(responseId);
        if (record.entry?.accountKey)
          affected.add(record.entry.accountKey);
      }
    }
    for (const accountKey of this.trim())
      affected.add(accountKey);
    this.persistAccounts(affected);
  }

  trim() {
    const { affected, evicted } = this.#trimView(this.entries, this.responses);
    this.#finishEvictions(evicted);
    return affected;
  }

  // 候选映射可在写入前裁剪，真正退役和通知必须等关键提交成功。
  #trimView(entries, responses, updating) {
    const affected = new Set();
    const protectedKeys = new Set();
    if (entries.size > this.max || responses.size > this.max) {
      for (const [key, entry] of entries)
        if (this.activeOffer(entry, updating?.key === key ? updating : entry)) protectedKeys.add(key);
    }
    const { evicted, removed } = planSnapshotEvictions(entries, responses, this.max, protectedKeys);
    for (const entry of evicted) {
      if (entry.accountKey) affected.add(entry.accountKey);
      entries.delete(entry.key);
    }
    for (const id of removed) {
      const owner = responses.get(id).entry.accountKey;
      if (owner) affected.add(owner);
      responses.delete(id);
    }
    return { affected, evicted };
  }

  #finishEvictions(evicted) {
    for (const entry of evicted) {
      entry.dropped = true;
      this.notifyEvict(entry);
    }
  }

  get(key) {
    this.sweep();
    return this.entries.get(key);
  }

  // 侧边窗口可能更换声明。已有同族时限定在本族，新声明只接受全表唯一的交付核对点。
  // 纯读，不取得父租约、不触发淘汰。
  sidechatParent(scope, matches) {
    const family = digest(scope);
    let parent, bound = false;
    for (const entry of this.entries.values()) {
      if (entry.dropped) continue;
      if (entry.key === scope || entry.forkOf === family) bound = true;
      if (!entry.jamId || this.now() - entry.lastUsed > this.ttlMs || !matches(entry)) continue;
      if (parent) return;
      parent = entry;
    }
    if (parent && (!bound || parent.key === scope || parent.forkOf === family)) return parent;
  }

  // 只替换本次持有的空占位。响应引用和新映射同一次提交，冲突时由原有守卫回滚。
  bindSidechat(lease, patch, responseId) {
    if (!lease?.isCurrent() || lease.entry.jamId || this.entries.size > this.max
      || (responseId && (this.responses.has(responseId) || this.responses.size >= this.max))) return;
    const { key } = lease.entry;
    if (this.replaceJamIfCurrent(key, lease.entry, patch.jamId, patch, responseId)) return this.entries.get(key);
  }

  // 同一个显式会话可保留多条独立线程。只按完整的非系统前缀选支，不按最近使用时间猜测。
  keyForDeclared(scope, history, isRestarted) {
    this.sweep();
    const family = digest(scope);
    const candidates = [];
    for (const entry of this.entries.values()) {
      if (entry.forkOf === family && !entry.dropped) candidates.push(entry);
    }
    if (!candidates.length) return { key: scope };
    const root = this.entries.get(scope);
    if (root) candidates.unshift(root);
    return history.select(candidates, isRestarted);
  }

  matchesDisk(owner, key, scope, active = () => false) {
    if (!this.store?.matches) return true;
    const base = this.savedAccounts.get(owner) ?? { entries: [], responses: [] };
    if (this.store.matches(owner, base.entries, key, scope && digest(scope), scope)) return true;
    // 写入守卫和持锁后的检查不接纳新基线。刷新只用于取锁前的只读选支。
    if (!active || !this.store.commit || !this.store.readAccount) return false;
    try {
      return this.refreshColdFamily(owner, key, scope, base, active);
    } catch {
      return false;
    }
  }

  // 交付先落盘再发给客户端。只为完整回声命中的异进程批次等待退出，不轮询缺失的行。
  // 等待时不持锁、不改基线。每次重新读取，原宿主可能只补写了 hostClosed。
  async refreshForReturn(owner, { scope, derived, responseId, batchHash, active, verify, signal }) {
    if (!this.store?.matches || !this.store.commit || !this.store.readAccount) return;
    const family = scope && digest(scope);
    let original;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const disk = this.store.readAccount(owner);
        if (!validSnapshot(disk) || disk.accountKey !== owner) return;
        const ref = responseId && disk.responses.find(r => r.responseId === responseId);
        const rows = disk.entries.filter(row => row.heldTool && row.toolRecovery?.batchHash === batchHash
          && (responseId ? row.key === ref?.entryKey : derived ? row.derived?.scope === scope
            : row.key === scope || row.forkOf === family));
        if (rows.length !== 1) return;
        const raw = rows[0];
        const next = normalizeEntry(raw, owner, this.now(), this.ttlMs);
        const local = this.entries.get(raw.key);
        if (!next || raw.accountKey !== owner || !ownsBatch(next) || next.toolRecovery.state !== "offered" || next.key !== raw.key
          || !Number.isFinite(raw.lastUsed) || !next.ownerPid || active(next)
          || (local && !this.#coldRow(local, active))) return;
        if (original && !same(original, { ...raw, hostClosed: false })) return;
        const exited = exitedOwner(next, this);
        const base = this.savedAccounts.get(owner) ?? { entries: [], responses: [] };
        if (exited && same(base.entries.find(row => row.key === raw.key), raw))
          return original ? "exited" : undefined;
        if ((!original || exited) && !verify(next, ref)) return;
        if (exited) {
          return this.refreshColdFamily(owner, raw.key, scope, base, active, { disk, delivery: raw, derived })
            ? "refreshed" : "conflict";
        }
        if (next.ownerPid === this.pid || attempt >= OWNER_EXIT_DELAYS_MS.length) return "live";
        original ??= { ...raw, hostClosed: false };
      } catch {
        // 读取失败不能发布快照。后续仍由原桥或重载核验按原错误语义拒收。
        return;
      }
      await this.waitForOwner(OWNER_EXIT_DELAYS_MS[attempt], signal);
    }
  }

  waitForOwner(ms, signal) {
    return delay(ms, undefined, { signal });
  }

  #coldRow(entry, active) {
    const loaded = this.loadedRows.get(entry);
    return loaded && !entry.busy && !entry.dropped && !this.holders.has(entry) && !active(entry)
      && loaded.normalized === JSON.stringify(storedEntry(entry));
  }

  refreshColdFamily(owner, key, scope, base, active, { disk = this.store.readAccount(owner), delivery, derived } = {}) {
    const now = this.now();
    const family = scope ? digest(scope) : this.entries.get(key)?.forkOf ?? delivery?.forkOf ?? digest(key);
    const member = row => row.key === key || row.forkOf === family || digest(row.key) === family
      || (derived && row.derived?.scope === scope);
    const before = new Map(base.entries.filter(member).map(row => [row.key, row]));
    const changed = new Map();
    const seen = new Set();
    const added = new Set();
    // 所有同族条目必须仍是启动时读到的原行。占位、正在投递、未落盘修改均不可接管。
    for (const local of this.entries.values()) {
      if (!member(local)) continue;
      if (!this.#coldRow(local, active) || !same(this.loadedRows.get(local).raw, before.get(local.key))) return false;
    }
    for (const raw of disk.entries) {
      if (!raw.key || seen.has(raw.key)) return false;
      seen.add(raw.key);
      const old = before.get(raw.key);
      if (!member(raw)) {
        if (old) return false;
        continue;
      }
      const local = this.entries.get(raw.key);
      if (Boolean(old) !== Boolean(local) || (local && !member(local))) return false;
      if (same(old, raw)) continue;
      if (delivery && raw !== delivery) return false;
      const next = normalizeEntry(raw, owner, now, this.ttlMs);
      if (!next || next.key !== raw.key || !next.heldTool || !next.toolRecovery || next.toolRecovery.invalid
        || next.toolRecovery.timedOut || next.toolRecovery.interrupted || next.recoveryAttempt
        || next.toolRecovery.prefixHash !== next.prefixHash || active(next) || !exitedOwner(next, this))
        return false;
      if (old) {
        if (old.jamId !== next.jamId || old.forkOf !== next.forkOf || next.generation < (old.generation ?? 0)
          || (next.revision ?? 0) < (old.revision ?? 0)
          || old.recoveryAttempt || old.toolRecovery?.interrupted || old.toolRecovery?.timedOut) return false;
      } else {
        if (this.hasJam(next.jamId) || added.has(next.jamId) || base.entries.some(row => row.key === raw.key)) return false;
        added.add(next.jamId);
      }
      changed.set(raw.key, { raw, next });
    }
    if (!changed.size || [...before.keys()].some(id => !seen.has(id))
      || this.entries.size + added.size > this.max) return false;

    // 只接收随该行新增的响应。引用删除、换主或本地有未提交引用时整组拒绝。
    const refs = new Map(base.responses.filter(r => before.has(r.entryKey)).map(r => [r.responseId, r]));
    for (const [id, record] of this.responses) {
      if (!member(record.entry)) continue;
      const ref = refs.get(id);
      if (!ref || ref.entryKey !== record.entry.key || ref.lastUsed !== record.lastUsed || !same(ref.node, record.node)) return false;
    }
    const additions = [];
    const ids = new Set();
    for (const ref of disk.responses) {
      const id = ref.responseId;
      if (!id || ids.has(id)) return false;
      ids.add(id);
      if (refs.has(id)) {
        if (!same(refs.get(id), ref) || this.responses.get(id)?.entry !== this.entries.get(ref.entryKey)) return false;
        refs.delete(id);
      } else if (changed.has(ref.entryKey)) {
        if (clean(id) !== id || this.responses.has(id) || base.responses.some(r => r.responseId === id)
          || !Number.isFinite(ref.lastUsed) || now - ref.lastUsed > this.ttlMs) return false;
        additions.push(ref);
      }
    }
    if (refs.size || this.responses.size + additions.length > this.max) return false;

    const entries = base.entries.map(row => changed.get(row.key)?.raw ?? row);
    for (const [id, { raw }] of changed) if (!before.has(id)) entries.push(raw);
    const saved = structuredClone({ entries, responses: [...base.responses, ...additions] });
    for (const [id, { raw, next }] of changed) {
      const prior = this.entries.get(id);
      if (prior) {
        prior.dropped = true;
        this.persistedHeld.delete(prior);
      }
      if (!next.generation) next.generation = this.nextGeneration++;
      this.rememberLoaded(next, raw);
    }
    for (const record of this.responses.values()) {
      const replacement = changed.get(record.entry.key);
      if (replacement) record.entry = replacement.next;
    }
    for (const ref of additions)
      this.responses.set(ref.responseId, responseRecord(changed.get(ref.entryKey).next, ref.lastUsed, ref.node ?? {}));
    this.savedAccounts.set(owner, saved);
    return true;
  }

  isHostRestartedHeld(entry) {
    if (!entry || !this.persistedHeld.has(entry) || !entry.heldTool || entry.recoveryAttempt)
      return false;
    const point = entry.toolRecovery;
    if (!point || point.invalid || point.timedOut || point.interrupted)
      return false;
    const loaded = this.loadedRows.get(entry);
    if (loaded && loaded.normalized !== JSON.stringify(storedEntry(entry))) return false;
    return exitedOwner(entry, this);
  }

  // fetch 可能尚在读取请求体或目录，SSE 则可能在 fetch 返回后继续运行。
  // 已接收但尚未取锁的回填只能属于 EOF 前的批次。新交付无需等其他长流结束。
  beginRequest() {
    this.#inflight++;
    return () => {
      this.#inflight--;
      if (this.retiring) this.markHeldToolsDisposed(true);
    };
  }

  retireHost() {
    if (!this.retiring && this.#inflight) {
      for (const entry of this.entries.values())
        if (entry.heldTool && entry.toolRecovery) this.#beforeDrain.add(entry.toolRecovery);
    }
    this.retiring = true;
    if (!this.#inflight) this.markHeldToolsDisposed(true);
  }

  markHeldToolsDisposed(draining = false) {
    const affected = new Set();
    for (const entry of this.entries.values()) {
      if (entry.dropped || !entry.heldTool)
        continue;
      const patch = planReusedPatch(entry, { type: "host_closed" });
      if (!patch)
        continue;
      if (this.persistedHeld.has(entry))
        continue;
      const point = entry.toolRecovery;
      const bridge = this.offerBridges.get(entry);
      if (draining && (!bridge?.invocations?.ledger || !point.batchId || point.state !== "offered"
        || entry.ownerPid !== this.pid || entry.busy || (this.#inflight && this.#beforeDrain.has(point)))) continue;
      if (bridge?.invocations?.ledger && point.batchId && point.state === "offered") {
        if (this.holders.has(entry) || !bridge.retireForRestart(entry)) continue;
        this.offerBridges.delete(entry);
      }
      Object.assign(entry, patch);
      if (entry.accountKey)
        affected.add(entry.accountKey);
    }
    this.persistAccounts(affected);
  }

  // 与会话共用锁内比较和原子替换。只改当前批次的标记，不释放持锁者或刷新 TTL。
  markBatchState(entry, point, state) {
    if (this.entries.get(entry.key) !== entry || entry.dropped || !entry.heldTool
      || entry.toolRecovery !== point || !point?.batchId || entry.recoveryAttempt || point.state !== "offered") return false;
    point.state = state;
    if (this.persistAccount(entry.accountKey, entry.key) !== false) return true;
    point.state = "offered";
    return false;
  }

  // 原调用已在账本中一次性封存。只发布本地确认节点，原引用不继承新节点的权限。
  // 下一次真实追问仍需通过整份回填历史、目录、原线程只读探测与中断认领。
  commitRestartReturn(entry, point, settled, notice, responseId) {
    if (!this.holders.has(entry) || !this.isHostRestartedHeld(entry) || entry.toolRecovery !== point
      || point.state !== "offered" || (responseId && this.responses.has(responseId))) return false;
    return this.bindIfCurrent(entry.key, entry, {
      heldTool: false, needsProbe: true, rotationHistoryComplete: false, rewindPoints: undefined,
      replyHash: replyDigest({ role: "assistant", content: notice }),
      toolRecovery: {
        ...point, state: "interrupted", ownerRevision: entry.revision + 1, ownerResponseHash: digest(responseId || ""),
        interrupted: { count: settled.count, hash: settled.hash, attempted: false },
      },
    }, true, true, responseId);
  }

  markToolTimeout(entry, checkpoint) {
    if (this.entries.get(entry.key) !== entry || entry.dropped || !entry.heldTool
      || entry.toolRecovery !== checkpoint || entry.recoveryAttempt
      || (checkpoint?.batchId && checkpoint.state !== "offered")) return;
    entry.toolRecovery = { ...checkpoint, timedOut: true, ...checkpoint.batchId ? { state: "timed_out" } : {} };
    if (this.persistAccount(entry.accountKey, entry.key) === false) entry.toolRecovery = checkpoint;
    else this.persistedHeld.delete(entry);
  }

  // 原线程只接收一次可核对的追问。落盘冲突时不发送，发送结果未知时保留占位。
  claimInterruptedTurn(entry, checkpoint) {
    if (this.entries.get(entry.key) !== entry || entry.dropped || entry.heldTool
      || entry.toolRecovery !== checkpoint || !checkpoint?.interrupted || checkpoint.interrupted.attempted) return false;
    entry.toolRecovery = { ...checkpoint, interrupted: { ...checkpoint.interrupted, attempted: true } };
    if (this.persistAccount(entry.accountKey, entry.key) !== false) return true;
    entry.toolRecovery = checkpoint;
    return false;
  }

  // 保持同一条目和旧响应引用的身份。新前缀与新引用一起提交，失败时仍指向已尝试的记录。
  commitInterruptedTurn(entry, patch, responseId) {
    if (this.entries.get(entry.key) !== entry || entry.dropped || !entry.toolRecovery?.interrupted?.attempted
      || (responseId && (this.responses.has(responseId) || this.responses.size >= this.max))) return false;
    const next = advanceHead({ ...entry, ...patch, key: entry.key, lastUsed: this.now() }, entry.revision);
    return this.#commitBinding(next, { inPlace: true, responseId });
  }

  canRecover(entry, responseId) {
    if (!entry.heldTool || entry.recoveryAttempt || this.entries.size >= this.max
      || (responseId && (this.responses.has(responseId) || this.responses.size >= this.max))) return false;
    const family = entry.forkOf ?? digest(entry.key);
    for (const other of this.entries.values()) {
      if (other === entry || (other.forkOf !== family && digest(other.key) !== family)) continue;
      if (other.busy || (other.heldTool && !other.recoveryAttempt)) return false;
    }
    return true;
  }

  // 从此处起创建结果可能未知。即使未能提交分支，也不再自动为本批次发起第二次创建。
  claimRecovery(entry, responseId, jamId) {
    if (this.entries.get(entry.key) !== entry || entry.dropped || !this.canRecover(entry, responseId)) return false;
    entry.recoveryAttempt = digest(jamId);
    if (this.persistAccount(entry.accountKey, entry.key) !== false) return true;
    delete entry.recoveryAttempt;
    return false;
  }

  // 首轮在提交前即可能注销桥。未能绑定的候选也按本实例的 TTL 和容量保留保护。
  protectIsolatedJam(jamId) {
    this.isolatedJams.set(digest(jamId), this.now());
    while (this.isolatedJams.size > this.max) this.isolatedJams.delete(this.isolatedJams.keys().next().value);
  }

  // 候选创建或收尾结果不明时，迟到的设备调用不能因桥上下文已释放而落到本机执行。
  isRecoveryJam(jamId) {
    if (!jamId) return false;
    const id = digest(jamId);
    if (this.isolatedJams.has(id) && this.now() - this.isolatedJams.get(id) <= this.ttlMs) return true;
    for (const entry of this.entries.values())
      if (entry.recoveryAttempt === id
        || (entry.jamId === jamId && entry.heldTool && (entry.hostClosed || this.persistedHeld.has(entry)))
        || ((entry.recoveryRootHash || entry.toolRecovery?.interrupted) && entry.jamId === jamId)) return true;
    return false;
  }

  canFork(entry, point, question, responseId, available = other => !other.heldTool) {
    if (this.entries.size >= this.max || (responseId && (this.responses.has(responseId) || this.responses.size >= this.max)))
      return false;
    const family = entry.forkOf ?? digest(entry.key);
    for (const other of this.entries.values()) {
      if (other.forkOf !== family && digest(other.key) !== family) continue;
      if ((other !== entry && other.busy) || !available(other)
        || (other.heldTool && !this.isHostRestartedHeld(other))
        || (point && verifiedPoints(other)?.some(p => p.hash === point.hash && p.question === question))) return false;
    }
    return true;
  }

  // 分支沿用最初的锁和响应引用。回退后新建分支时不覆盖旧映射。
  keyForDerived(history, hasPending, resultJam) {
    this.sweep();
    const { scope, hash } = history.snapshot;
    let best;
    let pending = false;
    for (const entry of this.entries.values()) {
      if (entry.dropped || entry.derived?.scope !== scope) continue;
      if (resultJam && entry.jamId !== resultJam) continue;
      if (history.offset(entry) < 0) {
        if (hasPending(entry.jamId)) pending = true;
        continue;
      }
      if (!best || entry.derived.count > best.derived.count) best = entry;
    }
    if (best) return best.key;
    if (pending || resultJam) return "";
    let key = scope;
    // 未绑定的占位条目可能正在创建。仍须等待同一把锁，并在取锁后复核。
    while (this.entries.get(key)?.jamId) key = digest(`${key}\0${hash}`);
    return key;
  }

  async acquire(key, { waitMs = 0 } = {}) {
    this.sweep();
    const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
    for (;;) {
      const entry = this.entries.get(key);
      if (!entry) {
        const created = {
          key,
          jamId: "",
          busy: true,
          dropped: false,
          generation: 0,
          lastUsed: this.now(),
        };
        this.entries.set(key, created);
        return this.claim(key, created);
      }
      if (!entry.busy) {
        entry.busy = true;
        return this.claim(key, entry);
      }
      if (Date.now() >= deadline)
        return { entry, busy: true, release: () => {} };
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  claim(key, entry) {
    // bindIfCurrent 会在调用者收尾之前清除 busy，同一个 entry 可能已被下一轮重新取得。
    const { jamId, generation, revision } = entry;
    const release = () => {
      if (this.holders.get(entry) !== release)
        return;
      this.holders.delete(entry);
      this.release(key, entry);
    };
    this.holders.set(entry, release);
    const isCurrent = () => this.holders.get(entry) === release
      && this.entries.get(key) === entry && entry.busy && !entry.dropped
      && entry.jamId === jamId && entry.generation === generation && entry.revision === revision;
    return { entry, busy: false, isCurrent, release };
  }

  release(key, entry) {
    entry.busy = false;
    // lastUsed 由绑定或结算更新。拒绝、探测失败和投递前取消不能让旧线程跳过下次探测。
    if (!entry.jamId && this.entries.get(key) === entry) {
      entry.dropped = true;
      this.entries.delete(key);
    }
  }

  // 候选条目和响应只对本次保存可见。原地续聊保留条目身份、租约和旧引用的不可变节点。
  #commitBinding(next, { inPlace = false, guard = next.key, responseId, strict = true } = {}) {
    const previous = this.entries.get(next.key);
    const owner = next.accountKey;
    const sourceOwner = this.entries.get(guard)?.accountKey;
    if (this.store && (!owner || clean(owner) !== owner || !next.jamId || (sourceOwner && sourceOwner !== owner))) return false;
    if (responseId && this.responses.has(responseId)) return false;

    const entries = new Map(this.entries);
    const responses = new Map(this.responses);
    entries.set(next.key, next);
    if (previous && (!inPlace || previous.jamId !== next.jamId)) {
      for (const [id, record] of responses)
        if (record.entry === previous) responses.delete(id);
    }
    if (responseId) {
      const ref = responseRecord(next, next === previous ? this.now() : next.lastUsed);
      if (next !== previous && !ref.node) return false;
      responses.set(responseId, ref);
    }
    const { affected, evicted } = this.#trimView(entries, responses, inPlace ? previous : undefined);
    if (evicted.has(next) || (responseId && !responses.has(responseId))) return false;
    if (!this.persistAccount(owner, guard, { entries, responses }) && strict) return false;

    if (next !== previous) {
      if (!inPlace || !previous.generation) this.nextGeneration++;
      if (inPlace) {
        Object.assign(previous, next);
        this.loadedRows.delete(previous);
        this.persistedHeld.delete(previous);
        entries.set(next.key, previous);
        if (responseId) responses.get(responseId).entry = previous;
      } else if (previous) previous.dropped = true;
    }
    this.entries = entries;
    this.responses = responses;
    this.#finishEvictions(evicted);
    // 其他账户只涉及缓存淘汰，不参与本账户的原子提交。
    affected.delete(owner);
    this.persistAccounts(affected);
    return true;
  }

  bind(key, patch, advance = true, responseId) {
    const previous = this.entries.get(key);
    const entry = {
      jamId: "", busy: false, dropped: false, generation: this.nextGeneration, lastUsed: this.now(),
      ...patch, key, ...deliveryOwner(patch, this.pid),
    };
    if (advance) advanceHead(entry, previous?.revision);
    return this.#commitBinding(entry, { responseId }) ? entry : false;
  }

  // 无会话键的首轮只在响应键仍为空时创建映射。已取得租约的回合不能退回到无条件绑定。
  commitTurn({ key, entry, patch = {}, advance = true, responseId, strict = true, create = false }) {
    if (create) {
      if (!key || entry || !patch.jamId || this.entries.has(key)) return false;
      return Boolean(this.bind(key, patch, advance, responseId));
    }
    return this.bindIfCurrent(key, entry, patch, advance, strict, responseId);
  }

  // 旧接口只允许普通进度在保存失败后留在内存中，等待按原基线重存。
  bindIfCurrent(key, entry, patch = {}, advance = true, strict = false, responseId) {
    if (!entry || entry.dropped || this.entries.get(key) !== entry || entry.key !== key) return false;
    const next = {
      ...entry, ...patch, key, busy: false, dropped: false, lastUsed: this.now(),
      ...deliveryOwner(patch, this.pid),
    };
    if (this.store && entry.accountKey && entry.accountKey !== next.accountKey) return false;
    if (!this.matchesDisk(next.accountKey, key, undefined, null)) return false;
    if (!next.generation) next.generation = this.nextGeneration;
    if (advance) advanceHead(next, entry.revision);
    const critical = strict || responseId || !entry.jamId || next.jamId !== entry.jamId
      || next.forkOf !== entry.forkOf || entry.heldTool || next.heldTool || entry.toolRecovery || next.toolRecovery;
    return this.#commitBinding(next, { inPlace: true, responseId, strict: Boolean(critical) });
  }

  replaceJamIfCurrent(key, entry, jamId, patch = {}, responseId = "", fork = false) {
    if (!entry || entry.dropped || this.entries.get(key) !== entry || !jamId || jamId === entry.jamId)
      return false;
    if (this.hasJam(jamId)) return false;
    // 轮换替换旧映射，用户回退则保留两支及各自的引用。两种提交都只写一次快照。
    const nextKey = fork ? digest(`${key}\0fork\0${patch.sentHistory?.hash ?? patch.prefixHash}`) : key;
    if (fork && (this.entries.has(nextKey) || this.entries.size >= this.max
      || (responseId && this.responses.size >= this.max))) return false;
    const current = {
      ...entry, ...patch, key: nextKey, jamId, busy: false, dropped: false, lastUsed: this.now(),
      generation: this.nextGeneration, ...deliveryOwner(patch, this.pid),
      ...fork ? { forkOf: entry.forkOf ?? digest(key) } : {},
    };
    advanceHead(current, entry.revision);
    const saved = this.#commitBinding(current, { guard: key, responseId });
    return saved && fork ? current : saved;
  }

  hasJam(jamId) {
    if (!jamId)
      return false;
    for (const entry of this.entries.values()) {
      if (!entry.dropped && entry.jamId === jamId)
        return true;
    }
    return false;
  }

  notifyEvict(entry) {
    try {
      this.onEvict?.(entry);
    } catch {}
  }

  dropIfCurrent(key, entry) {
    if (!entry || this.entries.get(key) !== entry || !this.matchesDisk(entry.accountKey, key, undefined, null))
      return false;
    entry.dropped = true;
    this.entries.delete(key);
    this.notifyEvict(entry);
    if (entry.accountKey)
      this.persistAccount(entry.accountKey);
    return true;
  }

  drop(key) {
    const entry = this.entries.get(key);
    if (entry) {
      entry.dropped = true;
      this.notifyEvict(entry);
    }
    this.entries.delete(key);
    if (entry?.accountKey)
      this.persistAccount(entry.accountKey);
  }

  bindResponse(responseId, entry) {
    if (!responseId || !entry || entry.dropped || this.entries.get(entry.key) !== entry
      || !this.matchesDisk(entry.accountKey, entry.key, undefined, null)) return false;
    return this.#commitBinding(entry, { inPlace: true, responseId });
  }

  isCurrentResponse(responseId, entry, conversation) {
    return Boolean(entry && this.entries.get(entry.key) === entry) && matchesHead(this.responses.get(responseId), entry, responseId, conversation);
  }

  // 只读查询也用于查看祖先所属线程。续聊和回填必须另外核对不可变节点。
  getResponse(responseId, scope) {
    this.sweep();
    const record = this.responses.get(responseId);
    if (!record)
      return undefined;
    if (record.entry?.dropped) {
      this.responses.delete(responseId);
      if (record.entry?.accountKey)
        this.persistAccount(record.entry.accountKey);
      return undefined;
    }
    if (scope && ((scope.accountKey && record.entry?.accountKey !== scope.accountKey) || (scope.orgId && record.entry?.orgId !== scope.orgId)))
      return undefined;
    return record.entry;
  }
}
