// Magpie 的 HTTP 适配层。插件实例提供共享依赖，流、取消和用量状态按请求创建。
import fs from "node:fs"
import path from "node:path"
import { sessionOfAuth } from "./magpie-auth.mjs"
import { estimateTokens, estimateTokensOfMessages } from "../platform/token-estimate.mjs"
import { collectAttachments } from "../../application/attachments.mjs"
import { withFreshJwt } from "../../application/session-jwt.mjs"
import { sameExecutor } from "../../application/response-lineage.mjs"
import { digest } from "../../application/history-digest.mjs"
import { latestToolReturn } from "../../application/tool-recovery.mjs"
import { isSyntheticToolResult } from "../../application/sidechat-fork.mjs"
import { isPassiveUser } from "../../application/turn-projection.mjs"
import { redirectFrameworkReadStream } from "../../application/framework-reads.mjs"
import { applyResponseOptions, parseResponseOptions, responseFormatDirective } from "../../application/request-options.mjs"
import { guardRegionRefusalStream } from "../../application/response-guards.mjs"
import { clampToolCallStream, learnToolLimits } from "../../application/tool-limits.mjs"
import { sanitizeMessageUserMessages, sanitizeMessageUserStream, sniffToolStream } from "../../application/tool-sniff.mjs"
import { accountKey } from "../../domain/account.mjs"
import { textOfContent } from "../../domain/chat.mjs"
import { contextUsageSample } from "../../domain/context-usage.mjs"
import { CapyError, unconfirmedToolResult } from "../../domain/errors.mjs"
import { reasoningModeOf, resolveModelId } from "../../domain/model.mjs"
import {
  encodeChatStream, encodeCompletion, encodeErrorResponse, encodeModelList, encodeToolCallCompletion, parseChatRequest,
} from "../../protocol/openai.mjs"
import { encodeResponsesCompletion, encodeResponsesStream, parseResponsesRequest } from "../../protocol/responses.mjs"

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
  const wanted = name.toLowerCase()
  const fromInit = init?.headers
  if (fromInit instanceof Headers) {
    const value = fromInit.get(name)
    if (value) return value
  } else if (Array.isArray(fromInit)) {
    for (const pair of fromInit) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === wanted && pair[1] !== undefined && pair[1] !== null)
        return String(pair[1])
    }
  } else if (fromInit && typeof fromInit === "object") {
    for (const [key, value] of Object.entries(fromInit)) {
      if (key.toLowerCase() === wanted && value !== undefined && value !== null)
        return String(value)
    }
  }
  if (input instanceof Request)
    return input.headers.get(name) ?? ""
  return ""
}

// 按来源保留所有非空声明。优先级只决定兼容字段，不授予覆盖另一执行者的权限。
export function resolveConversationIdentity(input, init, route = "") {
  const header = name => requestHeader(input, init, name).trim()
  const clientFingerprint = `${route}|${header("originator")}|${header("user-agent")}`
  const sources = []
  function collect(trust, role, ...names) {
    let first = ""
    for (const source of names) {
      const value = header(source)
      if (!value) continue
      sources.push({ trust, role, source, value })
      first ||= value
    }
    return first
  }
  const session = collect("host", "session", "x-magpie-session", "x-magpie-session-id")
  const worker = collect("host", "agent", "x-magpie-subagent", "x-magpie-subagent-id")
  const parent = collect("host", "parent", "x-magpie-parent-subagent", "x-magpie-parent-subagent-id")
  const ocParent = collect("native", "session", "x-opencode-parent-session-id")
  const oc = collect("native", ocParent ? "agent" : "session", "x-opencode-session-id", "x-opencode-session")
  const claude = collect("native", "session", "x-claude-code-session-id")
  const agent = collect("native", "agent", "x-claude-code-agent-id")
  const lead = collect("native", "parent", "x-claude-code-parent-agent-id")
  const generic = collect("fallback", "session", "x-magpie-conversation", "x-capy-session", "x-session-id",
    "x-session-affinity", "session-id", "session_id", "x-conversation-id", "conversation-id",
    "x-multi-turn-session-id", "x-litellm-session-id", "x-tfy-conversation-id")
  const [sessionId, subagentId, parentSubagentId] = session || worker ? [session, worker, parent]
    : ocParent || oc ? [ocParent || oc, ocParent ? oc : "", ""]
    : [claude || generic, agent, lead || parent]
  const selected = { session: sessionId, agent: subagentId, parent: parentSubagentId }
  const composite = (ocParent && !oc) || sources.some(({ role, value }) => selected[role] !== value)
  return {
    conversation: { clientFingerprint, sessionId, subagentId, parentSubagentId, declared: Boolean(sources.length) },
    sources, identityHash: composite ? digest(JSON.stringify(sources)) : "",
  }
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
export function extractDshWorkDir(messages) {
  let found = ""
  const dshRe = /(?:^|\n)\s*Current working directory:\s*("(?:[^"\\]|\\.)*")/gu
  const codexEnvRe = /<environment_context>([\s\S]{0,4096}?)<\/environment_context>/gu
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role === "assistant") continue
    const text = textOfContent(message.content)
    const hasDsh = text.includes("Current working directory:")
    const hasCodex = text.includes("<environment_context>") && text.includes("<cwd>")
    if (!hasDsh && !hasCodex) continue
    let lastIndex = -1
    if (hasDsh) {
      dshRe.lastIndex = 0
      let match
      while ((match = dshRe.exec(text)) !== null) {
        try {
          const value = JSON.parse(match[1])
          if (typeof value === "string" && value.trim() && match.index >= lastIndex) {
            found = value
            lastIndex = match.index
          }
        } catch {}
      }
    }
    if (hasCodex) {
      codexEnvRe.lastIndex = 0
      let match
      while ((match = codexEnvRe.exec(text)) !== null) {
        if (match[1].includes("<environment_context>")) continue
        const cwdMatch = /<cwd>([^\r\n<>]+)<\/cwd>/u.exec(match[1])
        const value = cwdMatch?.[1]?.trim() ?? ""
        if (value && match.index >= lastIndex) {
          found = value
          lastIndex = match.index
        }
      }
    }
  }
  return found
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

