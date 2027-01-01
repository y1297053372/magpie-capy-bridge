import { textOfContent } from "../domain/chat.mjs";
import { unconfirmedToolResult } from "../domain/errors.mjs";
import { hashDigests, memoryPrefix, replyDigest } from "./history-digest.mjs";
import { isCompactionSummaryMessage } from "./compaction-detect.mjs";
import { inspectMessage, isSystemRole, isToolImageEcho } from "./turn-projection.mjs";

const STARTED = "The history inherited by this branch records this tool call starting but does not include its result";
const NOT_STARTED = "The history inherited by this branch has no record of this tool call starting";
const ERROR_LABEL = /^\[?(TOOL_OUTCOME_UNKNOWN|ToolOutcomeUnknownError|TOOL_NOT_STARTED|ToolNotStartedError)\b\]?:?\s*/u;
const INTERRUPTED = /^The tool call was interrupted (?:after it was recorded, but no result was durably recorded|before the Harness recorded it as started)/u;
const SERIALIZED = /"(?:code|name|message|error)"\s*:\s*"(?:TOOL_OUTCOME_UNKNOWN|ToolOutcomeUnknownError|TOOL_NOT_STARTED|ToolNotStartedError|The history inherited by this branch)\b/u;

// interrupted 和 forked 共用错误码。弱信号足以禁止结算，只有分支专用证据能参与分支核对。
function resultKind(message) {
  if (message.role !== "tool") return;
  const { id, error, toolCallId } = message;
  const raw = textOfContent(message.content).trim().replace(/^(?:Error:|\[Error\])\s*/iu, "");
  const label = ERROR_LABEL.exec(raw);
  const text = label ? raw.slice(label[0].length) : raw;
  if ((typeof id === "string" && id.startsWith("interrupted-tool-result-")) || INTERRUPTED.test(text))
    return "suspect";
  const template = [STARTED, NOT_STARTED].find(s => text === s || text.startsWith(s + "."));
  const forkId = typeof id === "string" && id.startsWith("forked-tool-result-");
  const fields = [error?.code, error?.name, message.code, message.name, label?.[1]];
  const unknown = fields.includes("TOOL_OUTCOME_UNKNOWN") || fields.includes("ToolOutcomeUnknownError");
  const unstarted = fields.includes("TOOL_NOT_STARTED") || fields.includes("ToolNotStartedError");
  if (!template && !forkId) {
    // 代码或日志里的普通引用不能充当占位结果。序列化错误只拦截，不授权。
    if (unknown || unstarted || text.startsWith("The history inherited by this branch")
      || (raw.startsWith("{") && SERIALIZED.test(raw))) return "suspect";
    return;
  }
  if (message.isError === false || (unknown && unstarted) || (template === STARTED && unstarted)
    || (template === NOT_STARTED && unknown)) return "suspect";
  // 有些客户端只留下消息类型前缀。完整 DSH 编号若仍可见，须与对应调用一致。
  const paired = forkId && id.startsWith("forked-tool-result-" + toolCallId + "-");
  if (forkId && !paired && /^forked-tool-result-.+-\d+$/u.test(id)) return "suspect";
  return template || (paired && (unknown || unstarted || message.isError === true)) ? "fork" : "suspect";
}

export function isSyntheticToolResult(message) {
  return Boolean(resultKind(message));
}

function reject() {
  throw unconfirmedToolResult("无法核对侧边对话继承的完整工具批次和新问题，已保留原会话。");
}

function auxiliary(message) {
  if (message.toolCallId || message.toolCalls?.length) return false;
  if (isSystemRole(message.role)) return true;
  if (message.role !== "user") return false;
  return inspectMessage(message).kind !== "core" || plainText(message).trim() === "Attached image(s) from tool result:";
}

const IMAGE_ECHO = /^Attached image\(s\) from tool result:/u;
const FILE_LABEL = /^\[(?:图片|附件): .*?\]$/u;

