import { digest, historyProjectionOf, validDigest } from "./history-digest.mjs";
import { ownsBatch } from "./response-lineage.mjs";
import { textOfContent } from "../domain/chat.mjs";
import { isToolImageEchoText } from "../adapters/compat/client-messages.mjs";
import { CapyError, unconfirmedToolResult } from "../domain/errors.mjs";
import { hashDigests, memoryPrefix, replyDigest, shiftedHistoryOffset } from "./conversation.mjs";
import {
  hasSyntheticToolResultInFacts, isSyntheticToolResult, isSystemRole, messageFactOf, standaloneClock, turnFactsOf,
} from "./turn-projection.mjs";
export { standaloneClock } from "./turn-projection.mjs";

// 工具批次内仅可跨过系统项和原先允许的上下文。模型切换仍属核心，不能拼接两段调用。
function toolContext({ kind, snapshotOnly }) {
  return kind === "system" || kind === "snapshot" || (kind !== "core" && snapshotOnly);
}

// 只取末批连续的工具结果。Responses 的并行 function_call 各占一条 assistant，
// DSH 的工具图片和上下文提示可能夹在结果之间。额外用户消息允许随本轮回填一起送达。
export function latestToolReturn(messages, entry, facts) {
  if (Array.isArray(entry)) {
    facts = entry;
    entry = undefined;
  }
  facts = turnFactsOf(messages, facts);
  let i = messages.length - 1;
  let userTail = false;
  let historyOnly = false;
  while (i >= 0) {
    const message = messages[i];
    if (!toolContext(facts[i])) {
      // 结果后已有答复但缺新问题，只能拒绝历史重放。答复后又有新问题则走普通续聊。
      if (message.role === "assistant" && !userTail) historyOnly = true;
      else if (message.role === "user" && !historyOnly) userTail = true;
      else break;
    }
    i--;
  }
  if (messages[i]?.role !== "tool") return null;
  const results = [];
  for (; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "tool") {
      if (facts[i].toolRelation?.synthetic !== "none") return null;
      results.push(message);
    } else if (!toolContext(facts[i])) break;
  }
  const calls = [];
  const end = i + 1;
  for (; i >= 0; i--) {
    const message = messages[i];
    if (toolContext(facts[i])) continue;
    if (message.role !== "assistant" || !message.toolCalls?.length) break;
    for (const call of message.toolCalls) calls.push(call.id);
  }
  let start = i + 1;
  let echoStart;
  // 只合并紧邻调用的一个正文项。用交付时的整条答复核对，绝不删除原消息或移动附件下标。
  const body = messages[i];
  if (calls.length && entry?.replyHash && body?.role === "assistant" && !body.name && !body.toolCallId
    && !body.toolCalls?.length && (!Array.isArray(body.content) || body.content.every(p => p.type === "text"))) {
    const groups = messages.slice(start, end).filter(m => m.toolCalls?.length);
    const echo = { role: "assistant", content: body.content, toolCalls: groups.flatMap(m => m.toolCalls) };
    if (groups.every(m => !textOfContent(m.content ?? "") && !m.toolCallId) && replyDigest(echo) === entry.replyHash) {
      echoStart = start = i;
      while (start && toolContext(facts[start - 1])) start--;
    }
  }
  return { results: results.reverse(), calls, userTail, historyOnly, start, ...echoStart !== undefined ? { echoStart } : {} };
}

// 分支只读已完成的工具轮次。先按顺序核对整份历史，再判定旧批次，不能把畸形批次当成已撤回。
function inspectToolHistory(messages, facts) {
  if (!Array.isArray(messages)) return;
  const seen = new Set(), pending = new Set(), groups = [];
  let group;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || (m.toolCalls != null && !Array.isArray(m.toolCalls))
      || (m.toolCalls?.length && m.role !== "assistant") || (m.toolCallId != null && m.role !== "tool")) return;
    if (m.role === "tool") {
      if (m.content == null || facts[i].toolRelation?.synthetic !== "none" || !pending.delete(m.toolCallId)) return;
      group = undefined;
    } else if (m.role === "assistant" && m.toolCalls?.length) {
      if (!group) {
        if (pending.size) return;
        groups.push(group = []);
      }
      for (const call of m.toolCalls) {
        const id = call?.id;
        if (typeof id !== "string" || !id || /\s/u.test(id) || seen.has(id)
          || typeof call.name !== "string" || !call.name.trim() || typeof call.arguments !== "string") return;
        seen.add(id);
        pending.add(id);
        group.push(id);
      }
    } else if (!toolContext(facts[i])) {
      if (pending.size || (m.role !== "assistant" && m.role !== "user")) return;
    }
  }
  if (!pending.size) return { seen, groups };
}

