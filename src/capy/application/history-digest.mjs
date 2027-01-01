import { createHash } from "node:crypto";
import { textOfContent } from "../domain/chat.mjs";

export function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function digest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

// DSH 会按每次请求的图片预算自动降采样、重编码或卸载历史图片（替换成
// "[image omitted to fit request image limits; ...]" / "Image ...; request preview WxHpx." 文本），
// 导致同一段对话的原始 JSON 每次都变。图片载荷已由工具桥的 media 结果交给 Capy 线程，
// 历史里的图片与占位文本不参与前缀哈希，只保留角色、工具调用/结果与普通文本。
const IMAGE_PLACEHOLDER_PATTERNS = [
  /^Attached image\(s\) from tool result:\s*$/u,
  /^\[image omitted to fit request image limits;/u,
  /^Image .*; request preview \d+x\d+px\./u,
];
function stableHashContent(content) {
  if (typeof content === "string")
    return content;
  if (!Array.isArray(content))
    return "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object")
      continue;
    if (part.type !== "text" && part.type !== "input_text" && part.type !== "output_text")
      continue;
    const text = typeof part.text === "string" ? part.text : "";
    if (IMAGE_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(text)))
      continue;
    parts.push({ type: "text", text, ...part.attachmentDigest ? { attachmentDigest: part.attachmentDigest } : {} });
  }
  return parts;
}
// system/developer 消息只在建线程时作为初始提示词发送一次，续轮走 delta 不再重发；
// 而 DSH 的 system/上下文提醒常带 Timeline 计划、记忆快照等每轮变动的段落，
// 把它们算进前缀哈希会让正常多轮复用反复误判失效。sentCount 仍是原始消息下标。
export function isSystemRole(role) {
  return role === "system" || role === "developer";
}

function messageDigest(message) {
  if (!message || isSystemRole(message.role))
    return "system";
  return digest(JSON.stringify({
    role: message.role,
    ...message.toolCallId ? { toolCallId: message.toolCallId } : {},
    ...message.name ? { name: message.name } : {},
    ...Array.isArray(message.toolCalls) && message.toolCalls.length > 0
      ? { toolCalls: message.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })) }
      : {},
    content: stableHashContent(message.content),
  }));
}

export function messageDigestsOf(messages) {
  return (messages ?? []).map(messageDigest);
}

export function hashMessages(messages) {
  return hashDigests(messageDigestsOf(messages));
}

export function hashDigests(digests) {
  return digest(digests.join("\n"));
}

// 只核对上一轮可见答复和工具调用。兼容纯文本与分段文本，不纳入推理、时间等附加字段。
export function replyDigest(message) {
  if (message?.role !== "assistant") return "";
  const content = textOfContent(message.content ?? "");
  if (!content.trim() && !message.toolCalls?.length) return "";
  return messageDigest({ role: "assistant", content, toolCalls: message.toolCalls });
}

// 定位前缀首个不一致位置，只返回下标与角色，不返回消息内容（避免敏感文本进日志）。
export function findPrefixMismatch(messages, previousDigests, count, digests) {
  if (!Array.isArray(previousDigests))
    return null;
  const limit = Math.max(0, Number(count) || 0);
  const current = digests ? digests.slice(0, limit) : messageDigestsOf((messages ?? []).slice(0, limit));
  const common = Math.min(current.length, previousDigests.length);
  for (let index = 0; index < common; index += 1) {
    if (current[index] !== previousDigests[index])
      return { index, role: String(messages[index]?.role ?? "") };
  }
  if (current.length !== previousDigests.length)
    return { index: common, role: "length" };
  return null;
}

// DSH 在下一轮撤下旧记忆，改在新问题之后附当前快照。只识别独立的单段文本。
export function isRuntimeMemory(message) {
  if (message?.role !== "user" || message.name || message.toolCallId || message.toolCalls?.length) return false;
  const content = message.content;
  if (typeof content !== "string" && !(Array.isArray(content) && content.length === 1
      && ["text", "input_text"].includes(content[0]?.type))) return false;
  return /^MNEMON RUNTIME MEMORY SNAPSHOT\r?\nEntry annotations default to importance=[^\r\n]{1,256}Current instructions win\. For old_text\/oldText, use entry content only\.\r?\n\r?\nUSER\.md \(user profile\)\r?\n/u.test(textOfContent(content));
}

export function memoryPrefix(messages, digests, end, skip) {
  const prefix = [];
  for (let i = 0; i < end; i++) {
    if (i === skip || digests[i] === "system") continue;
    const failed = messages[i].role === "tool" && messages[i].isError === true;
    prefix.push(failed ? "error-" + digests[i] : digests[i]);
  }
  return hashDigests(prefix);
}

