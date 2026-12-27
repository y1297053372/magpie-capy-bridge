// Capy AI provider plugin for magpie
//
// 反代 Capy AI 客户端：对齐 Capy 桌面端 0.14.0 的请求头与 createJam 载荷，
// 通过无头设备隧道把 magpie 的 OpenAI 兼容请求转成 Capy 原生线程与 SSE。
// 协议实现参考 baiz329/magpie-capy-server（MIT），详见 NOTICE.md 与 docs/internals.md。

import fs from "node:fs"
import path from "node:path"
import { createRefreshLock } from "./src/refresh-lock.mjs"
import { createUsageCache } from "./src/usage-cache.mjs"
import { uidOf } from "./src/credential.mjs"
import { CapyAppClient } from "./src/capy/adapters/capy/app-client.mjs"
import { createDesktopVersionProbe, FALLBACK_DESKTOP_VERSION, UA } from "./src/capy/adapters/capy/client-version.mjs"
import { CapyLoginSources } from "./src/capy/adapters/capy/browser-login.mjs"
import { combineCookieInputs, resolveCookieCredential } from "./src/capy/adapters/capy/cookie-login.mjs"
import { HeadlessDeviceRuntime, FileSecretStore, stateDir } from "./src/capy/adapters/capy/device-tunnel.mjs"
import { FileConversationStore } from "./src/capy/adapters/capy/conversation-store.mjs"
import { ModelSnapshotStore } from "./src/capy/adapters/capy/model-snapshot-store.mjs"
import {
  CAPY_ORIGIN,
  CAPY_PUBLIC,
  CAPY_SIGN_IN_URL,
  clientFeatures,
  clientHeaders,
  deriveClientId,
  newClientId,
  normalizeClientId,
} from "./src/capy/adapters/capy/endpoints.mjs"
import { CapyPublicClient } from "./src/capy/adapters/capy/public-client.mjs"
import { RealtimeClient } from "./src/capy/adapters/capy/realtime-client.mjs"
import { ConsoleLogger } from "./src/capy/adapters/platform/console-logger.mjs"
import { createGuardedFetch } from "./src/capy/adapters/platform/guarded-fetch.mjs"
import { MemoryCache } from "./src/capy/adapters/platform/memory-cache.mjs"
import { createProxyFetch, describeProxy, resolveProxyUrl } from "./src/capy/adapters/platform/proxy-fetch.mjs"
import { SystemClock } from "./src/capy/adapters/platform/system-clock.mjs"
import { estimateTokens, estimateTokensOfMessages } from "./src/capy/adapters/platform/token-estimate.mjs"
import { SystemIds } from "./src/capy/adapters/platform/ulid.mjs"
import { authRecordOf, authRefreshOf, sessionOfAuth } from "./src/capy/adapters/host/magpie-auth.mjs"
import { redact } from "./src/capy/observability/redact.mjs"
import { collectAttachments } from "./src/capy/application/attachments.mjs"
import { DeviceUseCase } from "./src/capy/application/device.mjs"
import { CatalogUseCase } from "./src/capy/application/catalog.mjs"
import { ChatUseCase } from "./src/capy/application/chat.mjs"
import { ConversationRegistry } from "./src/capy/application/conversation.mjs"
import { WorkspaceResolver } from "./src/capy/application/workspace-target.mjs"
import { MinimalVariantGate } from "./src/capy/application/minimal-gate.mjs"
import { NativeToolGuard } from "./src/capy/application/native-tool-guard.mjs"
import { ToolBridgeHub } from "./src/capy/application/tool-bridge.mjs"
import { LoginUseCase } from "./src/capy/application/login.mjs"
import { sanitizeMessageUserMessages, sanitizeMessageUserStream, sniffToolPrefix, sniffToolStream } from "./src/capy/application/tool-sniff.mjs"
import { createProxiedWebSocketClass } from "./src/capy/adapters/platform/proxy-websocket.mjs"
import { AppFreeModelCache, appModelEntries, mergeFreeModelSources } from "./src/capy/application/app-free-models.mjs"
import { guardRegionRefusalStream } from "./src/capy/application/response-guards.mjs"
import { clampToolCallStream, clampToolCalls, learnToolLimits } from "./src/capy/application/tool-limits.mjs"
import { applyResponseOptions, parseResponseOptions, responseFormatDirective } from "./src/capy/application/request-options.mjs"
import { ensureEmptyInstructionFile, redirectFrameworkReadStream, redirectFrameworkReads } from "./src/capy/application/framework-reads.mjs"
import { PromptToolBridge } from "./src/capy/application/tools.mjs"
import { UsageUseCase, withDeviceWindow } from "./src/capy/application/usage.mjs"
import { accountKey } from "./src/capy/domain/account.mjs"
import { textOfContent } from "./src/capy/domain/chat.mjs"
import { CapyError, isAuthError } from "./src/capy/domain/errors.mjs"
import { normalizeWorkspace } from "./src/capy/domain/workspace.mjs"
import {
  describeModel,
  freeFirst,
  mergeCatalog,
  reasoningModeOf,
  resolveModelId,
} from "./src/capy/domain/model.mjs"
import {
  encodeChatStream,
  encodeCompletion,
  encodeErrorResponse,
  encodeModelList,
  encodeToolCallCompletion,
  encodeToolCallStream,
  parseChatRequest,
} from "./src/capy/protocol/openai.mjs"
import {
  encodeResponsesCompletion,
  encodeResponsesStream,
  encodeResponsesToolStream,
  parseResponsesRequest,
} from "./src/capy/protocol/responses.mjs"