export function hasCompleteToolHistory(messages, facts) {
  return Boolean(inspectToolHistory(messages, turnFactsOf(messages, facts)));
}

// 整批摘要只证明整组相等。单项可以逐个排除，并行批次缺组时无法排除残留的某一对。
export function stripHeldToolBatch(messages, point, options = {}, facts) {
  const { batchHash, count } = point ?? {};
  if (!validDigest(batchHash) || !Number.isSafeInteger(count) || count < 1 || (count > 128 && !point.batchId))
    return null;
  const { allowAbsent = false } = options;
  facts = turnFactsOf(messages, Array.isArray(options) ? options : facts);
  const history = inspectToolHistory(messages, facts);
  if (!history) return null;
  const matches = history.groups.filter(ids => ids.length === count && hashDigests([...ids].sort()) === batchHash);
  if (matches.length > 1) return null;
  if (!matches.length) {
    if (!allowAbsent || (count > 1 && history.seen.size)) return null;
    // 同一编号被合进更大的 assistant 调用组，不能按整组未命中推断它消失了。
    for (const id of history.seen) if (hashDigests([id]) === batchHash) return null;
  }
  const remove = new Set(matches[0]);
  const stripped = messages.filter((m, i) => {
    if (m.role === "tool") return !remove.has(m.toolCallId);
    if (m.toolCalls?.length) return !remove.has(m.toolCalls[0].id);
    return !isHistoryImageEcho(m, messages[i - 1], facts[i]);
  });
  return { messages: stripped, count: remove.size };
}

export function isHistoryImageEcho(message, previous, fact) {
  if (message.role !== "user") return false;
  fact ??= messageFactOf(message, 1, [previous, message]);
  if (fact.kind === "tool_image_echo") return true;
  if (fact.active) return false;
  const marker = Array.isArray(message.content) ? message.content[0]?.text : message.content;
  return isToolImageEchoText(marker);
}

// 已发前缀完全相同的回填只作诊断。不能凭排队中的调用推断客户端已收到下一批。
export function repeatedToolReturn(hub, entry, batch) {
  const context = entry.heldTool && hub.contextOf?.(entry.jamId);
  const offered = context?.offeredCallIds;
  if (!batch.userTail && !batch.historyOnly && offered?.size
      && batch.results.every(result => !offered.has(result.toolCallId))
      && [...offered].some(id => context.pending.has(id)))
    return unconfirmedToolResult("已重复提交上一批工具结果，原工具桥仍在等待下一批工具结果。请先检查上一条回复是否中断。");
  return unconfirmedToolResult();
}

// 本地交付尝试只在原桥的上下文中有效。快照、同名工具和排队中的调用都不能替代它。
export function verifyToolReturn(hub, entry, batch, incremental, delivery) {
  const context = hub.contextOf?.(entry.jamId);
  const offered = context?.offeredCallIds;
  const echoed = new Set(batch.calls);
  if (batch.historyOnly || batch.start !== 0 || batch.results.some(isSyntheticToolResult))
    throw unconfirmedToolResult("返回的工具结果与其他轮次的消息混在一起，无法确定所属轮次。");
  if (!incremental && !echoed.size)
    throw unconfirmedToolResult("对话历史中缺少与结果对应的助手工具调用。");
  if (echoed.size !== batch.calls.length)
    throw unconfirmedToolResult("同一批助手消息中的工具调用编号重复。");
  // 只在归属校验失败后查原桥结算记录，不能用它匹配或重新结算调用。
  const rejection = (reason) => {
    const ids = new Set(batch.results.map(result => result.toolCallId));
    const waitMs = hub.invocations?.timedOutWaitMs?.(entry.jamId, ids);
    return unconfirmedToolResult(reason, waitMs);
  };
  if (!entry.heldTool || !offered) throw rejection();
  if (entry.toolRecovery?.batchId || context.delivery) {
    const point = entry.toolRecovery ?? delivery?.offer?.proof?.checkpoint;
    if (point?.state !== "offered" || !deliveryMatches(entry, context, delivery)) throw rejection();
  }
  if (batch.calls.some(id => !offered.has(id)))
    throw rejection("助手消息中的调用编号与本轮交付的工具不匹配。");
  const seen = new Set();
  for (const { toolCallId: id } of batch.results) {
    if (!id) throw unconfirmedToolResult("工具结果缺少对应的调用编号。");
    if (seen.has(id)) throw unconfirmedToolResult("同一批工具结果中的调用编号重复。");
    if (!offered.has(id) || (echoed.size && !echoed.has(id)))
      throw rejection("返回结果的调用编号与本轮工具调用不匹配。");
    if (!context.pending.has(id) || context.pending.get(id)?.settled || hub.findByCallId(id) !== context.pending.get(id))
      throw rejection("当前工具桥已找不到对应的待处理调用，可能已结算或已取消。");
    if (!pendingBelongsTo(context.pending.get(id), context, delivery)) throw rejection();
    seen.add(id);
  }
  return echoed;
}

