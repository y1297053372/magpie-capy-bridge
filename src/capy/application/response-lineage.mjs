import { randomUUID } from "node:crypto";
import { clean, digest, validDigest } from "./history-digest.mjs";

// conversation 可以在 previous_response_id 续轮省略，执行者声明则必须一致。
export function executorHash(conversation = {}) {
  return digest(JSON.stringify(["clientFingerprint", "sessionId", "subagentId", "parentSubagentId", "identityHash"]
    .map(field => clean(conversation[field]))));
}

export function sameExecutor(entry, conversation) {
  const id = clean(conversation?.conversationId);
  return entry.ownerHash === executorHash(conversation) && (!id || entry.conversationHash === digest(id));
}

export function storedHead(entry) {
  if (!Number.isSafeInteger(entry.revision) || entry.revision <= 0) return {};
  return {
    revision: entry.revision,
    ...validDigest(entry.nodeId) ? { nodeId: entry.nodeId } : {},
    ...validDigest(entry.ownerHash) ? { ownerHash: entry.ownerHash } : {},
    ...validDigest(entry.conversationHash) ? { conversationHash: entry.conversationHash } : {},
  };
}

// generation 标识映射的寿命。普通原地续聊也需要新节点，独立随机编号区分并发实例的同号版本。
export function advanceHead(entry, priorRevision = 0) {
  if (priorRevision >= Number.MAX_SAFE_INTEGER) throw new RangeError("会话版本已超出安全范围");
  entry.revision = priorRevision + 1;
  entry.nodeId = digest(randomUUID());
  entry.ownerHash ??= executorHash();
  const point = entry.toolRecovery;
  if (entry.heldTool && point?.batchId)
    entry.toolRecovery = { ...point, ownerRevision: entry.revision, generation: entry.generation, ownerHash: entry.ownerHash };
  return entry;
}

// 仅创建新引用时从当前头采证。加载旧快照时绝不从可变条目补证。
export function responseRecord(entry, lastUsed, head = entry) {
  const { revision, nodeId, ownerHash } = storedHead(head);
  const batchId = head.toolRecovery?.batchId ?? head.batchId;
  const node = revision && nodeId && ownerHash && (batchId === undefined || validDigest(batchId))
    ? Object.freeze({ revision, nodeId, ownerHash, ...batchId ? { batchId } : {} }) : undefined;
  return { entry, lastUsed, node };
}

export function matchesHead(record, entry, responseId, conversation) {
  const node = record?.node;
  const point = entry?.toolRecovery;
  return Boolean(node && entry && !entry.dropped && record.entry === entry
    && node.nodeId === entry.nodeId && node.revision === entry.revision && node.ownerHash === entry.ownerHash
    && sameExecutor(entry, conversation) && node.batchId === point?.batchId
    && (!entry.heldTool || point?.batchId)
    && (!point?.batchId || (point.ownerResponseHash === digest(responseId) && ownsBatch(entry))));
}

export function ownsBatch(entry, point = entry.toolRecovery) {
  return Boolean(point?.batchId && point.ownerRevision === entry.revision && point.generation === entry.generation
    && point.ownerHash === entry.ownerHash && point.sentCount === entry.sentCount && point.prefixHash === entry.prefixHash);
}
