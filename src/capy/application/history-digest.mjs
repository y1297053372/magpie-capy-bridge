import { createHash } from "node:crypto";
import { textOfContent } from "../domain/chat.mjs";
import { classifyContextMessage, isImagePlaceholderText, isRuntimeMemoryMessage, toolImageEchoCallId } from "../adapters/compat/client-messages.mjs";
import { isSystemRole, isToolImageEcho, isUserPrompt, turnFactsOf } from "./turn-projection.mjs";

export { isSystemRole } from "./turn-projection.mjs";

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
function stableHashContent(content, role) {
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
    if (role === "user" && !part.attachmentDigest && isImagePlaceholderText(text))
      continue;
    parts.push({ type: "text", text, ...part.attachmentDigest ? { attachmentDigest: part.attachmentDigest } : {} });
  }
  return parts;
}
function canonicalJsonValue(value) {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalJsonValue(value[key]);
    return out;
  }
  return value;
}

// Anthropic / Go 等网关与客户端常将工具实参解析为对象再按字典序重新序列化。
// 仅规范化有效 JSON 对象的键顺序，任何键名或值的改动仍会改变摘要。
function canonicalToolArguments(raw) {
  if (typeof raw !== "string") return raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return JSON.stringify(canonicalJsonValue(parsed));
  } catch {}
  return raw;
}

function messageDigest(message) {
  if (!message || isSystemRole(message.role))
    return "system";
  const context = message.source && classifyContextMessage(message);
  const echoId = message.role === "user" && Array.isArray(message.content) && toolImageEchoCallId(message.content[0]?.text);
  return digest(JSON.stringify({
    role: message.role,
    ...context ? { context } : {},
    ...echoId ? { echoId } : {},
    ...message.toolCallId ? { toolCallId: message.toolCallId } : {},
    ...message.name ? { name: message.name } : {},
    ...Array.isArray(message.toolCalls) && message.toolCalls.length > 0
      ? { toolCalls: message.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: canonicalToolArguments(call.arguments) })) }
      : {},
    ...message.role === "tool" && typeof message.isError === "boolean" ? { isError: message.isError } : {},
    ...message.role === "tool" && message.error && typeof message.error === "object"
      ? { error: { code: message.error.code, name: message.error.name } } : {},
    content: stableHashContent(message.content, message.role),
  }));
}

export function messageDigestsOf(messages) {
  return (messages ?? []).map(messageDigest);
}

// 请求级选择不属于消息正文。只在本次请求的摘要数组上携带非默认选择的指纹，
// 不改变逐条摘要、工具核对点或旧版压缩票据的序列化格式。
export function withToolChoice(digests, choice) {
  if (choice == null || choice === "auto") return digests;
  const copy = digests.slice();
  Object.defineProperty(copy, "toolChoiceHash", { value: digest(JSON.stringify(choice)) });
  return copy;
}

function bounded(value, limit = 256) {
  return typeof value === "string" && value.length > 0 && value.length <= limit ? value : undefined;
}

function mediaPartsOf(message, index) {
  const media = [];
  if (isToolImageEcho(message)) media.push({ index, role: message.role, kind: "tool_image_echo" });
  if (!Array.isArray(message?.content)) return media;
  for (const [partIndex, part] of message.content.entries()) {
    if (!part || typeof part !== "object") continue;
    const type = typeof part.type === "string" ? part.type : "";
    if (!["image_url", "input_image", "image", "file", "input_file"].includes(type)) continue;
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url ?? part.url;
    const file = type === "file" || type === "input_file";
    const source = file ? url ?? part.file_data ?? part.data : url;
    const sourceKind = typeof source === "string" ? (source.startsWith("data:") ? "data" : "url") : undefined;
    media.push({
      index, partIndex, role: message.role, type,
      ...bounded(message.toolCallId) ? { callId: message.toolCallId } : {},
      ...bounded(part.mediaType ?? part.media_type) ? { mediaType: part.mediaType ?? part.media_type } : {},
      ...bounded(part.name ?? part.filename) ? { name: part.name ?? part.filename } : {},
      ...bounded(part.attachmentDigest, 128) ? { attachmentDigest: part.attachmentDigest } : {},
      ...sourceKind ? { sourceKind } : {},
      ...sourceKind && (file || sourceKind === "url") ? { sourceHash: digest(source) } : {},
    });
  }
  return media;
}

