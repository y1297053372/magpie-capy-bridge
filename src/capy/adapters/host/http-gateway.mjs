// Magpie 的 HTTP 适配层。插件实例提供共享依赖，流、取消和用量状态按请求创建。
import fs from "node:fs"
import path from "node:path"
import { sessionOfAuth } from "./magpie-auth.mjs"
import {
  extractClientCapabilities, extractClientWorkDirFromMessages, parseRequestSessionIdentity, requestHeaderOf,
  resolveConversationIdentity as resolveClientConversationIdentity,
} from "../compat/client-identity.mjs"
import { estimateTokens, estimateTokensOfMessages } from "../platform/token-estimate.mjs"
import { collectAttachments } from "../../application/attachments.mjs"
import { withFreshJwt } from "../../application/session-jwt.mjs"
import { sameExecutor } from "../../application/response-lineage.mjs"
import { sealToolCalls } from "../../application/turn-finalize.mjs"
import { latestToolReturn } from "../../application/tool-recovery.mjs"
import { refreshReturnSnapshot } from "../../application/turn-reuse.mjs"
import { buildTurnInput, hasSyntheticToolResultInFacts } from "../../application/turn-projection.mjs"
import { applyResponseOptions, parseResponseOptions, responseFormatDirective } from "../../application/request-options.mjs"
import { guardRegionRefusalStream } from "../../application/response-guards.mjs"
import { learnToolLimits } from "../../application/tool-limits.mjs"
import { restoreToolOutputFields } from "../../application/tool-mapping.mjs"
import { HISTORY_TRUNCATION_PREFIX, sanitizeMessageUserMessages, sanitizeMessageUserStream, sniffToolStream } from "../../application/tool-sniff.mjs"
import { validateToolTrackCalls } from "../../application/legacy-tool-envelope.mjs"
import { accountKey } from "../../domain/account.mjs"
import { contextUsageSample } from "../../domain/context-usage.mjs"
import { CapyError, unconfirmedToolResult } from "../../domain/errors.mjs"
import { reasoningModeOf, resolveModelId } from "../../domain/model.mjs"
import {
  encodeChatStream, encodeCompletion, encodeErrorResponse, encodeModelList, encodeToolCallCompletion, outputCalls, parseChatRequest,
} from "../../protocol/openai.mjs"
import { encodeResponsesCompletion, encodeResponsesStream, parseResponsesRequest } from "../../protocol/responses.mjs"

export { extractClientCapabilities }

// Magpie 的 readline 已在读取 stdin。这里只观察结束，不读取输入或改变流动状态。
const hostInputs = new WeakMap()
export function watchHostInput(input, conversations, onRetire = () => conversations.retireHost()) {
  if (!input?.on || !input.off || input.isTTY) return () => {}
  const retire = () => {
    try { onRetire() } catch {}
  }
  if (input.readableEnded || input.closed) {
    retire()
    return () => {}
  }
  let group = hostInputs.get(input)
  if (!group) {
    const subscribers = new Set()
    const detach = () => {
      input.off("end", finish)
      input.off("close", finish)
      hostInputs.delete(input)
    }
    const finish = () => {
      detach()
      for (const notify of subscribers) notify()
      subscribers.clear()
    }
    group = { subscribers, detach }
    hostInputs.set(input, group)
    input.on("end", finish)
    input.on("close", finish)
  }
  group.subscribers.add(retire)
  return () => {
    if (group.subscribers.delete(retire) && !group.subscribers.size) group.detach()
  }
}

// 统一宿主生命周期控制：
// - retireHost()（stdin EOF 热重载窗口）：只停止新预热与延迟清理定时器并通知会话注册表进入排空，
//   绝不提前关闭 store / device / compactionBridge，确保在途长流和尾部工具交付正常收尾。
// - dispose()（宿主显式卸载）：幂等收敛，按序停止监听、中止预热、清空定时器、落盘关闭标记并释放资源。
export class RuntimeLifecycle {
  prewarmAbort
  conversations
  conversationStore
  device
  closeCompactionBridge
  cleanupOwnedJam
  logger
  cleanupDelayMs
  stopWatching
  timers = new Set()
  disposed = false
  retired = false
  disposePromise