// 声明会话也需要在重启后区分系统消息移位与非系统历史变化。复用已算出的摘要，
// 只保留固定大小的前缀信息，不把逐条摘要列表写入快照。
export function sentHistoryOf(messages, digests, clientRoot, verifiedMemory) {
  const history = [];
  let turnStart = -1;
  let memoryIndex = -1;
  let previousRole;
  for (let i = 0; i < digests.length; i++) {
    if (digests[i] === "system") continue;
    const role = messages[i].role;
    if (isRuntimeMemory(messages[i]))
      memoryIndex = memoryIndex === -1 && (previousRole === "user" || i === verifiedMemory) ? i : -2;
    if (role === "user" && previousRole !== "user") turnStart = history.length;
    history.push(digests[i]);
    previousRole = role;
  }
  if (!history.length) return undefined;
  return {
    count: history.length, hash: hashDigests(history), first: history[0],
    ...memoryIndex >= 0 ? { withoutMemory: memoryPrefix(messages, digests, digests.length, memoryIndex) } : {},
    ...memoryIndex >= 0 && clientRoot !== undefined ? { rootHash: hashDigests([clientRoot]) } : {},
    ...turnStart > 0 ? { tailHash: hashDigests(history.slice(turnStart)) } : {},
  };
}

export function normalizedSentHistory(raw, sentCount) {
  if (validDigest(raw?.hash) && validDigest(raw.first) && Number.isSafeInteger(raw.count)
    && raw.count > 0 && raw.count <= sentCount) {
    const shiftPoint = validDigest(raw.withoutMemory) && raw.shiftPoint && normalizedPoints([raw.shiftPoint], raw.count)?.[0];
    return {
      count: raw.count, hash: raw.hash, first: raw.first,
      ...validDigest(raw.withoutMemory) ? { withoutMemory: raw.withoutMemory } : {},
      ...shiftPoint ? { shiftPoint } : {},
      ...raw.rootHash !== undefined ? { rootHash: validDigest(raw.rootHash) ? raw.rootHash : "invalid" } : {},
      ...validDigest(raw.tailHash) ? { tailHash: raw.tailHash } : {},
    };
  }
}

export function shiftedHistoryOffset(digests, prior) {
  if (!prior) return -1;
  const prefix = [];
  let offset = 0;
  for (; offset < digests.length; offset++) {
    if (digests[offset] === "system") continue;
    if (prefix.length === prior.count) break;
    prefix.push(digests[offset]);
  }
  return prefix.length === prior.count && hashDigests(prefix) === prior.hash ? offset : -1;
}

// 缩短并不能证明发生了压缩。若切片会跳过用户或工具内容，必须能核对上次输入的
// 最后一个用户回合（可带上轮回复回声）。旧快照缺乏依据时保留映射，拒绝猜测。
export function ambiguousHistoryChange(entry, messages, digests, tailStart) {
  const prior = entry.sentHistory;
  const skipped = [];
  let needsProof = false;
  let last = -1;
  for (let i = 0; i < tailStart; i++) {
    if (digests[i] === "system") continue;
    if (messages[i].role !== "assistant" || messages[i].toolCalls?.length) needsProof = true;
    skipped.push(digests[i]);
    last = i;
  }
  if (!skipped.length) return digests[tailStart] === prior?.first;
  if (!needsProof) return false;
  if (!prior?.tailHash) return true;
  if (hashDigests(skipped) === prior.tailHash) return false;
  return !entry.replyHash || replyDigest(messages[last]) !== entry.replyHash
    || hashDigests(skipped.slice(0, -1)) !== prior.tailHash;
}

// 仅记录实际核对过答复的用户回合。空数组表示从完整请求开始，缺字段表示来源不明。
const MAX_REWIND_POINTS = 16;
export function normalizedPoints(points, count) {
  if (!Array.isArray(points) || points.length > MAX_REWIND_POINTS || !count) return;
  const clean = [];
  for (const point of points) {
    if (!Number.isSafeInteger(point?.count) || point.count <= (clean.at(-1)?.count ?? 1)
      || point.count >= count || !validDigest(point.hash) || !validDigest(point.question)) return;
    clean.push({ count: point.count, hash: point.hash, question: point.question });
  }
  return clean;
}