function contextSourceOf(message) {
  const source = message?.source;
  if (!source || typeof source !== "object") return {};
  const version = bounded(source.version, 64)
    ?? (Number.isSafeInteger(source.version) ? String(source.version) : undefined);
  return {
    ...bounded(source.kind, 128) ? { sourceKind: source.kind } : {},
    ...version ? { version } : {},
    ...typeof source.replaces === "boolean" ? { replaces: source.replaces } : {},
    ...typeof source.replaced === "boolean" ? { replaced: source.replaced } : {},
  };
}

// 核心投影保留真实用户内容、助手调用和工具结果。上下文投影只保留可核对的结构元数据，
// 媒体投影保留原始下标和归属，但不把图片或文件载荷写入摘要。
export function historyProjectionOf(messages, digests = messageDigestsOf(messages), facts) {
  const input = turnFactsOf(messages, facts);
  const core = [];
  const context = [];
  const media = [];
  for (let index = 0; index < digests.length; index += 1) {
    const message = messages[index] ?? {};
    const { kind, role } = input[index];
    const parts = mediaPartsOf(message, index);
    for (const part of parts) media.push(part);
    const source = contextSourceOf(message);
    const echoId = kind === "tool_image_echo" && toolImageEchoCallId(message.content?.[0]?.text);
    if (kind !== "core" && !echoId) {
      const signature = { index, role, kind, ...source };
      context.push({ ...signature, digest: digest(JSON.stringify(signature)) });
    } else {
      // 内联图片与预算占位可互换。文件、远程来源和显式调用编号仍须逐项核对。
      const mediaSignature = parts.filter(part => part.attachmentDigest || part.sourceKind === "url"
        || part.type === "file" || part.type === "input_file").map(({ index: _index, ...part }) => part);
      const value = mediaSignature.length
        ? digest(JSON.stringify({ message: digests[index], media: mediaSignature }))
        : digests[index];
      core.push({ index, digest: value });
    }
  }
  return { version: 1, core, context, media };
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
  return isRuntimeMemoryMessage(message);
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

// 跳过系统消息后，只取开头连续 user 段中的真实提问块。记录指纹与能否开分支分开判断，
// 读取时还须核对被跳过的 user 块是否均为允许的上下文帧。
export function openingPromptOf(messages, digests, facts) {
  const input = turnFactsOf(messages, facts);
  const prompts = [];
  const skipped = [];
  for (let i = 0; i < digests.length; i++) {
    if (digests[i] === "system") continue;
    if (input[i].role !== "user") break;
    if (input[i].active) prompts.push(digests[i]);
    else skipped.push(i);
  }
  return { digest: prompts.length > 1 ? hashDigests(prompts) : prompts[0], count: prompts.length, skipped };
}

// 声明会话也需要在重启后区分系统消息移位与非系统历史变化。复用已算出的摘要，
// 只保留固定大小的前缀信息，不把逐条摘要列表写入快照。
export function sentHistoryOf(messages, digests, clientRoot, verifiedMemory, facts) {
  const input = turnFactsOf(messages, facts);
  const history = [];
  let turnStart = -1;
  let memoryIndex = -1;
  let memoryCount = 0;
  let canRemoveMemory = false;
  let previousRole;
  for (let i = 0; i < digests.length; i++) {
    if (digests[i] === "system") continue;
    const { role, memory } = input[i];
    if (memory) {
      memoryCount++;
      memoryIndex = memoryCount === 1 ? i : -1;
      canRemoveMemory = memoryCount === 1 && (previousRole === "user" || i === verifiedMemory);
    }
    if (role === "user" && previousRole !== "user") turnStart = history.length;
    history.push(digests[i]);
    previousRole = role;
  }
  if (!history.length) return undefined;
  const projection = historyProjectionOf(messages, digests, input);
  const core = projection.core.map(item => item.digest);
  const context = projection.context.map(item => item.digest);
  const memoryCoreOffset = memoryIndex >= 0
    ? projection.core.filter(item => item.index < memoryIndex).length : undefined;
  const media = projection.media;
  const { digest: promptDigest } = openingPromptOf(messages, digests, input);
  return {
    count: history.length, hash: hashDigests(history), first: history[0],
    ...promptDigest ? { firstPrompt: promptDigest } : {},
    coreCount: core.length, coreHash: hashDigests(core), ...core[0] ? { coreFirst: core[0] } : {},
    contextCount: context.length, contextHash: hashDigests(context),
    mediaCount: media.length, mediaHash: hashDigests(media.map(item => JSON.stringify(item))),
    ...digests.toolChoiceHash ? { toolChoiceHash: digests.toolChoiceHash } : {},
    ...memoryCount ? { memoryCount } : {},
    ...memoryCoreOffset !== undefined ? { memoryCoreOffset } : {},
    ...canRemoveMemory ? { withoutMemory: memoryPrefix(messages, digests, digests.length, memoryIndex) } : {},
    ...clientRoot !== undefined ? { rootHash: hashDigests([clientRoot]) } : {},
    ...turnStart > 0 ? { tailHash: hashDigests(history.slice(turnStart)) } : {},
  };
}

export function normalizedSentHistory(raw, sentCount) {
  if (validDigest(raw?.hash) && validDigest(raw.first) && Number.isSafeInteger(raw.count)
    && raw.count > 0 && raw.count <= sentCount) {
    const shiftPoint = validDigest(raw.withoutMemory) && raw.shiftPoint && normalizedPoints([raw.shiftPoint], raw.count)?.[0];
    const hasCore = validDigest(raw.coreHash) && validDigest(raw.coreFirst)
      && Number.isSafeInteger(raw.coreCount) && raw.coreCount > 0 && raw.coreCount <= raw.count;
    const hasContext = hasCore && validDigest(raw.contextHash) && raw.contextCount === sentCount - raw.coreCount;
    const hasMedia = validDigest(raw.mediaHash) && Number.isSafeInteger(raw.mediaCount) && raw.mediaCount >= 0;
    const hasMemoryPlacement = hasCore && raw.memoryCount === 1
      && Number.isSafeInteger(raw.memoryCoreOffset) && raw.memoryCoreOffset >= 0 && raw.memoryCoreOffset <= raw.coreCount;
    return {
      count: raw.count, hash: raw.hash, first: raw.first,
      ...validDigest(raw.firstPrompt) ? { firstPrompt: raw.firstPrompt } : {},
      ...hasCore ? { coreCount: raw.coreCount, coreHash: raw.coreHash, coreFirst: raw.coreFirst } : {},
      ...hasContext ? { contextCount: raw.contextCount, contextHash: raw.contextHash } : {},
      ...hasMedia ? { mediaCount: raw.mediaCount, mediaHash: raw.mediaHash } : {},
      ...raw.toolChoiceHash !== undefined ? { toolChoiceHash: validDigest(raw.toolChoiceHash) ? raw.toolChoiceHash : "invalid" } : {},
      ...hasMemoryPlacement ? { memoryCoreOffset: raw.memoryCoreOffset, memoryCount: 1 } : {},
      ...Number.isSafeInteger(raw.memoryCount) && raw.memoryCount > 1 && raw.memoryCount <= raw.count
        ? { memoryCount: raw.memoryCount } : {},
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
  if (!prior || !Number.isSafeInteger(echo) || !entry.replyHash
    || messages[echo]?.toolCalls?.length || replyDigest(messages[echo]) !== entry.replyHash) return { points: [] };
  const legacy = prior.withoutMemory && memoryPrefix(messages, digests, echo) === prior.withoutMemory;
  if (!legacy) {
    if (!turn.projected || !entry.rewindPoints || !prior.coreHash) return { points: [] };
    const { core } = historyProjectionOf(messages, digests);
    if (core[prior.coreCount]?.index !== echo || core[prior.coreCount + 1]?.index !== turn.question
      || hashDigests(core.slice(0, prior.coreCount).map(item => item.digest)) !== prior.coreHash)
      return { points: [] };
  }
  const history = digests.slice(0, echo + 1).filter(d => d !== "system");
  // 旧记忆可能位于任意早期回合，逐点复核前缀及其后的问题，不按固定偏移猜测。
  const original = verifiedPoints(entry) ?? [];
  const points = original.filter(p => p.count < history.length
    && history[p.count] === p.question && hashDigests(history.slice(0, p.count)) === p.hash);
  if (history.length < 2 || turn.question <= echo || !isUserPrompt(messages[turn.question])
    || (legacy && (history.length !== prior.count || !isRuntimeMemory(messages[turn.memory])))) return { points };
  const shiftPoint = { count: history.length, hash: hashDigests(history), question: digests[turn.question] };
  return !legacy || points.length === original.length ? { points: [...points, shiftPoint].slice(-MAX_REWIND_POINTS) }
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