  constructor({
    prewarmAbort,
    conversations,
    conversationStore,
    device,
    closeCompactionBridge,
    cleanupOwnedJam,
    cleanupDelayMs = 15_000,
    logger,
  } = {}) {
    this.prewarmAbort = prewarmAbort
    this.conversations = conversations
    this.conversationStore = conversationStore
    this.device = device
    this.closeCompactionBridge = closeCompactionBridge
    this.cleanupOwnedJam = cleanupOwnedJam
    this.cleanupDelayMs = cleanupDelayMs
    this.logger = logger
  }

  setStopWatching(stop) {
    if (this.disposed || this.retired) {
      try { stop?.() } catch {}
      return
    }
    this.stopWatching = typeof stop === "function" ? stop : undefined
  }

  scheduleOwnedJamCleanup(entry) {
    const jamId = entry?.jamId
    const orgId = entry?.orgId
    if (this.disposed || this.retired || !jamId || !orgId || !entry.accountKey || entry.heldTool || entry.needsProbe)
      return false
    const owner = { jamId, orgId, accountKey: entry.accountKey }
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      if (this.disposed || this.retired) return
      void Promise.resolve(this.cleanupOwnedJam?.(owner)).catch(() => {})
    }, this.cleanupDelayMs)
    this.timers.add(timer)
    timer.unref?.()
    return true
  }

  #stopBackgroundWork() {
    const stop = this.stopWatching
    this.stopWatching = undefined
    try { stop?.() } catch {}
    try { this.prewarmAbort?.abort() } catch {}
    for (const timer of this.timers)
      clearTimeout(timer)
    this.timers.clear()
  }

  retireHost() {
    if (this.retired || this.disposed) return
    this.retired = true
    this.#stopBackgroundWork()
    try { this.conversations?.retireHost?.() } catch {}
  }

  dispose() {
    if (this.disposePromise) return this.disposePromise
    this.disposePromise = this.shutdown()
    return this.disposePromise
  }

  async shutdown() {
    this.disposed = true
    this.#stopBackgroundWork()
    try { this.conversations?.markHeldToolsDisposed?.() } catch {}
    try { await this.closeCompactionBridge?.() } catch {
      this.logger?.warn?.("compaction_bridge_close_failed")
    }
    try { await this.conversationStore?.close?.() } catch {}
    try { await this.device?.close?.() } catch {}
  }
}

// DSH 每轮都会重发完整历史（含 read_image 回传的 base64 图片），2MiB 会误杀正常长会话。
// 默认放宽到 64MiB，可用 MAGPIE_CAPY_MAX_REQUEST_MB 调整；超限仍快速 413。
const REQUEST_BODY_LIMIT_MB = (() => {
  const raw = Number(process.env.MAGPIE_CAPY_MAX_REQUEST_MB)
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 64
})()
const MAX_REQUEST_BODY_BYTES = REQUEST_BODY_LIMIT_MB * 1024 * 1024
const REQUEST_BODY_LIMIT_TEXT = `${REQUEST_BODY_LIMIT_MB}MB`

export async function readBodyText(input, init = {}, {
  maxBodyBytes = MAX_REQUEST_BODY_BYTES,
  limitText = maxBodyBytes === MAX_REQUEST_BODY_BYTES ? REQUEST_BODY_LIMIT_TEXT : maxBodyBytes + " 字节",
  signal = init.signal ?? (input instanceof Request ? input.signal : undefined),
} = {}) {
  const abortError = () => new DOMException("Aborted", "AbortError")
  const throwIfAborted = () => {
    if (signal?.aborted) throw abortError()
  }
  const tooLarge = () => new CapyError("invalid_request", `请求体超过 ${limitText} 上限`, { status: 413 })
  throwIfAborted()
  if (typeof init.body === "string") {
    if (Buffer.byteLength(init.body) > maxBodyBytes) throw tooLarge()
    throwIfAborted()
    return init.body
  }
  if (init.body instanceof Uint8Array) {
    if (init.body.byteLength > maxBodyBytes) throw tooLarge()
    throwIfAborted()
    return new TextDecoder("utf-8", { fatal: true }).decode(init.body)
  }
  const stream = init.body
    ? new Response(init.body).body
    : input instanceof Request
      ? input.body
      : null
  if (!stream) return ""
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  let cancelPromise
  const cancelReader = () => {
    cancelPromise ??= reader.cancel().catch(() => undefined)
    return cancelPromise
  }
  let rejectAbort
  const aborted = signal ? new Promise((_, reject) => { rejectAbort = reject }) : null
  const onAbort = () => {
    void cancelReader()
    rejectAbort?.(abortError())
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    throwIfAborted()
    for (;;) {
      const next = reader.read()
      if (aborted) next.catch(() => undefined)
      const { done, value } = await (aborted ? Promise.race([next, aborted]) : next)
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBodyBytes) {
        await cancelReader()
        throw tooLarge()
      }
      chunks.push(value)
    }
    throwIfAborted()
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    throwIfAborted()
    return new TextDecoder("utf-8", { fatal: true }).decode(merged)
  } finally {
    signal?.removeEventListener("abort", onAbort)
    void cancelPromise
    try { reader.releaseLock() } catch {}
  }
}