export function normalizedToolRecovery(raw, sentCount) {
  const modern = raw && ["scope", "batchId", "ownerResponseHash", "ownerRevision", "bridgeEpoch", "state", "ownerHash", "generation"]
    .some(field => Object.hasOwn(raw, field));
  if (modern && (!["declared", "derived", "incremental"].includes(raw.scope)
    || !["offered", "settling", "partial", "cancelled", "timed_out", "interrupted"].includes(raw.state)
    || ![raw.batchId, raw.ownerResponseHash, raw.ownerHash, raw.bridgeEpoch].every(validDigest)
    || ![raw.ownerRevision, raw.generation].every(n => Number.isSafeInteger(n) && n > 0))) return;
  if (!raw || !validDigest(raw.batchHash) || !validDigest(raw.prefixHash)
    || !Number.isSafeInteger(raw.count) || raw.count <= 0 || (!modern && raw.count > 128)
    || !validDigest(raw.rootHash) || !Number.isSafeInteger(raw.sentCount) || raw.sentCount !== sentCount)
    return;
  const interrupted = raw.interrupted;
  // 首次交付可以是完整历史或派生范围，回填却可通过 previous_response_id 只带结果。
  // 只有具备批次归属证据的新核对点允许中断摘要恰好覆盖 count 条结果。
  if (interrupted != null && (!validDigest(interrupted.hash) || !Number.isSafeInteger(interrupted.count)
    || interrupted.count < raw.count + (modern ? 0 : 1) || typeof interrupted.attempted !== "boolean" || raw.timedOut !== false)) return;
  if (modern && ((raw.state === "interrupted") !== Boolean(interrupted)
    || (raw.state === "timed_out") !== (raw.timedOut === true))) return;
  return { batchHash: raw.batchHash, prefixHash: raw.prefixHash, count: raw.count, sentCount,
    rootHash: raw.rootHash, timedOut: raw.timedOut === true,
    ...modern ? {
      scope: raw.scope, batchId: raw.batchId, ownerResponseHash: raw.ownerResponseHash, ownerRevision: raw.ownerRevision,
      ownerHash: raw.ownerHash, bridgeEpoch: raw.bridgeEpoch, generation: raw.generation, state: raw.state,
    } : {},
    ...interrupted ? { interrupted: {
      count: interrupted.count, hash: interrupted.hash, attempted: interrupted.attempted,
    } } : {} };
}

// 旧点因记忆移除而失效时，将独立验证的本轮边界留在 sentHistory，下轮推进时并入历史点。
// 清除 rewindPoints（如工具结算中断）也会禁用该边界。
export function verifiedPoints(entry) {
  const points = entry.rewindPoints;
  const point = entry.sentHistory?.shiftPoint;
  if (!points || !point || point.count <= (points.at(-1)?.count ?? 1)) return points;
  return [...points, point].slice(-MAX_REWIND_POINTS);
}

export function shiftedRewindPoints(entry, messages, digests, turn) {
  const prior = entry.sentHistory;
  const echo = turn?.echo;
  if (!prior?.withoutMemory || !Number.isSafeInteger(echo) || !entry.replyHash
    || messages[echo]?.toolCalls?.length || replyDigest(messages[echo]) !== entry.replyHash
    || memoryPrefix(messages, digests, echo) !== prior.withoutMemory) return { points: [] };
  const history = digests.slice(0, echo + 1).filter(d => d !== "system");
  // 旧记忆可能位于任意早期回合，逐点复核前缀及其后的问题，不按固定偏移猜测。
  const original = verifiedPoints(entry) ?? [];
  const points = original.filter(p => p.count < history.length
    && history[p.count] === p.question && hashDigests(history.slice(0, p.count)) === p.hash);
  if (history.length !== prior.count || history.length < 2 || turn.question <= echo
    || messages[turn.question]?.role !== "user" || !isRuntimeMemory(messages[turn.memory])) return { points };
  const shiftPoint = { count: history.length, hash: hashDigests(history), question: digests[turn.question] };
  return points.length === original.length ? { points: [...points, shiftPoint].slice(-MAX_REWIND_POINTS) }
    : { points, shiftPoint };
}

export function advanceRewindPoints(entry, messages, digests, offset, continuation) {
  if (!entry.rewindPoints || !entry.sentHistory || offset <= 0) return;
  const points = verifiedPoints(entry);
  if (continuation) return points;
  const tail = messages.slice(offset).filter(m => !isSystemRole(m.role));
  if (!entry.replyHash || replyDigest(tail[0]) !== entry.replyHash || tail[0].toolCalls?.length
      || tail.length < 2 || !tail.slice(1).every(m => m.role === "user")) return;
  const count = entry.sentHistory.count + 1;
  const history = digests.filter(d => d !== "system");
  if (count + tail.length - 1 !== history.length) return;
  return [...points, {
    count, hash: hashDigests(history.slice(0, count)), question: history[count],
  }].slice(-MAX_REWIND_POINTS);
}

// 回退必须紧跟可核对的原答复。只改系统消息、只追加快照或重放旧问题都不产生新分支。
export function rewindPointOf(entry, digests, tailStart, allowRestarted = false) {
  const points = verifiedPoints(entry);
  if (!points?.length || (entry.heldTool && !allowRestarted) || tailStart <= 0) return;
  const prefix = digests.slice(0, tailStart).filter(d => d !== "system");
  const point = points.find(p => p.count === prefix.length);
  if (point && point.question !== digests[tailStart] && point.hash === hashDigests(prefix)) return point;
}

export function validDigest(value) {
  return typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);
}