function plainText(message) {
  if (!Array.isArray(message.content)) return textOfContent(message.content);
  return textOfContent(message.content.filter(p => ["text", "input_text", "output_text"].includes(p?.type)
    && !FILE_LABEL.test(p.text) && !/^(?:\[image omitted to fit request image limits;|Image .*; request preview \d+x\d+px\.)/u.test(p.text)));
}

export function isQuestion(message) {
  if (message.role !== "user" || message.toolCallId || message.toolCalls?.length || message.name
    || isCompactionSummaryMessage(message) || inspectMessage(message).kind !== "core") return false;
  const text = plainText(message).trim();
  return text && !IMAGE_ECHO.test(text)
    && !/^(?:<system-reminder>|<task[-_]notification\b|<background[-_]task\b|background (?:job|task)\b|job_list$|MNEMON RUNTIME MEMORY SNAPSHOT\b)/iu.test(text);
}

// 在普通回填识别前定位唯一继承批次。首问以后的助手消息只能由已建子线程核对。
export function inspectSidechat(messages) {
  const result = messages.findIndex(isSyntheticToolResult);
  if (result < 0) return;
  let first = result;
  const groups = [];
  for (let i = result - 1; i >= 0; i--) {
    const m = messages[i];
    if (auxiliary(m)) continue;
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
    if (auxiliary(m)) continue;
    if (m.role === "tool") {
      if (question !== undefined || m.toolCalls?.length || resultKind(m) !== "fork" || !remaining.delete(m.toolCallId)) reject();
    } else if (m.role === "assistant") {
      next = i;
      break;
    } else {
      if (remaining.size || question !== undefined || !isQuestion(m)) reject();
      question = i;
    }
  }
  if (question === undefined || remaining.size || messages.slice(next).some(isSyntheticToolResult)) reject();
  const echo = { role: "assistant", content: groups.map(m => textOfContent(m.content)).join(""), toolCalls: calls };
  return { first, ids, echo, question, opening: next === messages.length, batchHash: hashDigests([...ids].sort()) };
}

function verifiedPrefix(entry, fork, messages, digests) {
  const prior = entry.sentHistory;
  if (!prior || !entry.replyHash || !entry.sentCount || !entry.prefixHash || prior.count > entry.sentCount) return false;
  function matches(end, echo) {
    if (replyDigest(echo) !== entry.replyHash) return false;
    const prefix = digests.slice(0, end).filter(d => d !== "system");
    if (prefix[0] !== prior.first || !messages.slice(0, end).some(m => !auxiliary(m) && isQuestion(m))) return false;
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

// 同步读取父核对点，跨过这个边界只保留子键和输入证据。父回填可立即推进或释放原桥。
export function sidechatScope(ctx, scope, verifyParent) {
  const { options, account, session, modelId, bridgeClientRoot, request, run, reuse, toolBridgeHub } = ctx;
  const { sidechat: fork, targetKey, inputDigests } = reuse;
  const registry = options.conversations;
  const rootHash = hashDigests([bridgeClientRoot]);
  const digests = inputDigests();
  const child = hashDigests(["sidechat", scope, account, session.orgId, modelId, targetKey, rootHash,
    fork.batchHash, digests[fork.question]]);
  if (!scope || !reuse.useHeadless || (run.currentClientRoot && run.currentClientRoot() !== bridgeClientRoot)
    || (run.responseId && (registry.responses.has(run.responseId) || registry.responses.size >= registry.max))) reject();
  if (!fork.opening) {
    if (!registry.entries.has(child)) reject();
    return child;
  }
  if (registry.entries.size >= registry.max) reject();

  const parent = registry.sidechatParent(scope, entry => {
    const point = entry.toolRecovery;
    return entry.heldTool && !entry.recoveryAttempt && entry.useHeadless && entry.accountKey === account
      && entry.orgId === session.orgId && entry.modelId === modelId && entry.targetKey === targetKey
      && (!entry.recoveryRootHash || entry.recoveryRootHash === rootHash)
      && (!entry.sentHistory?.rootHash || entry.sentHistory.rootHash === rootHash)
      && point && !point.invalid && !point.interrupted && !point.timedOut && point.rootHash === rootHash
      && point.sentCount === entry.sentCount && point.prefixHash === entry.prefixHash
      && point.count === fork.ids.size && point.batchHash === fork.batchHash;
  });
  if (!parent || (verifyParent && !verifyParent(parent)) || !registry.matchesDisk(account, parent.key, undefined, null)) reject();
  const boundary = verifiedPrefix(parent, fork, request.messages, digests);
  if (!boundary) reject();
  fork.first = boundary;
  if (verifyParent && parent.toolRecovery.batchId) return child;
  const context = toolBridgeHub.contextOf?.(parent.jamId);
  if (!context && (reuse.hasPending(parent.jamId) || reuse.hasReservation(parent.jamId))) reject();
  if (context && (context.closed || context.offeredCallIds?.size !== fork.ids.size
    || (context.clientRoot ?? "") !== bridgeClientRoot)) reject();
  for (const id of fork.ids) {
    const pending = toolBridgeHub.findByCallId?.(id);
    if ((pending && (!context || pending.jamId !== parent.jamId || pending.settled))
      || (context && (!context.offeredCallIds.has(id) || !pending || pending !== context.pending.get(id)))) reject();
  }
  return child;
}

// 原输入只用于核对与下标。投递视图去掉工具轨迹、图片回声和历史附件，尾部只取新问题。
export function sidechatMessages(messages, fork) {
  const history = [];
  for (let i = 0; i < fork.first; i++) {
    const m = messages[i];
    if (m.role === "tool" || m.toolCalls?.length || isToolImageEcho(m)
      || (m.role === "user" && inspectMessage(m).kind !== "core")) continue;
    const content = plainText(m);
    if (content.trim() && !IMAGE_ECHO.test(content.trim())) history.push({ role: m.role, content });
  }
  history.push(messages[fork.question]);
  return history;
}