function matchesProof(entry, proof, point) {
  return Boolean(proof && ownsBatch(entry, point)
    && proof.ownerHash === entry.ownerHash && proof.ownerRevision === entry.revision && proof.nodeId === entry.nodeId
    && proof.batchId === point.batchId && proof.bridgeEpoch === point.bridgeEpoch
    && point.rootHash === hashDigests([proof.clientRoot]) && digest(proof.ownerResponseId) === point.ownerResponseHash);
}

export function deliveryMatches(entry, context, delivery) {
  const proof = delivery?.offer?.proof;
  const point = entry.toolRecovery ?? proof?.checkpoint;
  return Boolean(matchesProof(entry, proof, point) && context.delivery === proof && !context.closed
    && context.ownerHash === delivery.ownerHash && proof.ownerHash === delivery.ownerHash
    && proof.bridgeEpoch === context.bridgeEpoch
    && (proof.clientRoot === context.clientRoot || delivery.nextRoot === context.clientRoot)
    && (!delivery.clientRoot || delivery.clientRoot === proof.clientRoot || delivery.nextRoot === delivery.clientRoot)
    && (!delivery.previousResponseId || proof.ownerResponseId === delivery.previousResponseId)
    && context.offeredCallIds?.size === point.count && hashDigests([...context.offeredCallIds].sort()) === point.batchHash);
}

// 订阅确认后的同步回调也可能取消或更换同号待办，逐项重查交付对象和桥代次。
export function pendingBelongsTo(pending, context, delivery) {
  if (!context?.delivery && !delivery?.offer?.proof) return true;
  const proof = delivery?.offer?.proof;
  const offered = delivery?.offer?.deliveries.get(pending?.callId);
  const entry = context?.recoveryOffer?.entry;
  return Boolean(proof && pending && offered && proof.members.has(pending)
    && entry && !entry.dropped && entry.heldTool && matchesProof(entry, proof, proof.checkpoint)
    && context.ownerHash === proof.ownerHash && !context.closed
    && (entry.toolRecovery ?? proof.checkpoint) === proof.checkpoint
    && context.delivery === proof && pending.delivery === proof
    && pending.bridgeEpoch === proof.bridgeEpoch && context.bridgeEpoch === proof.bridgeEpoch
    && (context.clientRoot === proof.clientRoot || context.clientRoot === delivery.nextRoot) && pending.clientRoot === proof.clientRoot
    && offered.generation === pending.generation && offered.deliveryId === pending.deliveryId);
}

export function matchesHeldCheckpoint(entry, rootHash) {
  const point = entry.toolRecovery;
  return Boolean(entry.heldTool && !entry.recoveryAttempt && point && !point.invalid && !point.interrupted
    && !point.timedOut && point.rootHash === rootHash && point.sentCount === entry.sentCount
    && point.prefixHash === entry.prefixHash);
}

