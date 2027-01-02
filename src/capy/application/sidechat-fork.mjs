import { textOfContent } from "../domain/chat.mjs";
import { unconfirmedToolResult } from "../domain/errors.mjs";
import { hashDigests, memoryPrefix, replyDigest } from "./history-digest.mjs";
import { matchesHeldCheckpoint, verifiedOffer } from "./tool-recovery.mjs";
import { messageTextWithoutAttachments, turnFactsOf } from "./turn-projection.mjs";

export { isSyntheticToolResult, isUserPrompt as isQuestion } from "./turn-projection.mjs";

function reject() {
  throw unconfirmedToolResult("无法核对侧边对话继承的完整工具批次和新问题，已保留原会话。");
}

function auxiliary(message, fact) {
  if (message.toolCallId || message.toolCalls?.length) return false;
  return fact.kind === "system" || (fact.role === "user" && (fact.kind !== "core" || fact.contextKind === "tool_image"));
}

function syntheticResult({ toolRelation }) {
  return toolRelation?.kind === "result" && toolRelation.synthetic !== "none";
}

// 在普通回填识别前定位唯一继承批次。首问以后的助手消息只能由已建子线程核对。
export function inspectSidechat(messages, facts) {
  const input = turnFactsOf(messages, facts);
  const result = input.findIndex(syntheticResult);
  if (result < 0) return;
  let first = result;
  const groups = [];
  for (let i = result - 1; i >= 0; i--) {
    const m = messages[i];
    if (auxiliary(m, input[i])) continue;
    if (m.role !== "assistant" || !m.toolCalls?.length || m.toolCallId) break;
    first = i;
    groups.push(m);
  }
  const calls = groups.reverse().flatMap(m => m.toolCalls);
  const ids = new Set(calls.map(c => c.id));
  if (!first || !ids.size || ids.size > 128 || ids.size !== calls.length
    || calls.some(c => typeof c.id !== "string" || !c.id.trim())) reject();
  const remaining = new Set(ids);
  let question, next = messages.length;
  for (let i = result; i < messages.length; i++) {
    const m = messages[i];
    if (auxiliary(m, input[i])) continue;
    if (m.role === "tool") {
      if (question !== undefined || m.toolCalls?.length || input[i].toolRelation?.synthetic !== "fork" || !remaining.delete(m.toolCallId)) reject();
    } else if (m.role === "assistant") {
      next = i;
      break;
    } else {
      if (remaining.size || question !== undefined || !input[i].active) reject();
      question = i;
    }
  }
  if (question === undefined || remaining.size) reject();
  for (let i = next; i < input.length; i++) if (syntheticResult(input[i])) reject();
  const echo = { role: "assistant", content: groups.map(m => textOfContent(m.content)).join(""), toolCalls: calls };
  return { first, ids, echo, question, opening: next === messages.length, batchHash: hashDigests([...ids].sort()) };
}

export function verifiedPrefix(entry, fork, messages, digests, facts) {
  const prior = entry.sentHistory;
  if (!prior || !entry.replyHash || !entry.sentCount || !entry.prefixHash || prior.count > entry.sentCount) return false;
  const goal = turnFactsOf(messages, facts).findIndex(fact => fact.active);
  if (goal < 0) return false;
  function matches(end, echo) {
    if (replyDigest(echo) !== entry.replyHash) return false;
    const prefix = digests.slice(0, end).filter(d => d !== "system");
    if (prefix[0] !== prior.first || goal >= end) return false;
    return (prefix.length === prior.count && hashDigests(prefix) === prior.hash)
      || (prefix.length === prior.count - 1 && prior.withoutMemory && memoryPrefix(messages, digests, end) === prior.withoutMemory);
  }
  if (matches(fork.first, fork.echo)) return fork.first;
  // Responses 空正文和无正文的调用摘要相同。只有前缀和整批答复同时吻合才移动边界。
  const end = fork.first - 1;
  const text = messages[end];
  if (!fork.echo.content && text?.role === "assistant" && !text.toolCalls?.length && !text.name && !text.toolCallId
    && matches(end, { ...fork.echo, content: text.content })) return end;
}

export function matchesBranchTarget(ctx, entry) {
  return entry.accountKey === ctx.account && entry.orgId === ctx.session.orgId
    && entry.modelId === ctx.modelId && entry.targetKey === ctx.reuse.targetKey;
}

export function matchesParentRoot(entry, rootHash) {
  return entry.useHeadless && !entry.recoveryAttempt
    && (!entry.recoveryRootHash || entry.recoveryRootHash === rootHash);
}

export function branchScopeAvailable({ options, reuse, run, bridgeClientRoot }) {
  const registry = options.conversations;
  return reuse.useHeadless && (!run.currentClientRoot || run.currentClientRoot() === bridgeClientRoot)
    && (!run.responseId || (!registry.responses.has(run.responseId) && registry.responses.size < registry.max));
}

export function parentMatchesDisk(ctx, parent) {
  return ctx.options.conversations.matchesDisk(ctx.account, parent.key, undefined, null);
}

// 同步读取父核对点，跨过这个边界只保留子键和输入证据。父回填可立即推进或释放原桥。
export function sidechatScope(ctx, scope, verifyParent, facts = ctx.facts ?? ctx.reuse.facts ?? ctx.run.turnInput) {
  const { options, account, session, modelId, bridgeClientRoot, request, reuse } = ctx;
  const { sidechat: fork, targetKey, inputDigests } = reuse;
  const registry = options.conversations;
  const rootHash = hashDigests([bridgeClientRoot]);
  const digests = inputDigests();
  const child = hashDigests(["sidechat", scope, account, session.orgId, modelId, targetKey, rootHash,
    fork.batchHash, digests[fork.question]]);
  if (!scope || !branchScopeAvailable(ctx)) reject();
  if (!fork.opening) {
    if (!registry.entries.has(child)) reject();
    return child;
  }
  if (registry.entries.size >= registry.max) reject();

  const parent = registry.sidechatParent(scope, entry => {
    const point = entry.toolRecovery;
    return matchesBranchTarget(ctx, entry) && matchesParentRoot(entry, rootHash)
      && (!entry.sentHistory?.rootHash || entry.sentHistory.rootHash === rootHash)
      && matchesHeldCheckpoint(entry, rootHash)
      && point.count === fork.ids.size && point.batchHash === fork.batchHash;
  });
  if (!parent || (verifyParent && !verifyParent(parent)) || !verifiedOffer(ctx, parent, fork)
    || !parentMatchesDisk(ctx, parent)) reject();
  const boundary = verifiedPrefix(parent, fork, request.messages, digests, facts);
  if (!boundary) reject();
  fork.first = boundary;
  return child;
}

// 原输入只用于核对与下标。投递视图去掉工具轨迹、图片回声和历史附件，尾部只取新问题。
export function sidechatMessages(messages, fork, facts) {
  const input = turnFactsOf(messages, facts);
  const history = [];
  for (let i = 0; i < fork.first; i++) {
    const m = messages[i];
    if (m.role === "tool" || m.toolCalls?.length || (m.role === "user" && auxiliary(m, input[i]))) continue;
    const content = messageTextWithoutAttachments(m);
    if (content.trim()) history.push({ role: m.role, content });
  }
  history.push(messages[fork.question]);
  return history;
}