export async function readJsonBody(input, init, limits) {
  const text = await readBodyText(input, init, limits)
  if (!text.trim()) return {}
  return JSON.parse(text)
}

export function requestHeader(input, init, name) {
  return requestHeaderOf(input, init, name)
}

// 按来源保留所有非空声明。优先级只决定兼容字段，不授予覆盖另一执行者的权限。
export function resolveConversationIdentity(input, init, route = "") {
  return resolveClientConversationIdentity(input, init, route)
}

export function conversationOf(input, init, route = "") {
  const { conversation, identityHash, sources } = resolveConversationIdentity(input, init, route)
  // 宿主也使用此接口读取原有五个字段，原始头值不参与展开或序列化。
  return Object.defineProperties(conversation, { identityHash: { value: identityHash }, sources: { value: sources } })
}

export function decodeHeaderPath(value) {
  if (!value) return ""
  let decoded = value
  try {
    decoded = decodeURIComponent(value)
  } catch {}
  if (process.platform === "win32") {
    const match = /^\/mnt\/([a-zA-Z])\/(.*)$/u.exec(decoded)
    if (match)
      return `${match[1].toUpperCase()}:\\${match[2].replaceAll("/", "\\")}`
  }
  return decoded
}

export function isExistingDirectory(value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return false
  const text = value.trim()
  if (!path.isAbsolute(text)) return false
  try {
    return fs.statSync(text).isDirectory()
  } catch {
    return false
  }
}

// DSH 的 working-directory-context 把 `Current working directory: "<JSON路径>".` 作为
// 非 assistant 的运行时上下文快照发出，Codex CLI 则在 `<environment_context><cwd>...</cwd></environment_context>`
// 中声明工作目录（换目录时追加新快照，取最后一条）；Magpie 的 x-magpie-work-dir 正则会连
// 双引号和末尾句号一起抓走，因此以消息里的快照为优先精确源。
export function extractDshWorkDir(messages, facts) {
  return extractClientWorkDirFromMessages(messages, facts)
}

export function cleanHeaderWorkDir(raw) {
  const value = String(raw ?? "").trim()
  if (!value) return ""
  if (value.startsWith('"')) {
    const match = /^"((?:[^"\\]|\\.)*)"/u.exec(value)
    if (match) {
      try {
        const parsed = JSON.parse(match[0])
        if (typeof parsed === "string") return parsed
      } catch {}
    }
  }
  return value
}

export function existingMessageRoot(messages, facts) {
  const fromMessage = extractDshWorkDir(messages, facts)
  return isExistingDirectory(fromMessage) ? path.resolve(fromMessage.trim()) : ""
}

export function clientWorkDirOf(input, init, messages, facts) {
  const fromMessage = existingMessageRoot(messages, facts)
  if (fromMessage) return fromMessage
  const fromHeader = cleanHeaderWorkDir(decodeHeaderPath(requestHeader(input, init, "x-magpie-work-dir")))
  if (isExistingDirectory(fromHeader)) return path.resolve(fromHeader)
  if (fromHeader.endsWith(".") && isExistingDirectory(fromHeader.slice(0, -1)))
    return path.resolve(fromHeader.slice(0, -1))
  return ""
}