// 只读核对父桥。仅旧侧聊快照允许用已核实的整批调用编号代替不存在的 batchId。
export function verifiedOffer(ctx, entry, fork) {
  const { toolBridgeHub: hub, offersByEntry, bridgeClientRoot, reuse } = ctx;
  const { jamId, toolRecovery: point } = entry;
  if (!matchesHeldCheckpoint(entry, hashDigests([bridgeClientRoot])) || !validDigest(entry.replyHash)) return false;
  const legacy = !point.batchId;
  if (legacy) {
    if (!fork || fork !== reuse.sidechat || point.count !== fork.ids.size || point.batchHash !== fork.batchHash) return false;
  } else if (!ownsBatch(entry) || !["offered", "settling"].includes(point.state)) return false;
  const context = hub.contextOf?.(jamId);
  const offer = offersByEntry?.get(entry);
  if (!context) {
    if (reuse.hasPending(jamId) || reuse.hasReservation(jamId)) return false;
    return legacy ? ![...fork.ids].some(id => hub.findByCallId?.(id)) : !offer;
  }
  if (context.closed || context.offeredCallIds?.size !== point.count || (context.clientRoot ?? "") !== bridgeClientRoot)
    return false;
  if (!legacy && (!offer?.proof || offer.hub !== hub || offer.jamId !== jamId || offer.proof.checkpoint !== point
    || context.recoveryOffer?.cancelled || context.recoveryOffer?.entry !== entry
    || !deliveryMatches(entry, context, { offer, ownerHash: entry.ownerHash, clientRoot: bridgeClientRoot }))) return false;
  for (const id of fork?.ids ?? context.offeredCallIds) {
    if (!context.offeredCallIds.has(id)) return false;
    const pending = hub.findByCallId?.(id);
    // 整批结算到答复之间，只有具备不可变交付证明的批次可缺少已结算的待办。
    if (!legacy && point.state === "settling" && !pending && !context.pending.has(id)) continue;
    if (!pending || pending.settled || pending.jamId !== jamId || pending !== context.pending.get(id)
      || (!legacy && !pendingBelongsTo(pending, context, { offer }))) return false;
  }
  return true;
}

// 交付证据只属于当前实例。持久化核对点供独立恢复使用，不能用于接管原桥。
export function rememberOffer(offersByEntry, hub, entry, calls, responseId, conversations) {
  conversations?.offerBridges?.set(entry, hub);
  const ids = new Set(calls.map(call => call.id));
  const context = hub.contextOf(entry.jamId);
  const deliveries = new Map();
  const point = entry.toolRecovery;
  const proof = point?.batchId && Object.freeze({
    members: new WeakSet(), checkpoint: point, batchId: point.batchId, ownerResponseId: responseId || "", ownerRevision: entry.revision,
    nodeId: entry.nodeId, ownerHash: entry.ownerHash, clientRoot: context?.clientRoot, bridgeEpoch: point.bridgeEpoch,
  });
  if (context && proof) context.delivery = proof;
  for (const id of ids) {
    const pending = context?.pending?.get(id);
    if (pending && proof) {
      pending.delivery = proof;
      proof.members.add(pending);
    }
    if (pending?.generation && pending.deliveryId)
      deliveries.set(id, { generation: pending.generation, deliveryId: pending.deliveryId });
  }
  if (context && entry.toolRecovery)
    context.recoveryOffer = { entry, checkpoint: point, ids,
      ...proof ? { markCancelled: () => conversations.markBatchState(entry, point, "cancelled") } : {},
    };
  offersByEntry.set(entry, {
    hub, ids, deliveries, clientRoot: context?.clientRoot,
    ...proof ? { proof, beginSettlement: count => !entry.toolRecovery || conversations.markBatchState(entry, point,
      count === point.count ? "settling" : "partial") } : {},
    jamId: entry.jamId, generation: entry.generation, prefixHash: entry.prefixHash,
    sentCount: entry.sentCount, responseId,
  });
}

export const LATE_RETURN_NOTICE = "上游已取消这批工具请求。已核对迟到回填，未重新执行或转发结果。请核实实际执行状态，如需继续请提出新问题。";
export const RESTART_RETURN_NOTICE = "宿主已重载，已在本地核对这批工具回填。结果未转发，工具未重新执行。请先核实实际状态，再用新问题继续。";

// 只用于拦截，不能授权恢复。即使终态到期，也不能把旧回填和本地确认回声当普通追问发送。
export function hasCancelledOffer(hub, entry) {
  return entry.heldTool && hub?.contextOf?.(entry.jamId)?.recoveryOffer?.cancelled === true;
}

export function canResumeCancelledOffer(entry, offer, { hub, offersByEntry, clientRoot, claim, markLate = false }) {
  const context = hub?.contextOf?.(entry.jamId);
  const point = entry.toolRecovery;
  const proof = context?.recoveryOffer;
  if (!entry.heldTool || entry.dropped || entry.recoveryAttempt !== claim || !offer || offer.hub !== hub
    || offer !== offersByEntry.get(entry) || offer.jamId !== entry.jamId || offer.generation !== entry.generation
    || offer.sentCount !== entry.sentCount || offer.prefixHash !== entry.prefixHash || !entry.sentHistory
    || !context || context.closed || context.clientRoot !== clientRoot || offer.clientRoot !== clientRoot
    || (point?.batchId && (point.state !== "cancelled"
      || !deliveryMatches(entry, context, { offer, ownerHash: entry.ownerHash, clientRoot })))
    || !proof?.cancelled || proof.entry !== entry || proof.ids !== offer.ids || proof.checkpoint !== point
    || !point || point.invalid || point.timedOut || point.interrupted
    || !matchesSettledBatch(entry, offer.ids, context.offeredCallIds ?? new Set(), () => clientRoot)
    || offer.deliveries.size !== offer.ids.size || context.pending.size || hub.sessionOf(entry.jamId)) return false;
  for (const id of offer.ids) {
    if (!context.offeredCallIds.has(id) || !offer.deliveries.has(id) || hub.findByCallId(id)) return false;
  }
  return hub.invocations.cancelledBatch(entry.jamId, offer.deliveries, { markLate });
}