const PROVIDER = "capy"
const PROVIDER_NAME = "豚桥 CapyBridge 社区版"
const BASE = "https://api.capy.ai/api/v1"
const SDK = "@ai-sdk/openai-compatible"
const REFRESH_LEAD_MS = 24 * 3600_000
const MAX_CONCURRENCY = 2
// DSH 每轮都会重发完整历史（含 read_image 回传的 base64 图片），2MiB 会误杀正常长会话。
// 默认放宽到 64MiB，可用 MAGPIE_CAPY_MAX_REQUEST_MB 调整；超限仍快速 413。
const REQUEST_BODY_LIMIT_MB = (() => {
  const raw = Number(process.env.MAGPIE_CAPY_MAX_REQUEST_MB)
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 64
})()
const MAX_REQUEST_BODY_BYTES = REQUEST_BODY_LIMIT_MB * 1024 * 1024
const REQUEST_BODY_LIMIT_TEXT = `${REQUEST_BODY_LIMIT_MB}MB`
const SESSION_HEADER = "x-capy-session"
const ICON = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImJnIiB4MT0iMCIgeTE9IjAiIHgyPSIxIiB5Mj0iMSI+PHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjMTcyNTU0Ii8+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjMEY3NjZFIi8+PC9saW5lYXJHcmFkaWVudD48L2RlZnM+PHJlY3Qgd2lkdGg9IjEyOCIgaGVpZ2h0PSIxMjgiIHJ4PSIyOCIgZmlsbD0idXJsKCNiZykiLz48cGF0aCBkPSJNMTggODBDMzQgNTAgOTQgNTAgMTEwIDgwIiBmaWxsPSJub25lIiBzdHJva2U9IiNGOEZBRkMiIHN0cm9rZS13aWR0aD0iOCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+PHBhdGggZD0iTTE2IDgwSDExMiIgc3Ryb2tlPSIjOTlGNkU0IiBzdHJva2Utd2lkdGg9IjYiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIvPjxwYXRoIGQ9Ik00MCA4MFY5OE02NCA4MFY5OE04OCA4MFY5OCIgc3Ryb2tlPSIjRjhGQUZDIiBzdHJva2Utd2lkdGg9IjYiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIvPjxjaXJjbGUgY3g9Ijk2IiBjeT0iMzQiIHI9IjE3IiBmaWxsPSIjRjU5RTBCIi8+PHBhdGggZD0iTTk2IDI1VjQzTTg3IDM0SDEwNSIgc3Ryb2tlPSIjMTcyNTU0IiBzdHJva2Utd2lkdGg9IjUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIvPjwvc3ZnPg=="
function toMagpieModel(model, providerId, toolsEnabled) {
  const variants = model.reasoningModes.length > 0
    ? Object.fromEntries(model.reasoningModes.map((mode) => [mode, {}]))
    : undefined
  const caps = model.capabilities ?? {}
  const image = caps.image === true
  const pdf = caps.pdf === true
  const attachment = caps.attachment === true
  return {
    id: model.id,
    providerID: providerId,
    name: model.name,
    ...(model.free ? { free: true } : {}),
    tool_call: toolsEnabled,
    attachment,
    api: { id: model.id, url: BASE, npm: SDK },
    status: "active",
    headers: {},
    options: {},
    limit: { context: model.contextLimit ?? 128000, ...(model.outputLimit ? { output: model.outputLimit } : {}) },
    modalities: { input: ["text", ...(image ? ["image"] : [])], output: ["text"] },
    capabilities: {
      temperature: false,
      reasoning: model.reasoningModes.length > 0,
      attachment,
      toolcall: toolsEnabled,
      input: { text: true, image, audio: false, video: false, pdf },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    ...(variants ? { variants } : {}),
  }
}

function modelMap(models, providerId, toolsEnabled) {
  return Object.fromEntries(
    freeFirst(models).map((model) => [model.id, toMagpieModel(model, providerId, toolsEnabled)]),
  )
}

function assertBodySize(bytes) {
  if (bytes > MAX_REQUEST_BODY_BYTES) {
    throw new CapyError("invalid_request", `请求体超过 ${REQUEST_BODY_LIMIT_TEXT} 上限`, { status: 413 })
  }
}

async function readBodyText(input, init) {
  if (typeof init.body === "string") {
    assertBodySize(Buffer.byteLength(init.body))
    return init.body
  }
  if (init.body instanceof Uint8Array) {
    assertBodySize(init.body.byteLength)
    return new TextDecoder().decode(init.body)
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
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > MAX_REQUEST_BODY_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new CapyError("invalid_request", `请求体超过 ${REQUEST_BODY_LIMIT_TEXT} 上限`, { status: 413 })
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

async function readJsonBody(input, init) {
  const text = await readBodyText(input, init)
  if (!text.trim()) return {}
  return JSON.parse(text)
}

function requestHeader(input, init, name) {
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

function conversationOf(input, init, route = "") {
  const clientFingerprint = `${route}|${requestHeader(input, init, "originator").trim()}|${requestHeader(input, init, "user-agent").trim()}`
  const magpieSession = requestHeader(input, init, "x-magpie-session").trim() || requestHeader(input, init, "x-magpie-session-id").trim()
  const magpieSubagent = requestHeader(input, init, "x-magpie-subagent").trim() || requestHeader(input, init, "x-magpie-subagent-id").trim()
  const magpieParent = requestHeader(input, init, "x-magpie-parent-subagent").trim() || requestHeader(input, init, "x-magpie-parent-subagent-id").trim()
  if (magpieSession || magpieSubagent)
    return { clientFingerprint, sessionId: magpieSession, subagentId: magpieSubagent, parentSubagentId: magpieParent, declared: true }
  const opencodeParent = requestHeader(input, init, "x-opencode-parent-session-id").trim()
  const opencodeSession = requestHeader(input, init, "x-opencode-session-id").trim()
    || requestHeader(input, init, "x-opencode-session").trim()
  if (opencodeParent)
    return { clientFingerprint, sessionId: opencodeParent, subagentId: opencodeSession, parentSubagentId: "", declared: true }
  if (opencodeSession)
    return { clientFingerprint, sessionId: opencodeSession, subagentId: "", parentSubagentId: "", declared: true }
  const claudeSession = requestHeader(input, init, "x-claude-code-session-id").trim()
  if (claudeSession)
    return {
      clientFingerprint,
      sessionId: claudeSession,
      subagentId: requestHeader(input, init, "x-claude-code-agent-id").trim(),
      parentSubagentId: requestHeader(input, init, "x-claude-code-parent-agent-id").trim(),
      declared: true,
    }
  const generic = requestHeader(input, init, "x-magpie-conversation").trim()
    || requestHeader(input, init, "x-capy-session").trim()
    || requestHeader(input, init, "x-session-id").trim()
    || requestHeader(input, init, "x-session-affinity").trim()
    || requestHeader(input, init, "session-id").trim()
    || requestHeader(input, init, "session_id").trim()
    || requestHeader(input, init, "x-conversation-id").trim()
    || requestHeader(input, init, "conversation-id").trim()
    || requestHeader(input, init, "x-multi-turn-session-id").trim()
    || requestHeader(input, init, "x-litellm-session-id").trim()
    || requestHeader(input, init, "x-tfy-conversation-id").trim()
  return { clientFingerprint, sessionId: generic, subagentId: "", parentSubagentId: "", declared: Boolean(generic) }
}

function decodeHeaderPath(value) {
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

function isExistingDirectory(value) {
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
// 非 assistant 的运行时上下文快照发出（换目录时追加新快照，取最后一条）；Magpie 的
// x-magpie-work-dir 正则会连双引号和末尾句号一起抓走，因此以消息里的 JSON 字符串为优先精确源。
function extractDshWorkDir(messages) {
  let found = ""
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role === "assistant") continue
    const text = textOfContent(message.content)
    if (!text.includes("Current working directory:")) continue
    const re = /(?:^|\n)\s*Current working directory:\s*("(?:[^"\\]|\\.)*")/gu
    let match
    while ((match = re.exec(text)) !== null) {
      try {
        const value = JSON.parse(match[1])
        if (typeof value === "string" && value.trim()) found = value
      } catch {}
    }
  }
  return found
}

function cleanHeaderWorkDir(raw) {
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

function clientWorkDirOf(input, init, messages) {
  const fromMessage = extractDshWorkDir(messages)
  if (isExistingDirectory(fromMessage)) return path.resolve(fromMessage.trim())
  const fromHeader = cleanHeaderWorkDir(decodeHeaderPath(requestHeader(input, init, "x-magpie-work-dir")))
  if (isExistingDirectory(fromHeader)) return path.resolve(fromHeader)
  if (fromHeader.endsWith(".") && isExistingDirectory(fromHeader.slice(0, -1)))
    return path.resolve(fromHeader.slice(0, -1))
  return ""
}

function loginErrorText(error) {
  if (error instanceof CapyError) return error.message
  return error instanceof Error ? error.message : String(error)
}

async function collectOutput(events) {
  let text = ""
  let reasoning = ""
  let finishReason = "stop"
  for await (const event of events) {
    if (event.type === "delta") text += event.text
    else if (event.type === "reasoning") reasoning += event.text
    else if (event.type === "final" && !text) text = event.text
    else if (event.type === "error") throw event.error
    else if (event.type === "done" && event.finishReason === "length") finishReason = "length"
  }
  return { text, reasoning, finishReason }
}

export const CapyAuthPlugin = async (_ctx = {}, _options = {}) => {
  const providerId = String(_options?.providerId || process.env.MAGPIE_CAPY_PROVIDER_ID || PROVIDER).trim()
  const toolsEnabled = _options?.toolsEnabled !== false
  const projectId = String(_options?.projectId ?? process.env.MAGPIE_CAPY_PROJECT_ID ?? "").trim()
  const deviceIdOverride = String(_options?.deviceId ?? process.env.MAGPIE_CAPY_DEVICE_ID ?? "").trim()
  const workspace = normalizeWorkspace(
    _options?.workspace !== undefined ? _options.workspace : process.env.MAGPIE_CAPY_WORKSPACE,
  )
  const configuredVariant = String(
    _options?.promptVariant ?? process.env.MAGPIE_CAPY_PROMPT_VARIANT ?? "auto",
  ).trim().toLowerCase()
  const minimalGate = new MinimalVariantGate(configuredVariant !== "minimal")

  const refreshLock = createRefreshLock({ replayMs: 0 })
  const checkinLock = createRefreshLock({ replayMs: 0 })
  const usageCache = createUsageCache({ ttlMs: 60_000, failTtlMs: 5_000 })

  const clock = new SystemClock()
  const ids = new SystemIds()
  const logger = new ConsoleLogger("capy")

  const proxyUrl = resolveProxyUrl({
    ...(_options?.proxy === undefined ? {} : { proxy: _options.proxy }),
  })
  const fetchImpl = createProxyFetch(fetch, proxyUrl, {
    onWarn: (message) => logger.warn(message),
  })
  if (proxyUrl) logger.event("proxy_enabled", { proxy: describeProxy(proxyUrl) })

  // 远程附件也走同一个代理出口，避免 HTTP 走代理、附件直连暴露本机 IP。
  const attachmentFetch = createGuardedFetch(fetchImpl, {
    maxRedirects: 3,
    timeoutMs: 15_000,
    allowPorts: [80, 443],
    // 只有走代理（由代理侧解析 DNS）时才跳过本地 DNS 校验；直连必须校验解析结果，
    // 否则指向 127.0.0.1/内网的域名可被当作附件读取。
    skipDnsCheck: Boolean(proxyUrl),
    onBlock: (reason) => logger.warn("attachment fetch blocked", { reason }),
  })

  const cache = new MemoryCache(() => clock.now())
  const app = new CapyAppClient(fetchImpl, undefined, createDesktopVersionProbe({
    fetchImpl,
    stateDir: stateDir(),
    onWarn: (message) => logger.warn(message),
  }))
  const publicApi = new CapyPublicClient(fetchImpl)
  const realtimeEnabled = _options?.realtime !== false && String(process.env.MAGPIE_CAPY_REALTIME ?? "1").trim().toLowerCase() !== "0"
  const prewarmDevice = _options?.prewarmDevice !== false && String(process.env.MAGPIE_CAPY_PREWARM_DEVICE ?? "1").trim().toLowerCase() !== "0"
  const prewarmAbort = new AbortController()
  // 代理启用时 WebSocket 必须走同一出口；在 Magpie 的 Bun 运行时下加载失败即 fail-closed，
  // 不允许悄悄回退全局 WebSocket 直连暴露本机 IP。Node 仅用于离线测试/门禁校验，不建真实连接。
  const proxiedWsImpl = proxyUrl
    ? await createProxiedWebSocketClass(proxyUrl).then((impl) => {
        if (!impl && typeof Bun !== "undefined")
          throw new CapyError("upstream_unavailable", "WebSocket 代理适配不可用，已拒绝直连以防止出口 IP 错位")
        return impl
      }).catch((error) => {
        if (error instanceof CapyError) throw error
        if (typeof Bun !== "undefined") {
          throw new CapyError("upstream_unavailable", `WebSocket 代理适配加载失败，已拒绝直连：${String(error?.message ?? error)}`, { cause: error })
        }
        logger.warn("Node 测试环境未加载 WS 代理适配", { error: String(error?.message ?? error) })
        return undefined
      })
    : undefined
  const realtime = realtimeEnabled ? new RealtimeClient(proxiedWsImpl ? { WebSocketImpl: proxiedWsImpl } : {}) : undefined
  const reuseFlag = String(process.env.MAGPIE_CAPY_THREAD_REUSE ?? "1").trim().toLowerCase()
  const reuseEnabled = reuseFlag !== "0" && reuseFlag !== "false" && reuseFlag !== "off"
  const persistFlag = String(process.env.MAGPIE_CAPY_THREAD_PERSIST ?? "1").trim().toLowerCase()
  const persistEnabled = persistFlag !== "0" && persistFlag !== "false" && persistFlag !== "off"
  const conversationStore = reuseEnabled && persistEnabled
    ? new FileConversationStore({ dir: stateDir(), onWarn: (message) => logger.warn(message) })
    : undefined
  const emptyFrameworkFile = ensureEmptyInstructionFile(stateDir())
  const store = new FileSecretStore(undefined, { onWarn: (message) => logger.warn(message) })
  const nativeToolGuard = new NativeToolGuard()
  const toolBridge = new ToolBridgeHub({
    waitMs: Number(process.env.MAGPIE_CAPY_TOOL_WAIT_MS) > 0 ? Number(process.env.MAGPIE_CAPY_TOOL_WAIT_MS) : 600000,
    mcpResultMaxChars: Number(process.env.MAGPIE_CAPY_MCP_RESULT_MAX_CHARS) > 0 ? Number(process.env.MAGPIE_CAPY_MCP_RESULT_MAX_CHARS) : undefined,
    stateDir: stateDir(),
  })
  const lastSessionByOrg = new Map()
  const conversations = new ConversationRegistry({
    ttlMs: Number(process.env.MAGPIE_CAPY_THREAD_TTL_MS) || undefined,
    max: Number(process.env.MAGPIE_CAPY_THREAD_MAX) || undefined,
    now: () => clock.now(),
    store: conversationStore,
    onWarn: (message) => logger.warn(message),
    onEvict: (entry) => scheduleOwnedJamCleanup(entry),
  })
  const runtime = new HeadlessDeviceRuntime({ app, store, clock, logger, workspace, nativeToolGuard, toolBridge, ...(proxiedWsImpl ? { WebSocketImpl: proxiedWsImpl } : {}) })
  const device = new DeviceUseCase(runtime)
  const login = new LoginUseCase({ app, sources: new CapyLoginSources(logger, { proxyUrl }) })
  const catalog = new CatalogUseCase({
    publicPort: publicApi,
    toolsEnabled,
    cache,
  })
  const usage = new UsageUseCase({ publicApi, cache })
  const tools = new PromptToolBridge()
  const workspaceResolver = new WorkspaceResolver({ app, clock })
  const nativeBridgeFlag = String(process.env.MAGPIE_CAPY_NATIVE_TOOL_BRIDGE ?? "1").trim().toLowerCase()
  const nativeBridgePrimary = nativeBridgeFlag !== "0" && nativeBridgeFlag !== "false" && nativeBridgeFlag !== "off"
  const chat = new ChatUseCase({
    nativeBridgePrimary,
    app,
    publicApi,
    device,
    ids,
    clock,
    tools,
    toolsEnabled,
    nativeToolGuard,
    toolBridge,
    realtime,
    conversations,
    reuseEnabled,
    reuseOnCompaction: String(process.env.MAGPIE_CAPY_REUSE_ON_COMPACTION ?? "1").trim().toLowerCase() !== "0",
    deviceOfflineGraceMs: Number(process.env.MAGPIE_CAPY_DEVICE_OFFLINE_GRACE_MS) > 0 ? Number(process.env.MAGPIE_CAPY_DEVICE_OFFLINE_GRACE_MS) : undefined,
    projectId,
    deviceId: deviceIdOverride,
    workspace,
    workspaceResolver,
    logger,
  })
  const modelSnapshot = new ModelSnapshotStore({ dir: stateDir(), onWarn: (message) => logger.warn(message) })
  const snapshotModels = () => modelSnapshot.load()
    .map((raw) => describeModel(raw, { toolsEnabled }))
  const initialModels = modelMap(freeFirst(snapshotModels()), providerId, toolsEnabled)
  const appFreeCache = new AppFreeModelCache({ ttlMs: 5 * 60_000 })

  // 附件上传去重：同账号 + 相同内容指纹（sha256）只上传一次，后续轮次复用已有 fileId。
  // Capy 的 fileId 可能会过期，所以缓存有 30 分钟 TTL 与 256 条上限（LRU 淘汰）。
  const uploadCache = new Map()
  const UPLOAD_CACHE_TTL_MS = 30 * 60_000
  const UPLOAD_CACHE_MAX = 256
  function cachedUpload(key, now) {
    const hit = uploadCache.get(key)
    if (!hit)
      return undefined
    if (now - hit.at >= UPLOAD_CACHE_TTL_MS) {
      uploadCache.delete(key)
      return undefined
    }
    uploadCache.delete(key)
    uploadCache.set(key, hit)
    return hit.file
  }
  function rememberUpload(key, file, now) {
    uploadCache.delete(key)
    uploadCache.set(key, { at: now, file })
    while (uploadCache.size > UPLOAD_CACHE_MAX) {
      const oldest = uploadCache.keys().next().value
      if (oldest === undefined)
        break
      uploadCache.delete(oldest)
    }
  }
  // 返回 [{ messageIndex, file }]：只上传缓存里没有的附件；调用方据此按本轮消息投递。
  async function uploadAttachments(session, attachments, signal) {
    if (!Array.isArray(attachments) || attachments.length === 0)
      return []
    const now = clock.now()
    const account = accountKey(session)
    const slots = new Array(attachments.length)
    const pending = []
    for (let index = 0; index < attachments.length; index += 1) {
      const attachment = attachments[index]
      const key = `${account}|${attachment.sha256 ?? ""}`
      const cached = attachment.sha256 ? cachedUpload(key, now) : undefined
      if (cached)
        slots[index] = cached
      else
        pending.push({ index, attachment, key })
    }
    if (pending.length > 0) {
      const uploaded = await publicApi.uploadFiles(session.accessToken, pending.map((item) => item.attachment), signal)
      pending.forEach((item, position) => {
        const file = uploaded[position]
        slots[item.index] = file
        if (file && item.attachment.sha256)
          rememberUpload(item.key, file, now)
      })
    }
    return attachments
      .map((attachment, index) => ({
        messageIndex: Number.isInteger(attachment.messageIndex) ? attachment.messageIndex : 0,
        file: slots[index],
      }))
      .filter((entry) => entry.file)
  }

  function scheduleOwnedJamCleanup(entry) {
    const jamId = entry?.jamId
    const orgId = entry?.orgId
    // 与上游 heldToolEmitted 语义保持一致：等待工具结果回填的线程不清理。
    if (!jamId || !orgId || entry?.heldTool === true || entry?.needsProbe === true) return
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (conversations.hasJam(jamId) || toolBridge.pendingFor(jamId).length > 0) return
          const session = lastSessionByOrg.get(orgId)
          if (!session) return
          const signal = AbortSignal.timeout(20000)
          const jwt = await chat.sessionJwt(session, signal)
          const detail = await app.getJam(jwt, orgId, jamId, signal, session.clientId).catch(() => null)
          if (!detail || conversations.hasJam(jamId)) return
          const st = String(detail.status ?? "").toLowerCase()
          const rs = String(detail.runStatus ?? "").toLowerCase()
          if (st === "running" || st === "working" || rs === "running" || rs === "working") return
          const freshJwt = await chat.sessionJwt(session, signal)
          await app.deleteJams(freshJwt, orgId, [jamId], signal, session.clientId)
          logger.event("owned_jam_cleaned", { jamId })
        } catch {}
      })()
    }, 15000)
    timer.unref?.()
  }

  // 从实时接口拉取 app 模型列表（含 efforts/limits/pricing/ads），并合并路由里的免费发现结果。
  // 不再有任何静态模型兜底；两源都失败时返回空数组，由上层退回最近一次成功快照。
  async function appModelsFor(session, signal = prewarmAbort.signal) {
    return appFreeCache.load(`${accountKey(session)}:${session.orgId ?? ""}`, async (sig) => {
      const jwt = await chat.sessionJwt(session, sig)
      const [modelsR, routeR] = await Promise.allSettled([
        app.listAppModels(jwt, session.orgId, sig, session.clientId),
        app.listModelsRouting(jwt, session.orgId, sig, session.clientId),
      ])
      if (modelsR.status === "rejected" && routeR.status === "rejected") return []
      const appList = modelsR.status === "fulfilled" ? modelsR.value : []
      const entries = appModelEntries(appList)
      const known = new Set(entries.map((m) => m.id))
      for (const free of mergeFreeModelSources(appList, routeR.status === "fulfilled" ? routeR.value : null, [])) {
        if (!known.has(free.id)) {
          entries.push(free)
          known.add(free.id)
        }
      }
      return entries
    }, signal).catch(() => [])
  }

  // 列表、推理档校验、实际请求路由必须共用同一份合并目录（公共 /models + app /models + 路由免费发现），
  // 否则动态发现的模型会“列表可见、选中 404”，动态推理档也会被静默丢弃。
  function buildCatalog(publicModels, appEntries) {
    return freeFirst(mergeCatalog(publicModels, appEntries)
      .map((raw) => describeModel(raw, { toolsEnabled })))
  }

  async function loadCatalogFor(session, signal = prewarmAbort.signal) {
    const appEntries = await appModelsFor(session, signal)
    try {
      const snapshot = await catalog.load(session.accessToken, signal)
      const models = buildCatalog(snapshot.models, appEntries)
      modelSnapshot.save(models)
      return { models }
    } catch (error) {
      if (isAuthError(error)) throw error
      if (appEntries.length > 0) {
        const models = buildCatalog([], appEntries)
        modelSnapshot.save(models)
        return { models }
      }
      const cached = snapshotModels()
      if (cached.length > 0)
        return { models: cached }
      throw error
    }
  }

  async function modelsFor(session) {
    if (session?.orgId) lastSessionByOrg.set(session.orgId, session)
    const { models } = await loadCatalogFor(session)
    return modelMap(models, providerId, toolsEnabled)
  }

  function prewarm(session) {
    if (prewarmAbort.signal.aborted) return
    void loadCatalogFor(session, prewarmAbort.signal).catch(() => {})
    if (!prewarmDevice || deviceIdOverride) return
    void device.ensure(session, prewarmAbort.signal).catch(() => {})
    void (async () => {
      const jwt = await chat.sessionJwt(session, prewarmAbort.signal)
      await workspaceResolver.load(session, jwt, prewarmAbort.signal)
    })().catch(() => {})
  }

  async function complete(credential) {
    const session = await login.complete(credential)
    workspaceResolver.clear()
    prewarm(session)
    return authRecordOf(session)
  }

  async function fetchUsage(auth) {
    const session = sessionOfAuth(auth)
    const snapshot = await usage.load(session.accessToken)
    if (snapshot.error) return { error: snapshot.error, windows: [] }
    const info = device.peek(session)
    return withDeviceWindow(snapshot, {
      connected: info.connected,
      name: info.connected ? info.name : "",
    })
  }

  return {
    config: (cfg) => {
      const providers = (cfg.provider ??= {})
      providers[providerId] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: initialModels,
        searches: false,
      }
    },

    auth: {
      provider: providerId,
      icon: ICON,
      maxConcurrency: MAX_CONCURRENCY,
      refreshLead: REFRESH_LEAD_MS,
      options: [
        {
          key: "session-header",
          label: "附带会话头",
          description: "打开后每个请求带 x-capy-session；关掉便于对比上游的缓存命中。",
          default: true,
          placement: "top",
        },
      ],
      methods: [
        {
          type: "oauth",
          label: "从本机 Capy 客户端导入（只登录，不需要运行桌面端）",
          async authorize() {
            const probe = login.login("local").then((session) => authRecordOf(session))
            probe.catch(() => {})
            return {
              url: CAPY_ORIGIN,
              opened: true,
              method: "auto",
              instructions: "正在读取本机 Capy 登录态（只读登录凭据，不需要启动 Capy 桌面端）…",
              async callback() {
                try {
                  return await probe
                } catch (error) {
                  return { type: "failed", error: redact(loginErrorText(error)) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "浏览器登录（Google / GitHub / Passkey / 邮箱）",
          async authorize() {
            const controller = new AbortController()
            const probe = login.login("browser", controller.signal).then((session) => authRecordOf(session))
            probe.catch(() => {})
            return {
              url: CAPY_SIGN_IN_URL,
              opened: true,
              method: "auto",
              instructions:
                "已打开 Capy 官方登录页。用 Google、GitHub、Passkey 或邮箱登录；"
                + "登录成功后会自动读取登录态，不需要复制任何东西。",
              close: () => controller.abort(),
              async callback(_value, callbackOptions = {}) {
                const onAbort = () => controller.abort()
                callbackOptions.signal?.addEventListener("abort", onAbort, { once: true })
                try {
                  return await probe
                } catch (error) {
                  return { type: "failed", error: redact(loginErrorText(error)) }
                } finally {
                  callbackOptions.signal?.removeEventListener("abort", onAbort)
                  controller.abort()
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴 Cookie 登录（无头 / 服务器适用）",
          prompts: [
            {
              type: "text",
              key: "clerkCookie",
              message: "粘贴 clerk 请求的完整 Cookie 请求头（从 Network（网络）→ clerk.capy.ai 请求 → Request Headers（请求标头）复制，必须包含 __client）",
            },
            {
              type: "text",
              key: "sessionCookie",
              message: "粘贴 __session 的值（从 Application（应用）→ Cookies（Cookie）→ https://capy.ai → __session 复制完整值；若没有 __session，可粘贴 __session_VSH_xxx 的值，或直接填 Clerk session id）",
            },
          ],
          async authorize(inputs = {}) {
            const probe = (async () => {
              const combined = combineCookieInputs(
                typeof inputs.clerkCookie === "string" ? inputs.clerkCookie : "",
                typeof inputs.sessionCookie === "string" ? inputs.sessionCookie : "",
              )
              const credential = await resolveCookieCredential(combined, { clerk: app.clerk })
              return authRecordOf(await login.complete(credential))
            })()
            probe.catch(() => {})
            return {
              url: "",
              method: "auto",
              instructions: "正在用两段 Cookie 登录…",
              async callback() {
                try {
                  return await probe
                } catch (error) {
                  return { type: "failed", error: redact(loginErrorText(error)) }
                }
              },
            }
          },
        },
      ],

      async refresh(auth) {
        if (!auth?.refresh) return undefined
        let session
        try {
          session = sessionOfAuth(auth)
        } catch {
          throw Object.assign(new Error("Capy 登录已失效，请重新登录"), { signIn: "expired" })
        }
        try {
          return await refreshLock.run(`${PROVIDER}\n${auth.refresh}`, async () => {
            let clerkValid = true
            try {
              await app.sessionJwt(session.clerk)
            } catch (error) {
              if (isAuthError(error)) clerkValid = false
              else return undefined
            }
            if (clerkValid) {
              try {
                await publicApi.listModels(session.accessToken)
                workspaceResolver.clear()
                prewarm(session)
                return authRefreshOf(session, { expires: Date.now() + 7 * 24 * 3600_000 })
              } catch (error) {
                if (!isAuthError(error)) return undefined
              }
            }
            try {
              const record = await complete({
                clientJwt: session.clerk.clientJwt,
                sessionId: session.clerk.sessionId,
                userId: session.uid,
                orgId: session.orgId,
                clientId: session.clientId,
                source: "refresh",
              })
              delete record.type
              return record
            } catch {
              throw Object.assign(new Error("Capy 登录已失效，请重新登录"), { signIn: "expired" })
            }
          })
        } catch (error) {
          if (error?.signIn === "expired") throw error
          throw error
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth || auth.type !== "oauth") return {}
        return {
          baseURL: BASE,
          apiKey: auth.access,
          headers: { "user-agent": UA },
          async fetch(input, init = {}) {
            const fresh = await getAuth()
            let session
            try {
              session = sessionOfAuth(fresh)
            } catch (error) {
              return encodeErrorResponse(error)
            }
            const key = accountKey(session)
            const request = input instanceof Request ? input : null
            const url = typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : request?.url ?? ""
            const method = String(init.method ?? request?.method ?? "GET").toUpperCase()
            const route = url.split("?")[0] ?? ""
            const signal = init.signal ?? request?.signal ?? undefined
            const workDir = decodeHeaderPath(requestHeader(input, init, "x-magpie-work-dir"))

            try {
              if (method === "GET" && /\/models$/u.test(route)) {
                const models = await modelsFor(session)
                return encodeModelList(
                  Object.values(models).map((model) => ({ id: model.id, name: model.name })),
                  providerId,
                )
              }
              const isResponses = /\/responses$/u.test(route)
              if (!/\/chat\/completions$/u.test(route) && !isResponses) {
                return encodeErrorResponse(new CapyError("not_implemented", `该端点没有实现：${method} ${url}`))
              }
              if (method !== "POST") {
                return encodeErrorResponse(new CapyError("invalid_request", `${isResponses ? "responses" : "chat/completions"} 只支持 POST`, { status: 405 }))
              }

              let body
              try {
                body = await readJsonBody(input, init)
              } catch (error) {
                if (error instanceof CapyError) return encodeErrorResponse(error)
                return encodeErrorResponse(new CapyError("invalid_request", "请求体不是合法 JSON"))
              }
              const requestBody = isResponses ? parseResponsesRequest(body) : parseChatRequest(body)
              // 以前会被静默丢弃的参数：能本地兑现的（max_tokens/stop/response_format）转成选项，
              // 不能兑现的（n>1/logprobs/logit_bias/seed/非默认采样参数）明确返回 400。
              const responseOptions = parseResponseOptions(body, { responses: isResponses })
              const responseDirective = responseFormatDirective(responseOptions.responseFormat)
              if (responseDirective) requestBody.responseDirective = responseDirective
              const messages = sanitizeMessageUserMessages(requestBody.messages)
              const clientWorkDir = clientWorkDirOf(input, init, messages)
              const promptTokens = estimateTokensOfMessages(messages)
              const { models: mergedModels } = await loadCatalogFor(session, signal ?? prewarmAbort.signal)
              const modelId = resolveModelId(requestBody.model, mergedModels)
              const model = mergedModels.find((item) => item.id === modelId)
              const reasoningMode = reasoningModeOf(requestBody, model)
              const prepared = await collectAttachments(messages, {
                fetchImpl,
                directFetch: attachmentFetch,
                ...(signal ? { signal } : {}),
              })
              const fileEntries = await uploadAttachments(session, prepared.attachments, signal)
              const conversation = conversationOf(input, init, route)
              const responseId = isResponses ? `resp_${ids.ulid()}` : ""
              const previousEntry = isResponses && requestBody.previousResponseId
                ? conversations.getResponse(requestBody.previousResponseId, { accountKey: accountKey(session), orgId: session.orgId })
                : undefined
              if (isResponses && requestBody.previousResponseId && !previousEntry)
                return encodeErrorResponse(new CapyError("invalid_request", "previous_response_id 不存在或已过期"))
              let activeThreadId = ""
              let canceled = false
              const cancelActive = () => {
                canceled = true
                if (activeThreadId) void chat.cancel(session, activeThreadId)
              }
              const onAbort = () => cancelActive()
              signal?.addEventListener("abort", onAbort, { once: true })
              try {
                const run = {
                  ...(signal ? { signal } : {}),
                  modelId,
                  ...(reasoningMode ? { reasoningMode } : {}),
                  ...(fileEntries.length > 0 ? { fileEntries } : {}),
                  ...(workDir ? { workDir } : {}),
                  ...(clientWorkDir ? { clientWorkDir } : {}),
                  conversation: requestBody.conversationId
                    ? { ...conversation, conversationId: requestBody.conversationId }
                    : conversation,
                  ...(previousEntry ? { reuseEntry: previousEntry } : {}),
                  ...(isResponses && (requestBody.conversationId || requestBody.previousResponseId) ? { deltaInput: true } : {}),
                  ...(isResponses && requestBody.store !== false ? { responseId } : {}),
                  onThread: (thread) => {
                    activeThreadId = thread.id
                    if (canceled || signal?.aborted) void chat.cancel(session, thread.id)
                  },
                  onVariantFallback: () => { minimalGate.markUnsupported(key) },
                  ...(configuredVariant === "minimal" && !minimalGate.isUnsupported(key) ? { promptVariant: "minimal" } : {}),
                }
                const events = sanitizeMessageUserStream(chat.stream(session, {
                  ...requestBody,
                  messages: prepared.messages,
                }, run))
                const meta = {
                  id: isResponses ? responseId : `chatcmpl-${ids.ulid()}`,
                  model: modelId,
                  created: Math.floor(clock.now() / 1000),
                }
                const onCancel = () => cancelActive()
                const allowedNames = (requestBody.tools ?? []).map((tool) => tool.function.name)
                const wantsTools = toolsEnabled && (requestBody.tools?.length ?? 0) > 0
                const usageState = { promptTokens, estimateCompletionTokens: estimateTokens }
                let usageEnriched = false
                const enrichUsage = async () => {
                  if (usageEnriched) return
                  usageEnriched = true
                  const ru = run.realUsage ?? {}
                  if (Number.isFinite(ru.completionTokens)) usageState.completionTokensOverride = ru.completionTokens
                  if (Number.isFinite(ru.cachedTokens)) usageState.cachedTokens = ru.cachedTokens
                  if (Number.isFinite(ru.cacheWriteTokens)) usageState.cacheWriteTokens = ru.cacheWriteTokens
                  if (Number.isFinite(ru.reasoningTokens)) usageState.reasoningTokens = ru.reasoningTokens
                  let ctx = null
                  if (activeThreadId) {
                    try {
                      const sig = AbortSignal.timeout(2500)
                      const jwt = await chat.sessionJwt(session, sig)
                      ctx = await app.getContextUsage(jwt, session.orgId, activeThreadId, sig, session.clientId)
                    } catch {}
                  }
                  if (ctx && Number.isFinite(ctx.usedTokens)) usageState.promptTokensOverride = ctx.usedTokens
                  else if (Number.isFinite(ru.promptTokens)) usageState.promptTokensOverride = ru.promptTokens
                }
                // 透传事件；仅在 done（底层流已自然结束、会话锁已释放）后补拉真实 usage。
                // 消费者提前停止时 finally 会转发 return() 直达 chat.stream 的 finally。
                async function* passthroughStream(streamEvents) {
                  const iterator = streamEvents?.[Symbol.asyncIterator]?.()
                  if (!iterator) {
                    yield* streamEvents
                    return
                  }
                  try {
                    for (;; ) {
                      const step = await iterator.next()
                      if (step.done) return
                      if (step.value?.type === "done" || step.value?.type === "tool") await enrichUsage()
                      yield step.value
                    }
                  } finally {
                    try { await iterator.return?.(undefined) } catch {}
                  }
                }
                const safeEvents = guardRegionRefusalStream(events)
                const encodeText = async (streamEvents) => {
                  const wrapped = passthroughStream(applyResponseOptions(streamEvents, responseOptions))
                  if (isResponses) {
                    if (requestBody.stream) {
                      return encodeResponsesStream(wrapped, meta, usageState, onCancel)
                    }
                    const output = await collectOutput(wrapped)
                    await enrichUsage()
                    return encodeResponsesCompletion({
                      id: meta.id,
                      model: meta.model,
                      createdAt: meta.created,
                      text: output.text,
                      reasoning: output.reasoning,
                      finishReason: output.finishReason,
                      usage: {
                        ...usageState,
                        promptTokens: usageState.promptTokensOverride ?? promptTokens,
                        completionTokens: usageState.completionTokensOverride ?? (estimateTokens(output.text) + estimateTokens(output.reasoning)),
                      },
                    })
                  }
                  if (requestBody.stream) {
                    return encodeChatStream(wrapped, meta, usageState, onCancel)
                  }
                  const output = await collectOutput(wrapped)
                  await enrichUsage()
                  return encodeCompletion(meta.id, meta.model, meta.created, output.text, {
                    ...usageState,
                    promptTokens: usageState.promptTokensOverride ?? promptTokens,
                    completionTokens: usageState.completionTokensOverride ?? estimateTokens(output.text),
                  }, output.reasoning, output.finishReason)
                }
                if (wantsTools) {
                  const toolLimits = learnToolLimits(prepared.messages)
                  if (toolLimits.size > 0) logger.event("tool_limits_learned", { limits: [...toolLimits] })
                  if (requestBody.stream) {
                    const streamEvents = redirectFrameworkReadStream(clampToolCallStream(sniffToolStream(safeEvents, allowedNames, undefined, () => { run.toolCallDetected = true }), toolLimits), emptyFrameworkFile)
                    return await encodeText(streamEvents)
                  }
                  const sniffed = await sniffToolPrefix(safeEvents, allowedNames, undefined, () => { run.toolCallDetected = true })
                  if (sniffed.kind === "tool") {
                    await enrichUsage()
                    const calls = redirectFrameworkReads(clampToolCalls(sniffed.calls.map((call) => ({
                      id: typeof call.id === "string" && call.id ? call.id : `call_${ids.ulid()}`,
                      name: call.name,
                      arguments: call.arguments,
                    })), toolLimits), emptyFrameworkFile)
                    const completionTokens = estimateTokens(calls.map((call) => `${call.name}${call.arguments}`).join(""))
                    const u = {
                      promptTokens: usageState.promptTokensOverride ?? promptTokens,
                      completionTokens: usageState.completionTokensOverride ?? completionTokens,
                      ...Number.isFinite(usageState.cachedTokens) ? { cachedTokens: usageState.cachedTokens } : {},
                    }
                    if (isResponses) {
                      return requestBody.stream
                        ? encodeResponsesToolStream(meta, calls, u)
                        : encodeResponsesCompletion({
                          id: meta.id,
                          model: meta.model,
                          createdAt: meta.created,
                          text: "",
                          calls,
                          usage: u,
                        })
                    }
                    return requestBody.stream
                      ? encodeToolCallStream(meta, calls, u)
                      : encodeToolCallCompletion(meta.id, meta.model, meta.created, calls, u)
                  }
                  return await encodeText(sniffed.events)
                }
                return await encodeText(safeEvents)
              } finally {
                signal?.removeEventListener("abort", onAbort)
              }
            } catch (error) {
              return encodeErrorResponse(error)
            }
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (!auth) return { error: "未登录", windows: [] }
        const usageKey = uidOf(auth)
        if (!usageKey) return { error: "未登录", windows: [] }
        let u
        try {
          u = await usageCache.readSWR(String(usageKey), () => fetchUsage(auth), { timeoutMs: 10_000 })
        } catch (e) {
          if (isAuthError(e)) return { error: "Capy 登录已失效，请重新登录", windows: [], signIn: "expired" }
          return { error: redact(String(e?.message ?? e)), windows: [] }
        }
        return u
      },

      async checkin(getAuth, provider) {
        const auth = await getAuth()
        if (!auth) return { outcome: "failed", message: "未登录" }
        const account = uidOf(auth)
        if (!account) return { outcome: "failed", message: "未登录" }
        const key = `${provider?.id || PROVIDER}\n${account}`
        return checkinLock.run(key, async () => {
          try {
            return { outcome: "inactive", message: `${PROVIDER_NAME} 无每日签到` }
          } catch (e) {
            return { outcome: "failed", message: String(e?.message ?? e) }
          }
        })
      },
    },

    provider: {
      id: providerId,
      async models(_fallback, { auth } = {}) {
        if (!auth || auth.type !== "oauth") return initialModels
        try {
          const session = sessionOfAuth(auth)
          prewarm(session)
          return await modelsFor(session)
        } catch (error) {
          if (isAuthError(error)) {
            throw Object.assign(new Error("Capy 登录已失效，请重新登录"), { signIn: "expired" })
          }
          return initialModels
        }
      },
    },

    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== providerId || !input?.sessionID) return
      if (_ctx?.magpie?.option?.(providerId, "session-header") === false) return
      output.headers[SESSION_HEADER] = String(input.sessionID).slice(0, 128)
    },

    dispose() {
      prewarmAbort.abort()
      device.close()
    },
  }
}

export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  SDK,
  ICON,
  SESSION_HEADER,
  toMagpieModel,
  clientFeatures,
  clientHeaders,
  newClientId,
  normalizeClientId,
  deriveClientId,
  UA,
  FALLBACK_DESKTOP_VERSION,
  authRecordOf,
  sessionOfAuth,
  CapyError,
  isAuthError,
  encodeErrorResponse,
  requestHeader,
  conversationOf,
  decodeHeaderPath,
  clientWorkDirOf,
}