export async function collectOutput(events, ids) {
  let text = ""
  let reasoning = ""
  for await (const event of events) {
    if (event.type === "delta") text += event.text
    else if (event.type === "reasoning") reasoning += event.text
    else if (event.type === "final" && !text) text = event.text
    else if (event.type === "error") throw event.error
    else if (event.type === "tool" && event.calls?.length) {
      const calls = sealToolCalls(event.calls, { outputId: "gateway" }, {
        idFactory: () => `call_${ids.ulid()}`,
      })
      return { text, reasoning, calls, finishReason: "tool_calls" }
    } else if (event.type === "done") {
      return { text, reasoning, calls: [], finishReason: event.finishReason === "length" ? "length" : "stop" }
    }
  }
  throw new CapyError("upstream_unavailable", "上游流在完成前中断")
}

// 线程在开始迭代后才确定，终态时再读线程号和实时计数。两种编码器共享同一份用量。
export function createUsageEnricher({ run, session, getThreadId, promptTokens, chat, app, logger }) {
  const usageState = { promptTokens, estimateCompletionTokens: estimateTokens }
  let enriched = false
  async function enrichUsage(boundary) {
    if (enriched || (boundary !== "done" && boundary !== "tool")) return
    enriched = true
    const ru = run.realUsage ?? {}
    if (Number.isFinite(ru.completionTokens)) usageState.completionTokensOverride = ru.completionTokens
    if (Number.isFinite(ru.cachedTokens)) usageState.cachedTokens = ru.cachedTokens
    if (Number.isFinite(ru.cacheWriteTokens)) usageState.cacheWriteTokens = ru.cacheWriteTokens
    if (Number.isFinite(ru.reasoningTokens)) usageState.reasoningTokens = ru.reasoningTokens
    const after = { attempted: false, status: "skipped" }
    const jamId = getThreadId()
    if (jamId) {
      try {
        const signal = AbortSignal.any([run.signal, AbortSignal.timeout(2500)].filter(Boolean))
        after.usage = await withFreshJwt(chat, session, signal, jwt => {
          after.attempted = true
          return app.getContextUsage(jwt, session.orgId, jamId, signal, session.clientId)
        })
        after.status = Number.isFinite(after.usage?.usedTokens) ? "ok" : "missing"
      } catch { after.status = "error" }
    }
    const sample = contextUsageSample({
      estimatedInput: promptTokens, realtime: ru, before: run.contextBefore,
      after, jamId, boundary, historyKind: run.historyKind,
    })
    usageState.promptTokensOverride = sample.jamAfter ?? sample.realtimeInput ?? promptTokens
    try { logger?.event?.("context_usage_sample", sample) } catch {}
  }
  return { usageState, enrichUsage }
}

export async function* passthroughStream(events, { run, enrichUsage, usageState, responseFormat }) {
  const iterator = events?.[Symbol.asyncIterator]?.() ?? events?.[Symbol.iterator]?.()
  if (!iterator) return
  let allowNotice = !responseFormat
  let leading = ""
  try {
    for (;;) {
      const { done, value } = await iterator.next()
      if (done) return
      // 恢复模式可能在首次迭代时才确定，工具事件不能越过这道检查。
      if (run.recoveryTextOnly && value?.type === "tool")
        throw new CapyError("invalid_request", "恢复首轮只允许文字答复，未交付工具。请先核实旧操作。")
      if (value?.type === "done" || value?.type === "tool") await enrichUsage(value.type)
      if (run.signal?.aborted) throw new DOMException("Aborted", "AbortError")
      // 经过空答复、地区拒绝、工具嗅探和输出预算检查后才展示。final 已由清洗器转成 delta。
      if (allowNotice && run.historyTruncated === true && (value.type === "delta" || value.type === "tool")) {
        const decoration = decorateHistoryTruncated(value, leading, usageState, run.outputId)
        leading = decoration.leading
        if (decoration.skip) continue
        allowNotice = false
        if (decoration.prefixEvent) yield decoration.prefixEvent
        if (decoration.event) {
          yield decoration.event
          continue
        }
      }
      yield value
    }
  } finally {
    // 消费者提前关闭时也要触发 chat.stream 的 finally，释放会话锁。
    try { await iterator.return?.(undefined) } catch {}
  }
}