// 从已核对的非系统前缀向后读，兼容 Responses 分开的 assistant 文本与并行调用。
// 本地确认可以随下一次通知一起出现。除此之外的答复、占位、乱序和混批均拒收。
export function classifyLateToolReturn(entry, offer, messages, digests, { restart = false, facts } = {}) {
  const start = shiftedHistoryOffset(digests, entry.sentHistory);
  if (start <= 0 || !entry.replyHash) return;
  facts = turnFactsOf(messages, facts);
  if (hasSyntheticToolResultInFacts(facts)) return;
  const prefix = facts.slice(0, start);
  if (restart) {
    const { core } = historyProjectionOf(messages.slice(0, start), digests.slice(0, start), prefix);
    if (hashDigests(core.map(item => item.digest)) !== entry.sentHistory.coreHash) return;
  }
  // 连续工具轮的上一份增量输入可能只有结果。仍需匹配整份输入、当前批次和完整答复。
  if (!prefix.some(fact => fact.active) && !(!restart && entry.toolRecovery?.scope === "incremental" && ownsBatch(entry)
    && prefix.some(m => m.role === "tool") && prefix.every(m => isSystemRole(m.role) || m.role === "tool"))) return;
  const calls = [], text = [], remaining = new Set(offer.ids), indexes = new Set();
  let results = false, notification = false, body = false;
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "tool") {
      if (m.toolCalls?.length || !remaining.delete(m.toolCallId) || (restart && (!calls.length || m.content == null))) return;
      results = true;
      continue;
    }
    if (m.toolCallId) return;
    if (m.role === "assistant") {
      if (!results) {
        const value = textOfContent(m.content ?? "");
        if (restart) {
          if (m.name || (Array.isArray(m.content) && m.content.some(p => p?.type !== "text"))) return;
          if (!m.toolCalls?.length || value) {
            if (body || calls.length) return;
            body = true;
          }
        }
        text.push(value);
        calls.push(...m.toolCalls ?? []);
      } else if (remaining.size || !offer.acknowledged || indexes.size || m.toolCalls?.length
        || textOfContent(m.content) !== LATE_RETURN_NOTICE) return;
      continue;
    }
    if (m.toolCalls?.length) return;
    const fact = facts[i];
    if (fact.reminder === "tool-jobs") { notification = true; continue; }
    if (!remaining.size && fact.modelSwitch) continue;
    if (fact.kind !== "core") continue;
    if (m.role !== "user" || remaining.size) return;
    if (fact.active && indexes.size < 16) indexes.add(i);
    else return;
  }
  if (remaining.size || calls.length !== offer.ids.size || new Set(calls.map(c => c.id)).size !== calls.length
    || calls.some(c => !offer.ids.has(c.id))
    || replyDigest({ role: "assistant", content: text.join(""), toolCalls: calls }) !== entry.replyHash) return;
  return { indexes, notification };
}

// 冷启动没有可写的原桥。先用完整输入核对调用回声和每项结果，再由防重表核对原交付代次。
// 不允许增量结果、占位、助手正文拼接、同号错参或未交付的排队项代替原始调用。
export function hostRestartInput(entry, batch, messages, digests, clientRoot, facts) {
  const point = entry.toolRecovery;
  if (!matchesHeldCheckpoint(entry, hashDigests([clientRoot])) || !ownsBatch(entry)
    || point.state !== "offered" || !validDigest(entry.replyHash) || !validDigest(entry.nodeId)
    || batch.historyOnly || batch.calls.length !== point.count || batch.results.length !== point.count
    || entry.sentHistory?.rootHash !== point.rootHash || entry.sentHistory.toolChoiceHash !== digests.toolChoiceHash) return;
  const ids = new Set(batch.calls);
  if (ids.size !== point.count || hashDigests([...ids].sort()) !== point.batchHash) return;
  const input = classifyLateToolReturn(entry, { ids }, messages, digests, { restart: true, facts });
  if (input) return { ids, indexes: input.indexes };
}

