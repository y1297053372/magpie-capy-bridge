import { textOfContent } from "../domain/chat.mjs";
import { unconfirmedToolResult } from "../domain/errors.mjs";
import { digest, hashDigests, replyDigest, validDigest, verifiedPoints } from "./history-digest.mjs";
import { declaredHistory } from "./turn-history.mjs";
import { ownsBatch } from "./response-lineage.mjs";
import { isQuestion, sidechatScope } from "./sidechat-fork.mjs";
import { deliveryMatches, pendingBelongsTo } from "./tool-recovery.mjs";
import { classifyMessage, projectMessages } from "./turn-projection.mjs";

function observe(ctx, event, decision, count) {
  try { ctx.options.logger?.event?.(event, { decision, count }); } catch {}
}

function reject(ctx, reason) {
  if (ctx.incoming?.userTail) observe(ctx, "rq_ambiguity", reason, ctx.incoming.results.length);
  throw unconfirmedToolResult("无法唯一核对分支历史、执行者或工具批次，已保留原会话。请核实操作状态后用完整历史继续。");
}

function explicitExecutor(run) {
  const id = run.conversation;
  return Boolean(run.conversationKey || id?.sessionId || id?.subagentId || id?.conversationId);
}

// Responses 的正文和调用可分别占用多条消息。只从已核对的边界合并，不改原始数组。
function toolEcho(messages, start, end) {
  const calls = [];
  let content = "", body = false;
  for (let i = start; i < end; i++) {
    const m = messages[i];
    if (classifyMessage(m) !== "core") continue;
    if (m.role !== "assistant" || m.toolCallId || m.name) return;
    const text = textOfContent(m.content ?? "");
    if (!m.toolCalls?.length || text) {
      if (calls.length || body) return;
      body = true;
      content = text;
    }
    calls.push(...m.toolCalls ?? []);
  }
  if (calls.length) return { role: "assistant", content, toolCalls: calls };
}

// R + Q 真实回填只允许本执行者的当前交付。订阅后的对象、版本和目录仍由原桥逐项复核。
export function checkReturnWithQuestion(ctx, entry, batch, offer) {
  if (!batch.userTail) return;
  const point = entry.toolRecovery;
  if (!explicitExecutor(ctx.run) || !offer?.proof || !ownsBatch(entry) || point.state !== "offered"
    || entry.ownerHash !== ctx.reuse.ownerHash || point.rootHash !== hashDigests([ctx.bridgeClientRoot])
    || point.count !== batch.results.length)
    reject(ctx, "unverified");
  if (batch.calls.length) {
    const delta = ctx.reuse.deltaMessages;
    const echo = toolEcho(delta, 0, delta.indexOf(batch.results[0]));
    if (batch.calls.length !== point.count || !entry.replyHash || replyDigest(echo) !== entry.replyHash)
      reject(ctx, "echo_mismatch");
  }
}

// 只读取原桥，不在父条目上登记认领或刷新使用时间。已整批结算而尚未答复时
// pending 已消失，仍可用同一批次的不可变交付证明建立文字分支。
function verifiedOffer(ctx, entry) {
  const { toolBridgeHub: hub, offersByEntry, bridgeClientRoot } = ctx;
  const point = entry.toolRecovery;
  if (!entry.heldTool || !ownsBatch(entry) || !validDigest(entry.replyHash) || entry.recoveryAttempt
    || point.rootHash !== hashDigests([bridgeClientRoot]) || point.interrupted || point.timedOut
    || !["offered", "settling"].includes(point.state)) return false;
  const context = hub.contextOf?.(entry.jamId);
  const offer = offersByEntry.get(entry);
  if (!context) return !offer && !ctx.reuse.hasPending(entry.jamId) && !ctx.reuse.hasReservation(entry.jamId);
  const proof = offer?.proof;
  if (!proof || offer.hub !== hub || offer.jamId !== entry.jamId || proof.checkpoint !== point
    || context.recoveryOffer?.cancelled || context.recoveryOffer?.entry !== entry
    || !deliveryMatches(entry, context, { offer, ownerHash: entry.ownerHash, clientRoot: bridgeClientRoot })) return false;
  for (const id of context.offeredCallIds) {
    const pending = hub.findByCallId(id);
    if (point.state === "settling" && !pending && !context.pending.has(id)) continue;
    if (!pending || pending.settled || pending.jamId !== entry.jamId || pending !== context.pending.get(id)
      || !pendingBelongsTo(pending, context, { offer })) return false;
  }
  return true;
}