// 展示提示只包在首次可见正文或可编码工具之前。预算扣除记录的是提示前缀，
// 模型正文仍由 collectOutput/encodeOutput 按原始事件累计。
export function decorateHistoryTruncated(value, leading, usageState, outputId) {
  if (value?.type === "delta" && !value.text.trim())
    return { skip: true, leading: leading + value.text };
  if (value?.type === "tool") outputCalls(value.calls, outputId);
  if (usageState) usageState.displayPrefixLength = HISTORY_TRUNCATION_PREFIX.length;
  const prefix = HISTORY_TRUNCATION_PREFIX + leading;
  if (value?.type === "delta")
    return { leading, event: { ...value, text: prefix + value.text } };
  return { leading, prefixEvent: { type: "delta", text: prefix } };
}

async function* prependEvent(first, iterator) {
  try {
    yield first
    for (;;) {
      const step = await iterator.next()
      if (step.done) return
      yield step.value
    }
  } finally {
    try { await iterator.return?.(undefined) } catch {}
  }
}

async function* legacyEnvelopeOutput(events, run) {
  const iterator = events?.[Symbol.asyncIterator]?.()
  if (!iterator) {
    yield* events
    return
  }
  const first = await iterator.next()
  if (first.done) return
  const strategy = run.toolTrackStrategy
  const enabled = strategy?.mode === "legacy" && strategy.acceptTextEnvelope
    && strategy.allowNewCalls && !run.recoveryTextOnly
  if (!enabled) {
    yield* prependEvent(first.value, iterator)
    return
  }
  const source = prependEvent(first.value, iterator)
  for await (const event of sniffToolStream(source, strategy.allowedNames, undefined, () => {
    if (!run.recoveryTextOnly) run.toolCallDetected = true
  })) {
    if (event?.type !== "tool") {
      yield event
      continue
    }
    const error = validateToolTrackCalls(strategy, event.calls, { recoveryTextOnly: run.recoveryTextOnly })
    if (error) {
      yield { type: "error", error }
      return
    }
    yield { ...event, calls: sealToolCalls(event.calls, run) }
  }
}

function outputEvents(events, request, run, responseOptions, deps) {
  let stream = guardRegionRefusalStream(sanitizeMessageUserStream(events))
  // 只有旧信封策略在首次取流时确认后才装配嗅探器。主轨和恢复模式从未进入此分支。
  stream = legacyEnvelopeOutput(stream, run)
  return applyResponseOptions(stream, responseOptions)
}

async function encodeOutput(events, meta, usageState, { isResponses, stream, onCancel, ids }) {
  if (stream) {
    const encode = isResponses ? encodeResponsesStream : encodeChatStream
    return encode(events, meta, usageState, onCancel)
  }
  const output = await collectOutput(events, ids)
  const toolText = output.calls.map(call => `${call.name}${call.arguments}`).join("")
  const modelText = output.text.slice(usageState.displayPrefixLength ?? 0)
  const usage = {
    ...usageState,
    completionTokens: usageState.completionTokensOverride
      ?? (estimateTokens(modelText + toolText) + (isResponses ? estimateTokens(output.reasoning) : 0)),
  }
  if (isResponses)
    return encodeResponsesCompletion({ id: meta.id, model: meta.model, createdAt: meta.created, ...output, usage })
  if (output.calls.length)
    return encodeToolCallCompletion(meta.id, meta.model, meta.created, output.calls, usage, output.text, output.reasoning)
  return encodeCompletion(meta.id, meta.model, meta.created, output.text, usage, output.reasoning, output.finishReason)
}

// 复用边界由持锁的会话层决定。按原始消息下标延迟选择，允许发送时才补传前缀。
function bindUploads(prepared, uploadAttachments, session, signal, facts) {
  return async (start, end = Infinity, indexes) => {
    const selected = prepared.attachments.filter(a => a.messageIndex >= start && a.messageIndex < end
      && (!indexes || indexes.has(a.messageIndex)) && !facts[a.messageIndex].passive)
    if (!selected.length) return []
    const entries = await uploadAttachments(session, await prepared.materialize(selected, signal), signal)
    return entries.map(entry => entry.file)
  }
}