// 每次复核都重读交付引用、原桥和整批超时记录。调用方另查锁、磁盘及正在进行的中断。
export function canResumeOffer(entry, offer, { offersByEntry, hub, clientRoot, previousResponseId, hasPending }) {
  return Boolean(entry.heldTool && !entry.recoveryAttempt && offer
    && offer === offersByEntry.get(entry) && offer.hub === hub
    && (!offer.proof || (matchesProof(entry, offer.proof, entry.toolRecovery)
      && offer.proof.ownerResponseId === offer.responseId && offer.proof.clientRoot === clientRoot))
    && offer.jamId === entry.jamId && offer.generation === entry.generation
    && offer.prefixHash === entry.prefixHash && offer.sentCount === entry.sentCount
    && offer.clientRoot === clientRoot
    && (!previousResponseId || previousResponseId === offer.responseId)
    && !hasPending(entry.jamId) && !hub.contextOf?.(entry.jamId)
    && !hub.sessionOf?.(entry.jamId)
    && hub.invocations?.allTimedOut?.(entry.jamId, offer.ids));
}

// 结果只用于核对整批编号。仅允许原线程接收结果之后的新问题，保留其原始附件下标。
export function recoveryQuestions(offer, batch, messages, incremental, fullHistory = false, facts) {
  if (!offer || !batch.userTail || batch.historyOnly || batch.results.some(isSyntheticToolResult)
    || (!fullHistory && batch.start !== 0)) return;
  const complete = ids => ids.length === offer.ids.size && new Set(ids).size === ids.length
    && ids.every(id => id && offer.ids.has(id));
  if ((!incremental || batch.calls.length) && !complete(batch.calls)) return;
  if (!complete(batch.results.map(result => result.toolCallId))) return;
  const indexes = new Set();
  const last = messages.lastIndexOf(batch.results.at(-1));
  facts = turnFactsOf(messages, facts);
  for (let i = last + 1; i < messages.length; i++) {
    if (facts[i].active) indexes.add(i);
  }
  // 完整历史还要区分批次不完整和仅有更新，原桥超时续聊则必须有具体问题。
  if (fullHistory || indexes.size) return indexes;
}

// 只接受独立的时间提醒。移去它必须精确还原原非系统历史，不能用相近条数或正文关键词猜测。
export function insertedClockIndex(messages, digests, first, prior) {
  let attempts = 0;
  for (let i = first - 1; i >= 0; i--) {
    if (!standaloneClock(messages[i])) continue;
    // 限制长输入的整段摘要重算次数。
    if (++attempts > 16) break;
    const prefix = digests.slice(0, first).filter((d, index) => d !== "system" && index !== i);
    if (hashDigests(prefix) === prior.hash) return i;
  }
  return -1;
}

// 只有本次确实结算了核对点中的整批调用，才可能在异常结束时记录中断。
export function matchesSettledBatch(entry, settled, deliveredCallIds, currentRoot) {
  const point = entry.toolRecovery;
  return Boolean(point && !point.invalid && !point.timedOut && (!point.batchId || ownsBatch(entry)) && point.sentCount === entry.sentCount
    && point.prefixHash === entry.prefixHash && point.count === settled.size
    && deliveredCallIds.size === settled.size && point.batchHash === hashDigests([...settled].sort())
    && point.rootHash === hashDigests([currentRoot()]));
}

// 只在本机整批结算后异常结束时使用。另记包含实际回填的完整历史，不推进正常已发边界。
// 独立时间提醒和系统项可以移动。工具结果的错误标志也参与核对。offset 始终指向原输入。
export function settledHistory(messages, digests, limit = Infinity) {
  const prefix = [];
  let offset = 0;
  for (; offset < messages.length; offset++) {
    if (digests[offset] === "system" || standaloneClock(messages[offset])) continue;
    if (prefix.length === limit) break;
    const failed = messages[offset].role === "tool" && messages[offset].isError === true;
    prefix.push(failed ? "error-" + digests[offset] : digests[offset]);
  }
  return { count: prefix.length, hash: hashDigests(prefix), offset };
}