export function existingMessageRoot(messages) {
  const fromMessage = extractDshWorkDir(messages)
  return isExistingDirectory(fromMessage) ? path.resolve(fromMessage.trim()) : ""
}

export function clientWorkDirOf(input, init, messages) {
  const fromMessage = existingMessageRoot(messages)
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
      const calls = event.calls.map(call => ({ ...call, id: call.id || `call_${ids.ulid()}` }))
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

export async function* passthroughStream(events, { run, enrichUsage }) {
  const iterator = events?.[Symbol.asyncIterator]?.() ?? events?.[Symbol.iterator]?.()
  if (!iterator) return
  try {
    for (;;) {
      const { done, value } = await iterator.next()
      if (done) return
      // 恢复模式可能在首次迭代时才确定，工具事件不能越过这道检查。
      if (run.recoveryTextOnly && value?.type === "tool")
        throw new CapyError("invalid_request", "恢复首轮只允许文字答复，未交付工具。请先核实旧操作。")
      if (value?.type === "done" || value?.type === "tool") await enrichUsage(value.type)
      if (run.signal?.aborted) throw new DOMException("Aborted", "AbortError")
      yield value
    }
  } finally {
    // 消费者提前关闭时也要触发 chat.stream 的 finally，释放会话锁。
    try { await iterator.return?.(undefined) } catch {}
  }
}

function outputEvents(events, request, run, responseOptions, { toolsEnabled, logger, emptyFrameworkFile }) {
  let stream = guardRegionRefusalStream(sanitizeMessageUserStream(events))
  if (toolsEnabled && request.tools?.length) {
    const allowedNames = request.tools.map(tool => tool.function.name)
    const inherited = request.messages.findLastIndex(isSyntheticToolResult)
    const toolLimits = learnToolLimits(inherited < 0 ? request.messages : request.messages.slice(inherited + 1))
    if (toolLimits.size > 0) logger.event("tool_limits_learned", { limits: [...toolLimits] })
    const sniffed = sniffToolStream(stream, allowedNames, undefined, () => {
      if (!run.recoveryTextOnly) run.toolCallDetected = true
    })
    stream = redirectFrameworkReadStream(clampToolCallStream(sniffed, toolLimits), emptyFrameworkFile)
  }
  return applyResponseOptions(stream, responseOptions)
}

async function encodeOutput(events, meta, usageState, { isResponses, stream, onCancel, ids }) {
  if (stream) {
    const encode = isResponses ? encodeResponsesStream : encodeChatStream
    return encode(events, meta, usageState, onCancel)
  }
  const output = await collectOutput(events, ids)
  const toolText = output.calls.map(call => `${call.name}${call.arguments}`).join("")
  const usage = {
    ...usageState,
    completionTokens: usageState.completionTokensOverride
      ?? (estimateTokens(output.text + toolText) + (isResponses ? estimateTokens(output.reasoning) : 0)),
  }
  if (isResponses)
    return encodeResponsesCompletion({ id: meta.id, model: meta.model, createdAt: meta.created, ...output, usage })
  if (output.calls.length)
    return encodeToolCallCompletion(meta.id, meta.model, meta.created, output.calls, usage, output.text, output.reasoning)
  return encodeCompletion(meta.id, meta.model, meta.created, output.text, usage, output.reasoning, output.finishReason)
}

// 复用边界由持锁的会话层决定。按原始消息下标延迟选择，允许发送时才补传前缀。
function bindUploads(prepared, uploadAttachments, session, signal) {
  return async (start, end = Infinity, indexes) => {
    const selected = prepared.attachments.filter(a => a.messageIndex >= start && a.messageIndex < end
      && (!indexes || indexes.has(a.messageIndex)) && !isPassiveUser(prepared.messages[a.messageIndex]))
    if (!selected.length) return []
    const entries = await uploadAttachments(session, await prepared.materialize(selected, signal), signal)
    return entries.map(entry => entry.file)
  }
}

function previousResponse(conversations, responseId, messages, session, conversation, stream) {
  const entry = conversations.getResponse(responseId, { accountKey: accountKey(session), orgId: session.orgId })
  if (entry && (!conversations.isCurrentResponse || conversations.isCurrentResponse(responseId, entry, conversation))) return entry
  // 同一执行者的流式旧回填按已有 SSE 协议交付失败终态，生成器在取锁前拒绝。
  if (entry && stream && sameExecutor(entry, conversation) && latestToolReturn(messages)) return entry
  if (entry) {
    const reason = "previous_response_id 已落后、归属不符或缺少版本证据，请去掉引用并重发完整对话历史。"
    if (latestToolReturn(messages)) throw unconfirmedToolResult(reason)
    throw new CapyError("invalid_request", reason)
  }
  if (latestToolReturn(messages))
    throw unconfirmedToolResult("previous_response_id 不存在或已过期。")
  throw new CapyError("invalid_request", "previous_response_id 不存在或已过期")
}

async function handleCompletion(deps, { session, input, init, route, signal, isResponses, body }) {
  const { chat, app, ids, clock, logger, minimalGate, configuredVariant, loadCatalogFor, uploadAttachments } = deps
  const request = isResponses ? parseResponsesRequest(body) : parseChatRequest(body)
  const responseOptions = parseResponseOptions(body, { responses: isResponses })
  const directive = responseFormatDirective(responseOptions.responseFormat)
  if (directive) request.responseDirective = directive
  const messages = sanitizeMessageUserMessages(request.messages)
  if ((body.previous_response_id || (isResponses && request.conversationId)) && messages.some(isSyntheticToolResult))
    throw unconfirmedToolResult("侧边对话不能借用原会话的响应引用或增量输入。")
  const workDir = decodeHeaderPath(requestHeader(input, init, "x-magpie-work-dir"))
  const clientWorkDir = clientWorkDirOf(input, init, messages)
  const promptTokens = estimateTokensOfMessages(messages)
  const { models } = await loadCatalogFor(session, signal)
  const modelId = resolveModelId(request.model, models)
  const model = models.find(item => item.id === modelId)
  const reasoningMode = reasoningModeOf(request, model)
  const prepared = await collectAttachments(messages, {
    defer: true,
    fetchImpl: deps.fetchImpl,
    directFetch: deps.attachmentFetch,
    ...(signal ? { signal } : {}),
  })
  const conversation = conversationOf(input, init, route)
  if (request.conversationId) conversation.conversationId = request.conversationId
  const responseId = isResponses ? `resp_${ids.ulid()}` : `chatcmpl-${ids.ulid()}`
  // 摘要先认领一次。即使正文恰好是工具 JSON，也不能转成客户端工具，或查找主线程引用。
  const compaction = deps.compactionBridge && chat.prepareCompaction(conversation, modelId, prepared.messages)
  const previousEntry = !compaction?.summary && isResponses && request.previousResponseId
    ? previousResponse(deps.conversations, request.previousResponseId, messages, session, conversation, request.stream)
    : undefined

  // SSE 返回后仍可取消。只唤醒当前请求，由持有线程的生成器统一中断。
  const readerAbort = new AbortController()
  const runSignal = signal ? AbortSignal.any([signal, readerAbort.signal]) : readerAbort.signal
  const key = accountKey(session)
  let activeThreadId = ""
  const run = {
    signal: runSignal,
    modelId,
    ...(reasoningMode ? { reasoningMode } : {}),
    ...(prepared.attachments.length ? {
      uploadFiles: bindUploads(prepared, uploadAttachments, session, runSignal),
    } : {}),
    ...(workDir ? { workDir } : {}),
    ...(clientWorkDir ? { clientWorkDir, verifiedRoot: existingMessageRoot } : {}),
    currentClientRoot: () => isExistingDirectory(clientWorkDir) ? clientWorkDir : "",
    ...(model?.ads === true ? { adsModel: true } : {}),
    conversation, outputId: responseId,
    ...(previousEntry ? { reuseEntry: previousEntry } : {}),
    ...(body.previous_response_id ? { hasPreviousResponseId: true } : {}),
    ...(isResponses && (request.conversationId || request.previousResponseId) ? { deltaInput: true } : {}),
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
  const chatRequest = { ...request, messages: prepared.messages, ...(compaction?.summary ? { tools: [] } : {}) }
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
  return encodeOutput(passthroughStream(stream, { run, enrichUsage }), meta, usageState, {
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