function previousResponse(conversations, responseId, incoming, session, conversation, stream) {
  const entry = conversations.getResponse(responseId, { accountKey: accountKey(session), orgId: session.orgId })
  if (entry && (!conversations.isCurrentResponse || conversations.isCurrentResponse(responseId, entry, conversation))) return entry
  // 同一执行者的流式旧回填按已有 SSE 协议交付失败终态，生成器在取锁前拒绝。
  if (entry && stream && sameExecutor(entry, conversation) && incoming) return entry
  if (entry) {
    const reason = "previous_response_id 已落后、归属不符或缺少版本证据，请去掉引用并重发完整对话历史。"
    if (incoming) throw unconfirmedToolResult(reason)
    throw new CapyError("invalid_request", reason)
  }
  if (incoming)
    throw unconfirmedToolResult("previous_response_id 不存在或已过期。")
  throw new CapyError("invalid_request", "previous_response_id 不存在或已过期")
}

function responseConversationDeclared(body) {
  return parseRequestSessionIdentity(body).explicit
}

async function handleCompletion(deps, { session, input, init, route, signal, isResponses, body }) {
  const { chat, app, ids, clock, logger, minimalGate, configuredVariant, loadCatalogFor, uploadAttachments } = deps
  const request = isResponses ? parseResponsesRequest(body) : parseChatRequest(body)
  restoreToolOutputFields(request.tools, body.tools)
  const clientCapabilities = extractClientCapabilities(body, input, init)
  if (clientCapabilities) request.clientCapabilities = clientCapabilities
  const responseOptions = parseResponseOptions(body, { responses: isResponses, logger })
  const explicitResponseConversation = isResponses && responseConversationDeclared(body)
  const directive = responseFormatDirective(responseOptions.responseFormat)
  if (directive) request.responseDirective = directive
  const cleaned = sanitizeMessageUserMessages(request.messages)
  const prepared = await collectAttachments(cleaned, {
    defer: true,
    fetchImpl: deps.fetchImpl,
    directFetch: deps.attachmentFetch,
    ...(signal ? { signal } : {}),
  })
  const { messages } = prepared
  const turnInput = buildTurnInput(messages)
  if ((body.previous_response_id || explicitResponseConversation) && hasSyntheticToolResultInFacts(turnInput))
    throw unconfirmedToolResult("侧边对话不能借用原会话的响应引用或增量输入。")
  const workDir = decodeHeaderPath(requestHeader(input, init, "x-magpie-work-dir"))
  const clientWorkDir = clientWorkDirOf(input, init, messages, turnInput)
  const promptTokens = estimateTokensOfMessages(cleaned)
  const { models } = await loadCatalogFor(session, signal)
  const modelId = resolveModelId(request.model, models)
  const model = models.find(item => item.id === modelId)
  const reasoningMode = reasoningModeOf(request, model)
  const conversation = conversationOf(input, init, route)
  if (request.conversationId && (!isResponses || explicitResponseConversation)) conversation.conversationId = request.conversationId
  const responseId = isResponses ? `resp_${ids.ulid()}` : `chatcmpl-${ids.ulid()}`
  // 摘要先认领一次。即使正文恰好是工具 JSON，也不能转成客户端工具，或查找主线程引用。
  const compaction = deps.compactionBridge && chat.prepareCompaction(conversation, modelId, messages)
  let previousEntry
  if (!compaction?.summary && isResponses && request.previousResponseId) {
    const incoming = latestToolReturn(messages, undefined, turnInput)
    if (incoming && chat.options?.conversations) await refreshReturnSnapshot(chat, {
      account: accountKey(session), session, request: { ...request, messages },
      run: { conversation, clientWorkDir, signal, turnInput }, incoming, modelId,
    })
    previousEntry = previousResponse(deps.conversations, request.previousResponseId, incoming, session, conversation, request.stream)
  }

  // SSE 返回后仍可取消。只唤醒当前请求，由持有线程的生成器统一中断。
  const readerAbort = new AbortController()
  const runSignal = signal ? AbortSignal.any([signal, readerAbort.signal]) : readerAbort.signal
  const key = accountKey(session)
  const inherited = turnInput.findLastIndex(({ toolRelation }) => toolRelation?.kind === "result" && toolRelation.synthetic !== "none")
  const toolLimits = learnToolLimits(inherited < 0 ? request.messages : request.messages.slice(inherited + 1))
  if (toolLimits.size > 0) logger.event("tool_limits_learned", { limits: [...toolLimits] })
  let activeThreadId = ""
  const run = {
    signal: runSignal,
    modelId,
    turnInput,
    ...(reasoningMode ? { reasoningMode } : {}),
    ...(prepared.attachments.length ? {
      uploadFiles: bindUploads(prepared, uploadAttachments, session, runSignal, turnInput),
    } : {}),
    ...(workDir ? { workDir } : {}),
    ...(clientWorkDir ? { clientWorkDir, verifiedRoot: existingMessageRoot } : {}),
    currentClientRoot: () => isExistingDirectory(clientWorkDir) ? clientWorkDir : "",
    ...(model?.ads === true ? { adsModel: true } : {}),
    conversation, outputId: responseId, toolLimits, emptyFrameworkFile: deps.emptyFrameworkFile,
    ...(previousEntry ? { reuseEntry: previousEntry } : {}),
    ...(body.previous_response_id ? { hasPreviousResponseId: true } : {}),
    ...(isResponses && (explicitResponseConversation || request.previousResponseId) ? { deltaInput: true } : {}),
    ...(compaction ? { compaction } : {}),
    ...(!compaction?.summary && isResponses && request.store !== false ? { responseId } : {}),
    onThread: thread => {
      activeThreadId = thread.id
      // 已选定线程，不再需要为缺失回退保留解码后的附件。
      prepared.attachments.length = 0
    },
    onVariantFallback: () => { minimalGate.markUnsupported(key) },
    ...(configuredVariant === "minimal" && !minimalGate.isUnsupported(key) ? { promptVariant: "minimal" } : {}),
  }
  const chatRequest = { ...request, messages, ...(compaction?.summary ? { tools: [] } : {}) }
  const events = request.stream && run.uploadFiles
    ? await chat.openAttachmentStream(session, chatRequest, run)
    : chat.stream(session, chatRequest, run)
  const meta = {
    id: responseId,
    model: modelId,
    created: Math.floor(clock.now() / 1000),
  }
  const { usageState, enrichUsage } = createUsageEnricher({
    run, session, getThreadId: () => activeThreadId, promptTokens, chat, app, logger,
  })
  const stream = outputEvents(events, chatRequest, run, responseOptions, deps)
  return encodeOutput(passthroughStream(stream, { run, enrichUsage, usageState, responseFormat: responseOptions.responseFormat }), meta, usageState, {
    isResponses, stream: request.stream, onCancel: () => readerAbort.abort(), ids,
  })
}