export function interruptedQuestions(prior, messages, digests, reject, replyHash, facts) {
  const current = settledHistory(messages, digests, prior.count);
  if (current.count !== prior.count || current.hash !== prior.hash) reject("history_mismatch");
  let start = current.offset;
  const echo = messages[start];
  // 允许空占位。唯一可略过的非空文字是本地确认节点自身的完整回声。
  if (echo?.role === "assistant" && !echo.toolCalls?.length && !echo.toolCallId && !echo.name
    && (echo.content == null || echo.content === "" || (Array.isArray(echo.content) && !echo.content.length)
      || (textOfContent(echo.content) === RESTART_RETURN_NOTICE && replyDigest(echo) === replyHash))) start++;
  const indexes = new Set();
  facts = turnFactsOf(messages, facts);
  let question = false;
  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if (digests[i] === "system" || standaloneClock(m)) continue;
    const fact = facts[i];
    if (m.role !== "user" || m.toolCalls?.length || m.toolCallId || fact.kind === "tool_image_echo" || indexes.size >= 16)
      reject("unexpected_tail");
    // 兼容失败后留下的空 user 占位，非空更新不参与恢复问题或附件选择。
    if (fact.active) question = true;
    else if (textOfContent(m.content).trim() || !fact.passive) continue;
    indexes.add(i);
  }
  if (!question) reject("no_question");
  return indexes;
}

// reject 必须抛出错误。先核对原记录及请求范围，再读取本轮完整历史。
export function interruptedInput(entry, { isCompatible, clientRoot, messages, inputDigests, facts }, reject) {
  const point = entry.toolRecovery;
  if (!point?.interrupted || (point.batchId && (!ownsBatch(entry) || point.state !== "interrupted")) || point.prefixHash !== entry.prefixHash || point.sentCount !== entry.sentCount)
    reject("missing_checkpoint");
  if (point.interrupted.attempted) reject("already_attempted");
  if (!isCompatible()) reject("incompatible_request");
  if (point.rootHash !== hashDigests([clientRoot])) reject("root_mismatch");
  const indexes = interruptedQuestions(point.interrupted, messages, inputDigests(), reject, entry.replyHash, facts);
  return { point, indexes };
}

// 核对本次完整历史和故障批次。结果只供匹配编号，隔离区间外的历史和附件保留原下标。
export function recoveryInput(entry, batch, messages, digests, root, verifiedRoot, reject, options = {}, facts) {
  if (!entry.sentHistory) reject("missing_history");
  if (!batch.userTail || batch.historyOnly) reject("no_question");
  if (!batch.calls.length) reject("missing_calls");
  const { allowHostRestart = false } = options;
  facts = turnFactsOf(messages, Array.isArray(options) ? options : facts);
  const ids = new Set(batch.calls);
  const indexes = recoveryQuestions({ ids }, batch, messages, false, true, facts);
  if (!indexes) reject("incomplete_batch");
  if (!indexes.size) reject("no_question");
  const first = batch.echoStart ?? messages.findIndex((m, i) => i >= batch.start && m.role === "assistant" && m.toolCalls?.length);
  const prior = entry.sentHistory;
  if (first <= 0 || !facts.slice(0, first).some(fact => fact.active)) reject("missing_goal");
  const prefixCount = digests.slice(0, first).filter(d => d !== "system").length;
  const inserted = prefixCount === prior.count + 1 ? insertedClockIndex(messages, digests, first, prior) : -1;
  const memoryShifted = allowHostRestart && prefixCount === prior.count - 1
    && Boolean(prior.withoutMemory) && memoryPrefix(messages, digests, first) === prior.withoutMemory;
  if (prefixCount !== prior.count && inserted < 0 && !memoryShifted) reject("history_count", { priorCount: prior.count, prefixCount });
  const point = entry.toolRecovery;
  if (point) {
    if (point.invalid || (point.batchId && (!ownsBatch(entry) || !["offered", "timed_out"].includes(point.state)))
      || point.sentCount !== entry.sentCount || point.prefixHash !== entry.prefixHash) reject("invalid_checkpoint");
    if (!point.timedOut && !allowHostRestart) reject("timeout_unconfirmed");
    if (point.rootHash !== hashDigests([root])) reject("root_mismatch");
    if (point.count !== ids.size || point.batchHash !== hashDigests([...ids].sort())) reject("batch_mismatch");
  } else {
    // 旧快照不含交付目录及批次。只接受可核对的完整助手回声和首、末回合，不能用编号猜测。
    if (!entry.replyHash || replyDigest(messages[first]) !== entry.replyHash
      || messages[first].toolCalls.length !== ids.size) reject("legacy_reply");
    const before = facts.slice(0, first).filter((_, i) => i !== inserted && digests[i] !== "system");
    const prefix = digests.slice(0, first).filter((d, i) => i !== inserted && d !== "system");
    if (prefix[0] !== prior.first) reject("legacy_first");
    let start = before.findLastIndex(m => m.role === "user");
    while (start > 0 && before[start - 1].role === "user") start--;
    if (!prior.tailHash || start <= 0 || hashDigests(prefix.slice(start)) !== prior.tailHash) reject("legacy_tail");
    // 整段摘要吻合时可核对其中所有用户消息。始终排除工具结果和新增快照。
    if (root !== (entry.target?.workspace?.root ?? "")) {
      const verified = before.filter((fact, i) => fact.role === "user" && (inserted >= 0 || i === 0 || i >= start));
      if (!root || verifiedRoot?.(verified.map(fact => messages[fact.index]), verified) !== root) reject("legacy_root");
    }
  }
  const selected = new Set();
  const history = messages.filter((m, i) => {
    if (i === inserted) return false;
    if (i >= first && !indexes.has(i) && !isSystemRole(m.role)) return false;
    if (m.role === "user" && facts[i].kind !== "tool_image_echo") selected.add(i);
    return true;
  });
  return { history, selected };
}