function rewindEvidence(entry, digests, question, echo) {
  const prefix = digests.slice(0, question).filter(d => d !== "system");
  const original = entry.msgDigests?.filter(d => d !== "system");
  const result = echo.role === "tool";
  const point = verifiedPoints(entry)?.find(p => p.count === prefix.length + Number(result));
  if (result) {
    // 回到较早已回填批次，用户在当时的答复前改问。旧结果只用于逐项核对。
    if (point && original && hashDigests(original) === entry.sentHistory?.hash
      && hashDigests(original.slice(0, point.count)) === point.hash
      && prefix.every((d, i) => d === original[i])) return "rewind";
    return;
  }
  if (!point || !replyDigest(echo) || echo.toolCalls?.length) return;
  if (point.hash === hashDigests(prefix)) return point.question !== digests[question] ? "rewind" : undefined;
  // 改写祖先答复时，须先以本机原输入还原已验证的回退点，再复核答复之前的每一项。
  if (original && hashDigests(original) === entry.sentHistory?.hash
    && hashDigests(original.slice(0, point.count)) === point.hash
    && prefix.slice(0, -1).every((d, i) => d === original[i])) return "edited_reply";
}

function inheritedBatch(ctx, entry, offset, firstResult, question) {
  if (offset <= 0 || offset >= question || !entry.heldTool) return;
  const point = entry.toolRecovery;
  const echo = toolEcho(ctx.request.messages, offset, firstResult);
  if (!echo || !point || replyDigest(echo) !== entry.replyHash) return;
  const ids = new Set(echo.toolCalls.map(c => c.id));
  if (ids.size !== point.count || ids.size !== echo.toolCalls.length || hashDigests([...ids].sort()) !== point.batchHash) return;
  if (ctx.incoming) {
    for (const result of ctx.incoming.results) if (!ids.delete(result.toolCallId)) return;
    if (ids.size) return;
  }
  return verifiedOffer(ctx, entry);
}