export function createGatewayFetch(deps) {
  const { getAuth, modelsFor, providerId, maxBodyBytes, limitText } = deps
  return async function fetch(input, init = {}) {
    try {
      const fresh = await getAuth()
      const session = sessionOfAuth(fresh)
      const request = input instanceof Request ? input : null
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : request?.url ?? ""
      const method = String(init.method ?? request?.method ?? "GET").toUpperCase()
      const route = url.split("?")[0] ?? ""
      const signal = init.signal ?? request?.signal ?? undefined

      if (method === "GET" && /\/models$/u.test(route)) {
        const models = await modelsFor(session)
        return encodeModelList(Object.values(models).map(({ id, name }) => ({ id, name })), providerId)
      }
      const isResponses = /\/responses$/u.test(route)
      if (!/\/chat\/completions$/u.test(route) && !isResponses)
        throw new CapyError("not_implemented", `该端点没有实现：${method} ${url}`)
      if (method !== "POST")
        throw new CapyError("invalid_request", `${isResponses ? "responses" : "chat/completions"} 只支持 POST`, { status: 405 })

      let body
      try {
        body = await readJsonBody(input, init, { maxBodyBytes, limitText, signal })
      } catch (error) {
        if (error?.name === "AbortError") throw error
        if (error instanceof CapyError) throw error
        throw new CapyError("invalid_request", "请求体不是合法 JSON")
      }
      return await handleCompletion(deps, { session, input, init, route, signal, isResponses, body })
    } catch (error) {
      return encodeErrorResponse(error)
    }
  }
}