export function verifyRecoveryRoot(entry, clientRoot, incremental, inputDigests, messageCount) {
  if (entry.recoveryRootHash && entry.recoveryRootHash !== hashDigests([clientRoot]))
    throw new CapyError("invalid_request", "当前工作目录与恢复时不符，请回到原目录后再继续。");
  if (entry.recoveryRootHash && incremental && shiftedHistoryOffset(inputDigests(), entry.sentHistory) === messageCount)
    throw new CapyError("invalid_request", "已收到相同的恢复输入，请核对最近答复后再继续。");
}

// 只记录本地枚举，禁止把上游错误对象、连接关闭原因或订阅内容写入日志。
export function subscriptionFailureReason(session) {
  const cause = session.subscriptionError;
  if (cause instanceof CapyError) return "upstream_error";
  if (cause?.code === "realtime_auth_failed") return "auth_failed";
  if (cause?.code === "realtime_connect_timeout") return "connect_timeout";
  if (cause?.code === "realtime_closed") return "connection_closed";
  if (cause) return "connection_error";
  if (session.closed || session.subscribed) return "session_closed";
  if (session.queue.closed) return "stream_ended";
  return !session.opened && session.realtime.connectTimeoutMs ? "connect_timeout" : "ack_timeout";
}

// 上一次工具调用处于 heldTool 等待回传，但对应的 role:tool 始终没回来（例如进程重启或客户端取消），
// 内存中已无 pending 但映射仍标 heldTool，导致 threadState 长期 busy/waiting。
// 只在「确认该映射无在途工具 pending」时才自愈，且先安全解绑映射再清理桥上下文，避免误杀在途请求。
// 注意：调用方此时已经通过 conversations.acquire() 持有该 entry（entry.busy 必然是当前请求自己设的），
// 因此这里不能以 entry.busy 判断“是否在途”；别的请求并发时会先被 acquire 的 busy 分支挡住，不会走到这里。
export function recoverStaleHeldTool(options, key, entry, hasReservation) {
  if (!entry?.heldTool || entry.filteredToolHistory)
    return false;
  const jamId = entry.jamId;
  const reserved = typeof hasReservation === "function"
    ? hasReservation(jamId)
    : options.toolBridge?.invocations?.hasPendingForJam?.(jamId);
  if (options.toolBridge?.hasPending?.(jamId) || reserved || options.toolBridge?.sessionOf?.(jamId)
    || (entry.toolRecovery?.batchId && options.toolBridge?.invocations?.ledger && options.conversations?.isHostRestartedHeld?.(entry))
    || (entry.toolRecovery?.batchId && options.toolBridge?.contextOf?.(jamId)))
    return false;
  let dropped = false;
  if (key && options.conversations)
    dropped = options.conversations.dropIfCurrent(key, entry) === true;
  else {
    entry.dropped = true;
    dropped = true;
  }
  if (!dropped)
    return false;
  options.toolBridge?.failAll?.(jamId, "上次工具调用未完成回传，已自动释放并重新发起。", { reason: "missing_result" });
  options.toolBridge?.closeSession?.(jamId);
  options.toolBridge?.unregister?.(jamId, "工具调用已超时释放");
  if (jamId)
    options.nativeToolGuard?.unblock?.(jamId);
  return true;
}