// 入口在选择会话锁之前同步调用。返回值只含子键、投递下标和枚举，不保留父对象。
export function selectIsolatedBranch(ctx, scope, weak) {
  const { options, run, request, reuse, incoming, toolBridgeHub, bridgeClientRoot, modelId, account, session } = ctx;
  const registry = options.conversations;
  const { messages } = request;
  if (reuse.sidechat) {
    const key = sidechatScope(ctx, scope, parent => (!weak || parent.derived?.scope === scope)
      && (!parent.toolRecovery?.batchId || verifiedOffer(ctx, parent)));
    return { key, ...reuse.sidechat, kind: "sidechat" };
  }
  if (!scope || !registry.entries || !toolBridgeHub || options.nativeBridgePrimary === false
    || run.reuseEntry || run.hasPreviousResponseId || request.previousResponseId) return;
  const digests = reuse.inputDigests();
  const family = digest(scope);
  const root = hashDigests([bridgeClientRoot]);
  const local = entry => entry.key === scope || entry.forkOf === family || entry.derived?.scope === scope;
  const entries = [...registry.entries.values()].filter(e => e.jamId && !e.dropped
    && e.accountKey === account && e.orgId === session.orgId && e.modelId === modelId
    && e.targetKey === reuse.targetKey && registry.now() - e.lastUsed <= registry.ttlMs);
  const children = entries.filter(e => e.isolationScope === family);
  if (!entries.length) return;
  // 相同长度只计算一次前缀，避免按候选数量反复遍历长历史。
  const history = declaredHistory(messages, digests, false, Boolean(incoming));
  const offset = e => history.offset(e.sentHistory ?? e.derived);
  const matches = children.filter(e => offset(e) > 0);
  // 子支不在父族的 declaredScope 中。撤下旧记忆后仍须沿子锁复核答复和新问题，
  // 不能退回普通首轮把继承的调用与结果整段发送。工具回填不借用换位证据。
  if (!matches.length && !incoming) {
    let invalidEcho = false;
    for (const child of children) {
      const { reason } = history.memoryBoundary(child);
      if (!reason) matches.push(child);
      else if (reason === "memory_reply") invalidEcho = true;
    }
    if (!matches.length && invalidEcho) reject(ctx, "child_conflict");
  }
  if (matches.length) {
    matches.sort((a, b) => offset(b) - offset(a));
    const child = matches[0];
    if ((matches[1] && offset(matches[1]) === offset(child)) || child.recoveryRootHash !== root
      || child.ownerHash !== reuse.ownerHash || !reuse.useHeadless || offset(child) === messages.length)
      reject(ctx, "child_conflict");
    return { key: child.key, opening: false, kind: "branch" };
  }
  const rq = incoming?.userTail;
  if (run.deltaInput && !rq) return;
  const core = projectMessages(messages).coreIndexes;
  const question = core.at(-1);
  if (core.length < 3 || !isQuestion(messages[question])) return;
  const prior = messages[core.at(-2)];
  const hasCard = prior.toolCalls?.length;
  const firstResult = rq ? messages.indexOf(incoming.results[0]) : question;
  const goal = core.find(i => isQuestion(messages[i]));
  const candidates = entries.filter(local);
  const same = candidates.filter(e => offset(e) > 0);
  if (rq && same.length > 1 && !weak) reject(ctx, "multiple");
  const possible = [];
  for (const entry of entries) {
    const own = local(entry);
    if ((!own && candidates.length && !weak) || !entry.useHeadless || entry.recoveryAttempt
      || (entry.recoveryRootHash && entry.recoveryRootHash !== root)) continue;
    if (!own && !rq && !hasCard && prior.role !== "assistant") continue;
    const start = offset(entry);
    if (own && entry.heldTool && !same.length && !run.deltaInput && ctx.offersByEntry.has(entry)
      && verifiedOffer(ctx, entry)) {
      const kind = rewindEvidence(entry, digests, question, prior);
      if (kind) possible.push({ entry, first: question, kind });
      continue;
    }
    if (rq || hasCard) {
      if (rq && own && explicitExecutor(run) && entry.heldTool) continue;
      if (goal >= start || (rq && prior.role !== "tool")) continue;
      if (inheritedBatch(ctx, entry, start, firstResult, question)) {
        if (own && weak && !ctx.offersByEntry.has(entry)) continue;
        possible.push({ entry, first: start, kind: rq ? "inherited" : "dangling" });
      } else if (rq && !entry.heldTool && !entry.toolRecovery && start === question
        && entry.lastBatchRoot === root) {
        possible.push({ entry, first: start, kind: "completed" });
      }
      continue;
    }
    if (prior.role !== "assistant" || !replyDigest(prior) || run.deltaInput) continue;
    if (start === core.at(-2) && !entry.heldTool && !entry.toolRecovery && entry.replyHash) {
      // 无声明的纯文字历史本就由 derivedHistory 按答复分开。只有携带工具轨迹才需要额外隔离。
      if (own && entry.replyHash !== replyDigest(prior) && (!weak || messages.some(m => m.role === "tool")))
        possible.push({ entry, first: question, kind: "edited_reply" });
      if (!own && entry.lastBatchRoot === root && entry.replyHash === replyDigest(prior))
        possible.push({ entry, first: question, kind: "completed" });
    }
  }
  if (!possible.length) {
    if (hasCard) reject(ctx, "unverified");
    if (rq && !candidates.length) observe(ctx, "rq_ambiguity", "unverified", incoming.results.length);
    return;
  }
  if (possible.length !== 1) reject(ctx, "multiple");
  const { entry, first, kind } = possible[0];
  if (rq && String(options.rqAmbiguity).trim().toLowerCase() === "reject") reject(ctx, "policy");
  if (!reuse.useHeadless || run.files?.length || registry.entries.size >= registry.max
    || (run.currentClientRoot && run.currentClientRoot() !== bridgeClientRoot)
    || (run.responseId && (registry.responses.has(run.responseId) || registry.responses.size >= registry.max))
    || !registry.matchesDisk(account, entry.key, undefined, null)) reject(ctx, "unverified");
  if (rq) observe(ctx, "rq_ambiguity", "isolate", incoming.results.length);
  const key = hashDigests(["branch", scope, root, hashDigests(digests.filter(d => d !== "system"))]);
  return { key, scope: family, kind, first, question, opening: true };
}
