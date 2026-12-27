import { accountKey } from "../domain/account.mjs";
import { buildDeltaPrompt, buildPrompt, PROMPT_CHAR_LIMIT, textOfContent } from "../domain/chat.mjs";
import { CapyError, adsNotLoadedError, isAccountSuspended, isAdsNotLoadedMessage } from "../domain/errors.mjs";
import { DeviceUseCase } from "./device.mjs";
import { conversationKeyOf, findPrefixMismatch, hashMessages, lastUserText, messageDigestsOf } from "./conversation.mjs";
import { PublicSseNormalizer } from "./stream.mjs";
import { forcedToolName, isBridgeableHandler, nativeToolCode, parseClientTools, rewriteCapyTools } from "./tool-bridge.mjs";
const JWT_TTL_MS = 50000;
const MAX_JWT_ENTRIES = 128;
const STALE_PROBE_MS = 300_000;
// 无头设备隧道断开后 Capy 会把线程挂起等设备重连，实时流可能长时间既无事件也无
// turn-end/run-end（实测 11 分钟挂到用户手动取消）。设备确认离线且流也静默超过该
// 宽限期时主动结束请求并给出明确错误；可用设备离线宽限选项覆盖。
const DEFAULT_DEVICE_OFFLINE_GRACE_MS = 30_000;

function onceRelease(fn) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fn();
  };
}

// 原生工具桥主轨下的 tool_choice 约束：旧 JSON 信封模式的 PromptToolBridge.instruction
// 已经自带同类文字要求，这里只为主轨补一句简短指令；真正的硬约束由流结束校验兜底。
function toolChoiceDirective(toolChoice) {
  const forced = forcedToolName(toolChoice);
  if (forced)
    return `本轮 tool_choice 指定必须调用工具 "${forced}"，不能调用其他工具，也不能只用文本回答。`;
  if (toolChoice === "required")
    return "本轮 tool_choice=required：必须至少调用一个工具，不能只用文本回答。";
  if (toolChoice === "none")
    return "本轮 tool_choice=none：禁止调用任何工具，请直接用文本回答。";
  return "";
}

function toolChoiceRequiresCall(toolChoice) {
  return toolChoice === "required" || Boolean(forcedToolName(toolChoice));
}

// 上一次工具调用处于 heldTool 等待回传，但对应的 role:tool 始终没回来（例如进程重启或客户端取消），
// 内存中已无 pending 但映射仍标 heldTool，导致 threadState 长期 busy/waiting。
// 只在「确认该映射无在途工具 pending」时才自愈，且先安全解绑映射再清理桥上下文，避免误杀在途请求。
// 注意：调用方此时已经通过 conversations.acquire() 持有该 entry（entry.busy 必然是当前请求自己设的），
// 因此这里不能以 entry.busy 判断“是否在途”；别的请求并发时会先被 acquire 的 busy 分支挡住，不会走到这里。
export function recoverStaleHeldTool(options, key, entry) {
  if (!entry?.heldTool)
    return false;
  const jamId = entry.jamId;
  if (options.toolBridge?.hasPending?.(jamId))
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
  options.toolBridge?.failAll?.(jamId, "上次工具调用未完成回传，已自动释放并重新发起。");
  options.toolBridge?.closeSession?.(jamId);
  options.toolBridge?.unregister?.(jamId, "工具调用已超时释放");
  if (jamId)
    options.nativeToolGuard?.unblock?.(jamId);
  return true;
}

export class ChatUseCase {
  options;
  jwtCache = new Map;
  jwtInflight = new Map;
  constructor(options) {
    this.options = options;
  }
  async resolveTarget(session, jwt, run) {
    if (this.options.projectId || this.options.workspace || this.options.deviceId) {
      return {
        projectId: this.options.projectId,
        deviceId: this.options.deviceId,
        workspace: this.options.workspace,
      };
    }
    if (!run.workDir || !this.options.workspaceResolver)
      return undefined;
    const headlessDeviceId = await this.options.device.storedId?.(session)
      || this.options.device.peek?.(session)?.id
      || "";
    return await this.options.workspaceResolver
      .resolve(session, jwt, run.workDir, run.signal, { headlessDeviceId })
      .catch(() => undefined);
  }
  registerBridgeContext(jamId, session, jwt, request, clientTools, reason, clientRoot = "") {
    const hub = this.options.toolBridge;
    if (!hub || !jamId)
      return null;
    const context = hub.register(jamId, {
      clientTools,
      clientRoot,
      toolChoice: request.toolChoice,
      parallel: request.parallelToolCalls !== false,
      onTimeout: () => {
        void this.interruptJamForTimeout(session, jamId);
      }
    });
    const names = (context?.clientTools ?? clientTools).map((tool) => tool.name);
    const blockReason = this.options.nativeBridgePrimary
      ? "该工具未映射到客户端，无法在本机执行；请改用客户端声明的工具，或直接回答。"
      : names.length > 0
        ? `Capy 内置工具在本轮已禁用：客户端提供了自己的工具（${names.join(", ")}），请通过 JSON 信封调用它们，不要调用 Capy 原生工具。`
        : reason;
    this.options.nativeToolGuard?.block(jamId, blockReason);
    return context;
  }
  async interruptJamForTimeout(session, jamId) {
    try {
      const jwt = await this.sessionJwt(session);
      await this.options.app.interruptJam(jwt, session.orgId, jamId, undefined, session.clientId);
    } catch {}
  }
  async* stream(session, request, run = {}) {
    const jwt = await this.sessionJwt(session, run.signal);
    const realUsage = (run.realUsage ??= {});
    const recordUsage = (u) => {
      if (!u || typeof u !== "object") return;
      if (u.inputTokens !== undefined) realUsage.promptTokens = u.inputTokens;
      if (u.outputTokens !== undefined) realUsage.completionTokens = (realUsage.completionTokens ?? 0) + u.outputTokens;
      if (u.cacheReadTokens !== undefined) realUsage.cachedTokens = u.cacheReadTokens;
      if (u.cacheWriteTokens !== undefined) realUsage.cacheWriteTokens = (realUsage.cacheWriteTokens ?? 0) + u.cacheWriteTokens;
      if (u.reasoningTokens !== undefined) realUsage.reasoningTokens = (realUsage.reasoningTokens ?? 0) + u.reasoningTokens;
    };
    const account = accountKey(session);
    const modelId = run.modelId ?? request.model;
    const adsModel = run.adsModel === true || /-ads$/iu.test(modelId);
    const realtimeClient = this.options.realtime;
    const realtimeAvailable = Boolean(realtimeClient)
      && (typeof realtimeClient.isAvailable !== "function" || realtimeClient.isAvailable());
    const toolBridgeHub = this.options.toolBridge;
    const clientTools = parseClientTools(request.tools ?? []);
    const clientToolNames = new Set(clientTools.map((tool) => tool.name));
    const toolBridge = clientToolNames.size > 0;
    // 原生工具桥作为主轨：Capy 使用自己的原生工具，由设备隧道 -> ToolBridgeHub.hold()
    // 映射成客户端工具调用；不再把客户端工具表以 JSON 信封提示词注入，避免两套工具协议竞争。
    const nativeBridgeWanted = this.options.nativeBridgePrimary !== false && Boolean(toolBridgeHub) && toolBridge;
    // DSH 专用打磨：realtime 暂时不可用时不再静默切换到旧 JSON 信封模式（会把已有原生工具
    // 历史的线程带偏、输出混杂信封）；返回可重试错误，等实时通道恢复后继续原生桥主轨。
    if (nativeBridgeWanted && realtimeClient && !realtimeAvailable)
      throw new CapyError("upstream_unavailable", "Capy 实时通道暂时不可用，请稍后重试");
    const nativeBridgePrimary = nativeBridgeWanted && realtimeAvailable;
    // Capy 原生工具集没有 glob/grep/skill/todo/web_search 等能力。主轨下用 Capy 自带的
    // mcp_call 作为通用逃生舱：客户端独有工具以 client.<name> 形式调用，由工具桥映射回
    // 客户端同名工具，避免 DSH 插件工具在原生模式下完全不可用。
    const bridgeableClientNames = new Set(["read", "write", "edit", "apply_patch", "pwsh", "powershell", "bash", "shell", "read_image", "readimage", "execute"]);
    const nameKey = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "");
    const extraClientTools = nativeBridgePrimary && this.options.toolsEnabled
      ? clientTools.filter((tool) => {
        const key = nameKey(tool.name);
        // DSH 的 MCP 工具（mcp__server__tool）也走这条回退通道：Capy 云端没有
        // 为它注册对应的 MCP server，原生 mcp_call 无法直接调用；JSON 信封可以
        // 用原始工具名直接命中 DSH 的 allowedNames。
        return !bridgeableClientNames.has(key);
      })
      : [];
    // 额外工具已通过 mcp_sync 注册成 Capy 原生 MCP 工具；正常情况下不再需要 JSON 信封提示词。
    // 只有当前插件实例还没有任何已注册工具（例如刚换事件流、MCP 尚未同步）时才退回 JSON 提示。
    const mcpRegistered = (this.options.toolBridge?.latestClientTools?.()?.length ?? 0) > 0;
    const clientToolHint = extraClientTools.length > 0 && !mcpRegistered
      ? `DSH 客户端还提供以下额外工具；需要调用它们时只输出一个 JSON 对象（不要包在代码块里）：{"tool_calls":[{"name":"<工具名>","arguments":{...}}]}。可用工具：${extraClientTools.map((tool) => tool.name).join(", ")}`
      : "";
    const toolInstruction = !nativeBridgePrimary && this.options.toolsEnabled
      ? this.options.tools.instruction(request.tools ?? [], request.toolChoice, request.parallelToolCalls !== false)
      : clientToolHint;
    // 原生主轨：tool_choice 的 required / 指定工具名 / none 由简短指令 + 流结束校验共同保证。
    const toolChoiceHint = nativeBridgePrimary && this.options.toolsEnabled ? toolChoiceDirective(request.toolChoice) : "";
    const responseDirective = typeof request.responseDirective === "string" ? request.responseDirective.trim() : "";
    const bridgeClientRoot = typeof run.clientWorkDir === "string" ? run.clientWorkDir.trim() : "";
    // Capy 云端的环境说明仍会写它自己的临时 worktree 根目录；而桥接后的命令/相对路径按 0.5.0 起
    // 对齐到 DSH 客户端目录。实测模型发现 `pwd` 与环境说明不一致后会反复探测，这里直接说明事实。
    const cwdNote = bridgeClientRoot
      ? `工作目录说明：本会话的命令和文件相对路径实际以 ${bridgeClientRoot} 为根（DSH 客户端工作目录）；Capy 环境说明里若出现临时 worktree 根目录，桥接执行时已重定向到该目录。`
      : "";
    const promptInstruction = [toolInstruction, toolChoiceHint, responseDirective, cwdNote].filter(Boolean).join("\n");
    const toolChoiceRequired = nativeBridgePrimary && this.options.toolsEnabled && toolChoiceRequiresCall(request.toolChoice);
    const toolChoiceMiss = () => {
      const forced = forcedToolName(request.toolChoice);
      return new CapyError("invalid_request", forced ? `本轮 tool_choice 指定必须调用工具 "${forced}"，但模型没有返回该工具调用；请重试` : "本轮 tool_choice=required 要求调用工具，但模型只返回了文本；请重试");
    };
    const toolHash = toolInstruction ? hashMessages([{ role: "system", content: toolInstruction }]) : "";
    const nativeToolGuard = this.options.nativeToolGuard;
    const nativeToolBlockReason = !toolBridge
      ? ""
      : nativeBridgePrimary
        ? "该工具未映射到客户端，无法在本机执行；请改用客户端声明的工具，或直接回答。"
        : `Capy 内置工具在本轮已禁用：客户端提供了自己的工具（${[...clientToolNames].join(", ")}），必须通过 JSON 信封调用它们。不要调用 execute/read/write/edit/bash/wait 等 Capy 原生工具。请只回复一个 JSON 对象：{"tool_calls":[{"name":"<客户端工具名>","arguments":{...}}]}。`;
    let toolBridgeActive = Boolean(toolBridgeHub && clientTools.length > 0 && realtimeAvailable);
    const pendingCallIdsOf = (jamId) => new Set((toolBridgeHub?.pendingFor(jamId) ?? []).map((pending) => pending.callId));
    const matchedToolResultsOf = (messages, jamId) => {
      const pending = pendingCallIdsOf(jamId);
      if (pending.size === 0)
        return [];
      return (messages ?? []).filter((message) => message.role === "tool" && typeof message.toolCallId === "string" && pending.has(message.toolCallId));
    };
    // DSH 的 read_image 工具结果：role:tool 文本之后跟一条合成的 user 消息
    // "Attached image(s) from tool result:" + image_url(data:...)。把它识别出来并交回工具桥。
    const isToolImageEcho = (message) => {
      if (message?.role !== "user" || !Array.isArray(message.content))
        return false;
      const firstText = message.content.find((part) => part?.type === "text" || part?.type === "input_text")?.text ?? "";
      return /^Attached image\(s\) from tool result:\s*$/u.test(String(firstText).trim());
    };
    const toolImagesOf = (messages) => {
      const out = [];
      for (const message of messages ?? []) {
        if (message?.role !== "user" || !Array.isArray(message.content))
          continue;
        for (const part of message.content) {
          if (part?.type !== "image_url" && part?.type !== "input_image" && part?.type !== "image")
            continue;
          const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/iu.exec(typeof part.url === "string" ? part.url : "");
          if (match)
            out.push({ mediaType: match[1], data: match[2] });
        }
      }
      return out;
    };
    const reuseAllowed = Boolean(
      this.options.conversations
      && this.options.reuseEnabled !== false
      && realtimeAvailable
    );
    const hadReuseEntry = Boolean(run.reuseEntry);
    let reuseEntry = run.reuseEntry;
    if (reuseEntry && (!reuseAllowed || reuseEntry.accountKey !== account || reuseEntry.orgId !== session.orgId || !reuseEntry.jamId || reuseEntry.dropped))
      reuseEntry = undefined;
    if (hadReuseEntry && !reuseEntry) {
      if (!reuseAllowed) {
        if (this.options.reuseEnabled === false)
          throw new CapyError("invalid_request", "线程复用已关闭，请重发完整对话历史");
        if (!realtimeAvailable)
          throw new CapyError("upstream_unavailable", "Responses 会话复用需要实时通道，当前不可用");
        throw new CapyError("invalid_request", "线程复用当前不可用，请重发完整对话历史");
      }
      throw new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
    }

    let target;
    let targetKey;
    let useHeadless;
    let device = null;
    let deviceId = "";
    let projectId;
    let workspace;
    let key = "";
    let acquired = null;
    let entry = null;
    let reused = false;
    let deltaMessages = request.messages;
    let sentCount = 0;
    let prefixHash = "";
    let release = () => {};
    let startGeneration = 0;
    let reuseFailure = null;
    let selfHealed = false;
    let compactionNotice = "";

    if (reuseEntry) {
      target = reuseEntry.target;
      targetKey = reuseEntry.targetKey;
      useHeadless = reuseEntry.useHeadless === true;
      const pendingToolResultsEarly = matchedToolResultsOf(request.messages, reuseEntry.jamId);
      const needEarlyProbe = pendingToolResultsEarly.length === 0
        && (reuseEntry.needsProbe === true || this.options.clock.now() - reuseEntry.lastUsed > STALE_PROBE_MS);
      // 线程状态探测与 device.ensure / 会话锁 acquire 并行，失败对象化以免分支未走时出现未处理拒绝。
      const earlyProbe = needEarlyProbe
        ? this.threadState(jwt, session.orgId, reuseEntry.jamId, run.signal, session.clientId).then(
            (state) => ({ state }),
            (error) => ({ error }),
          )
        : null;
      device = useHeadless ? await this.options.device.ensure(session, run.signal) : null;
      deviceId = target?.deviceId || device?.id || "";
      projectId = target?.projectId;
      workspace = target?.workspace;
      key = reuseEntry.key ?? run.conversationKey ?? "";
      if (key && this.options.conversations) {
        acquired = await this.options.conversations.acquire(key, { waitMs: 1500 });
        release = onceRelease(acquired.release);
        startGeneration = acquired.entry?.generation ?? 0;
        if (acquired.busy) {
          // acquired.busy 表示该映射正被另一个在途请求持有，绝不能自愈拆桥。
          reuseFailure = new CapyError("upstream_unavailable", "会话正在处理中，请稍后重试");
          release();
          release = () => {};
          acquired = null;
          reuseEntry = undefined;
        } else if (acquired.entry !== reuseEntry || reuseEntry.dropped) {
          reuseFailure = new CapyError("invalid_request", "previous_response_id 对应的线程已失效，请重发完整对话历史");
          release();
          release = () => {};
          acquired = null;
          reuseEntry = undefined;
        }
      }
      if (reuseEntry) {
        let alive = true;
        const pendingToolResults = matchedToolResultsOf(request.messages, reuseEntry.jamId);
        if (pendingToolResults.length === 0 && (reuseEntry.needsProbe === true || this.options.clock.now() - reuseEntry.lastUsed > STALE_PROBE_MS)) {
          let state;
          if (earlyProbe && needEarlyProbe) {
            const probed = await earlyProbe;
            if (probed.error)
              throw probed.error;
            state = probed.state;
          } else {
            state = await this.threadState(jwt, session.orgId, reuseEntry.jamId, run.signal, session.clientId);
          }
          if (state === "idle" || state === "failed") {
            alive = true;
          } else if (state === "missing") {
            alive = false;
            reuseFailure = new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
          } else if (state === "aborted") {
            release();
            release = () => {};
            acquired = null;
            throw new DOMException("Aborted", "AbortError");
          } else if (recoverStaleHeldTool(this.options, key, reuseEntry)) {
            selfHealed = true;
            alive = false;
            release();
            release = () => {};
            acquired = null;
            reuseEntry = undefined;
          } else {
            alive = false;
            reuseFailure = new CapyError("upstream_unavailable", state === "waiting" ? "会话正在等待人工处理，请稍后重试" : "会话正在处理中，请稍后重试");
          }
        }
        if (alive) {
          entry = reuseEntry;
          reused = true;
          // OpenAI 规范里 previous_response_id 只传增量 input；若客户端把全量历史连同 previous_response_id 发来，
          // 前缀哈希匹配已发部分则只取增量，避免整段历史重复贴进同一 Capy 线程。
          const includesSentPrefix = reuseEntry.sentCount > 0
            && request.messages.length > reuseEntry.sentCount
            && hashMessages(request.messages.slice(0, reuseEntry.sentCount)) === reuseEntry.prefixHash;
          deltaMessages = includesSentPrefix ? request.messages.slice(reuseEntry.sentCount) : request.messages;
          sentCount = 0;
        } else {
          if (!reuseFailure && !selfHealed)
            reuseFailure = new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
          if (reuseFailure?.kind === "invalid_request") {
            if (key)
              this.options.conversations?.dropIfCurrent(key, reuseEntry);
            else
              reuseEntry.dropped = true;
          }
          release();
          release = () => {};
          acquired = null;
          reuseEntry = undefined;
        }
      }
    }
    if (hadReuseEntry && !reuseEntry && !selfHealed)
      throw reuseFailure ?? new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
    if (!reuseEntry) {
      const deltaConversation = run.deltaInput === true && Boolean(run.conversation?.conversationId);
      if (deltaConversation && !reuseAllowed) {
        if (this.options.reuseEnabled === false)
          throw new CapyError("invalid_request", "线程复用已关闭，请重发完整对话历史");
        if (!realtimeAvailable)
          throw new CapyError("upstream_unavailable", "Responses 会话复用需要实时通道，当前不可用");
        throw new CapyError("invalid_request", "线程复用当前不可用，请重发完整对话历史");
      }
      target = await this.resolveTarget(session, jwt, run);
      targetKey = targetKeyOf(target);
      const targetDeviceId = target?.deviceId;
      useHeadless = !targetDeviceId || await this.options.device.owns?.(session, targetDeviceId);
      device = useHeadless ? await this.options.device.ensure(session, run.signal) : null;
      deviceId = targetDeviceId || device.id;
      projectId = target?.projectId;
      workspace = target?.workspace;
      if (reuseAllowed) {
        key = run.conversationKey || conversationKeyOf({
          accountKey: account,
          orgId: session.orgId,
          modelId,
          targetKey,
          conversation: run.conversation,
          messages: request.messages,
          allowShort: toolBridgeActive,
        });
        if (key) {
          acquired = await this.options.conversations.acquire(key, { waitMs: 1500 });
          release = onceRelease(acquired.release);
          startGeneration = acquired.entry?.generation ?? 0;
          if (acquired.busy) {
            this.options.logger?.event?.("reuse_busy", { jamId: acquired.entry?.jamId ?? "", heldTool: acquired.entry?.heldTool === true });
            reuseFailure = new CapyError("upstream_unavailable", "会话正在处理中，请稍后重试");
            release();
            release = () => {};
            acquired = null;
          } else if (acquired.entry?.jamId) {
            const candidate = acquired.entry;
            const exactDuplicate = !run.deltaInput
              && request.messages.length > 0
              && request.messages.length === candidate.sentCount
              && hashMessages(request.messages) === candidate.prefixHash;
            const valid = candidate.accountKey === account
              && candidate.orgId === session.orgId
              && candidate.modelId === modelId
              && candidate.targetKey === targetKey
              && (run.deltaInput || exactDuplicate || (request.messages.length > candidate.sentCount
                && hashMessages(request.messages.slice(0, candidate.sentCount)) === candidate.prefixHash));
            if (valid) {
              let alive = true;
              const pendingToolResults = matchedToolResultsOf(request.messages, candidate.jamId);
              if (pendingToolResults.length === 0 && (candidate.needsProbe === true || this.options.clock.now() - candidate.lastUsed > STALE_PROBE_MS)) {
                const state = await this.threadState(jwt, session.orgId, candidate.jamId, run.signal, session.clientId);
                this.options.logger?.event?.("reuse_probe", { jamId: candidate.jamId, state, heldTool: candidate.heldTool === true, needsProbe: candidate.needsProbe === true, pending: pendingToolResults.length, messages: request.messages.length, sentCount: candidate.sentCount });
                if (state === "idle" || state === "failed") {
                  alive = true;
                } else if (state === "missing") {
                  alive = false;
                } else if (state === "aborted") {
                  release();
                  release = () => {};
                  acquired = null;
                  throw new DOMException("Aborted", "AbortError");
                } else if (recoverStaleHeldTool(this.options, key, candidate)) {
                  selfHealed = true;
                  alive = false;
                } else {
                  alive = false;
                  reuseFailure = new CapyError("upstream_unavailable", state === "waiting" ? "会话正在等待人工处理，请稍后重试" : "会话正在处理中，请稍后重试");
                }
              }
              if (alive) {
                entry = candidate;
                reused = true;
                if (run.deltaInput) {
                  deltaMessages = request.messages;
                  sentCount = 0;
                  prefixHash = "";
                } else if (exactDuplicate) {
                  deltaMessages = request.messages.slice(-1);
                  sentCount = candidate.sentCount;
                  prefixHash = candidate.prefixHash;
                } else {
                  deltaMessages = request.messages.slice(candidate.sentCount);
                  sentCount = candidate.sentCount;
                  prefixHash = candidate.prefixHash;
                }
              } else if (reuseFailure) {
                release();
                release = () => {};
                acquired = null;
              } else {
                this.options.conversations.dropIfCurrent(key, candidate);
                if (deltaConversation) {
                  reuseFailure = new CapyError("invalid_request", "conversation 对应的线程当前不可复用，请重发完整对话历史");
                  release();
                  release = () => {};
                  acquired = null;
                }
              }
            } else {
              const prefixMatch = hashMessages(request.messages.slice(0, candidate.sentCount)) === candidate.prefixHash;
              const reason = !run.deltaInput && !exactDuplicate && request.messages.length <= candidate.sentCount
                ? (request.messages.length < candidate.sentCount ? "shorter_than_sent" : "same_length_unmatched")
                : (prefixMatch ? "metadata_mismatch" : "prefix_changed");
              const mismatch = prefixMatch ? null : findPrefixMismatch(request.messages, candidate.msgDigests, candidate.sentCount);
              this.options.logger?.event?.("reuse_invalid", {
                jamId: candidate.jamId,
                messages: request.messages.length,
                sentCount: candidate.sentCount,
                prefixMatch,
                reason,
                ...(mismatch ? { mismatchIndex: mismatch.index, mismatchRole: mismatch.role } : {}),
              });
              let reconciled = false;
              // DSH compaction/裁剪改写早期历史导致前缀失配时，若 Capy 线程本身空闲且末尾就是新用户回合，
              // 原地复用原线程只发最新回合 + 一句说明（Capy 线程已持有前文的完整上下文），不重发整段历史、不换 jam。
              if (this.options.reuseOnCompaction !== false
                && !deltaConversation
                && !run.deltaInput
                && candidate.accountKey === account
                && candidate.orgId === session.orgId
                && candidate.modelId === modelId
                && candidate.targetKey === targetKey
                && matchedToolResultsOf(request.messages, candidate.jamId).length === 0) {
                // DSH 会在真实用户消息之后追加合成的 role:"user" 快照（time-context、MNEMON 记忆等）。
                // “最新用户回合”是末尾连续的整块 user 消息；以前用 findLastIndex 只取最后一条，
                // 会在这种场景把真实问题截掉、只把记忆快照发给模型（实测 session-d25f57bf 第 2 轮答非所问）。
                let tailStart = request.messages.length;
                while (tailStart > 0 && request.messages[tailStart - 1]?.role === "user")
                  tailStart -= 1;
                const tailLength = request.messages.length - tailStart;
                if (tailLength > 0 && tailLength <= 16) {
                  const state = await this.threadState(jwt, session.orgId, candidate.jamId, run.signal, session.clientId);
                  if (state === "idle" || state === "failed") {
                    reconciled = true;
                    entry = candidate;
                    reused = true;
                    deltaMessages = request.messages.slice(tailStart);
                    compactionNotice = "（此前对话在客户端已压缩或整理，下面从最新用户回合继续；Capy 线程已保留此前的完整上下文。）";
                    this.options.logger?.event?.("reuse_compaction_reconciled", { jamId: candidate.jamId, oldSentCount: candidate.sentCount, messages: request.messages.length, tail: tailLength });
                  }
                }
              }
              if (!reconciled) {
                this.options.conversations.drop(key);
                if (deltaConversation) {
                  reuseFailure = new CapyError("invalid_request", "conversation 对应的线程当前不可复用，请重发完整对话历史");
                  release();
                  release = () => {};
                  acquired = null;
                }
              }
            }
          }
        }
      }
      if (reuseFailure && !selfHealed)
        throw reuseFailure;
    }

    let thread;
    let finalized = false;
    let abandonThread = false;
    let completedNormally = false;
    let guardSticky = false;
    let heldToolEmitted = false;
    let interrupted = false;
    const finalizeThread = (keepForTool = false, keepForError = false) => {
      if (finalized)
        return;
      finalized = true;
      if (abandonThread) {
        if (reused && entry && !entry.dropped) {
          if (key)
            this.options.conversations?.dropIfCurrent(key, entry);
          else
            entry.dropped = true;
        }
        release();
        return;
      }
      const now = this.options.clock.now();
      const sentCountNow = request.messages.length;
      const prefixHashNow = hashMessages(request.messages);
      const errorSentCount = Math.max(0, request.messages.length - 1);
      const errorPrefixHash = hashMessages(request.messages.slice(0, errorSentCount));
      const needsProbe = keepForTool || keepForError ? true : run.toolCallDetected === true || run.needsProbe === true;
      let boundEntry = null;
      if (reused && entry && !entry.dropped) {
        const patch = { toolHash, modelId, needsProbe, heldTool: keepForTool, lastUsed: now };
        if (compactionNotice || keepForTool || (!keepForError && !run.reuseEntry && !run.deltaInput)) {
          patch.sentCount = sentCountNow;
          patch.prefixHash = prefixHashNow;
          patch.msgDigests = messageDigestsOf(request.messages);
        }
        if (key && this.options.conversations?.bindIfCurrent(key, entry, patch))
          boundEntry = entry;
        else if (!key) {
          Object.assign(entry, patch);
          boundEntry = entry;
        }
      } else if (!reused && reuseAllowed) {
        const bindKey = key || (!keepForError && run.responseId ? `resp:${run.responseId}` : "");
        if (bindKey && this.options.conversations) {
          const current = this.options.conversations.get(bindKey);
          if (!current || current.generation <= startGeneration) {
            const patch = {
              jamId: thread.id,
              accountKey: account,
              orgId: session.orgId,
              modelId,
              targetKey,
              target,
              useHeadless,
              sentCount: keepForError ? errorSentCount : sentCountNow,
              prefixHash: keepForError ? errorPrefixHash : prefixHashNow,
              msgDigests: messageDigestsOf(keepForError ? request.messages.slice(0, errorSentCount) : request.messages),
              toolHash,
              needsProbe,
              heldTool: keepForTool,
              lastUsed: now,
            };
            if (current && acquired && !acquired.busy && current === acquired.entry) {
              if (this.options.conversations.bindIfCurrent(bindKey, current, patch))
                boundEntry = current;
            } else {
              boundEntry = this.options.conversations.bind(bindKey, patch);
            }
          }
        }
      }
      if (!keepForError && run.responseId && this.options.conversations && boundEntry && !boundEntry.dropped)
        this.options.conversations.bindResponse(run.responseId, boundEntry);
      release();
    };
    try {
    let prompt = "";
    // 附件按消息归属投递：新建线程时随首条消息发送全部附件；复用线程时只发送本轮新增
    // 消息（deltaMessages）里的附件，历史图片已经在 Capy 线程上下文里，不再重复挂到新消息。
    // 兼容旧调用方直接传 run.files（视为全部属于本轮）。
    const fileEntries = Array.isArray(run.fileEntries)
      ? run.fileEntries.filter((entry) => entry && entry.file)
      : (Array.isArray(run.files) ? run.files.map((file) => ({ messageIndex: -1, file })) : []);
    const filesForTurn = () => {
      if (fileEntries.length === 0)
        return [];
      if (!reused || !Array.isArray(deltaMessages) || deltaMessages.length === 0)
        return fileEntries.map((entry) => entry.file);
      const deltaStart = Math.max(0, request.messages.length - deltaMessages.length);
      return fileEntries.filter((entry) => entry.messageIndex < 0 || entry.messageIndex >= deltaStart).map((entry) => entry.file);
    };
    // 复用线程时 Capy 已经持有自己上一轮的 assistant 回复；DSH 回传历史里的 assistant 文本
    // 回声不再重复发给它。去掉开头的 assistant 文本回声后，如果剩下的全是新的 user 消息，
    // 就直接发送用户原文（贴近原生对话），不再包成列表摘要。
    const followupMessages = (() => {
      if (!reused || run.deltaInput)
        return deltaMessages;
      let start = 0;
      while (start < deltaMessages.length) {
        const message = deltaMessages[start];
        if (message?.role === "assistant" && !(Array.isArray(message.toolCalls) && message.toolCalls.length > 0)) {
          start += 1;
          continue;
        }
        break;
      }
      return deltaMessages.slice(start);
    })();
    const userFollowupText = () => {
      if (followupMessages.length === 0 || !followupMessages.every((message) => message?.role === "user"))
        return "";
      return followupMessages.map((message) => textOfContent(message.content).trim()).filter(Boolean).join("\n\n");
    };
    const deltaText = () => userFollowupText() || buildDeltaPrompt(followupMessages, 0);
    const matchedToolResults = reused && entry ? matchedToolResultsOf(deltaMessages, entry.jamId) : [];
    const continuation = matchedToolResults.length > 0;
    if (reused && entry)
      this.options.logger?.event?.("reuse_continue", { jamId: entry.jamId, matched: matchedToolResults.length, pending: toolBridgeHub?.pendingFor(entry.jamId)?.length ?? 0, delta: deltaMessages.length });
    if (continuation && toolBridgeHub && realtimeAvailable)
      toolBridgeActive = true;
    if (reused) {
      if (continuation) {
        prompt = "";
      } else if (!nativeBridgePrimary && entry.toolHash && !toolHash) {
        if (run.reuseEntry || run.deltaInput) {
          prompt = deltaText();
          prompt += "\n\n（本轮未提供客户端工具，请直接回答。）";
        } else {
          reused = false;
          entry = null;
        }
      } else if (deltaMessages.length === 0) {
        if (run.reuseEntry)
          throw new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
        if (run.deltaInput && run.conversation?.conversationId)
          throw new CapyError("invalid_request", "conversation 对应的线程当前不可复用，请重发完整对话历史");
        reused = false;
        entry = null;
      } else if ((request.tools ?? []).length > 0) {
        prompt = userFollowupText() || buildDeltaPrompt(followupMessages, 0);
        if (toolInstruction && toolHash !== entry.toolHash)
          prompt += `\n\n${toolInstruction}`;
        else if (toolInstruction)
          prompt += `\n\n提醒：Capy 原生工具已禁用；请只用 JSON 信封 {"tool_calls":[...]} 调用客户端工具。`;
      } else {
        prompt = deltaText();
      }
      if (toolChoiceHint)
        prompt += `${prompt ? "\n\n" : ""}${toolChoiceHint}`;
    }
    if (!reused) {
      prompt = buildPrompt(request.messages, { toolInstruction: promptInstruction, nonce: this.options.ids.uuid() });
    }
    if (compactionNotice && reused)
      prompt = `${compactionNotice}${prompt ? `\n\n${prompt}` : ""}`;
    // 新线程在 promptInstruction 里已带工作目录说明；复用线程发送的是增量用户文本，单独补上。
    if (reused && !continuation && cwdNote)
      prompt = `${prompt ? `${prompt}\n\n` : ""}${cwdNote}`;
    if (prompt.length > PROMPT_CHAR_LIMIT)
      throw new CapyError("invalid_request", `提示词超过 ${PROMPT_CHAR_LIMIT} 字符上限，请缩短对话历史后重试`);

    if (reused) {
      if (continuation) {
        if (toolBridgeActive)
          this.registerBridgeContext(entry.jamId, session, jwt, request, clientTools, nativeToolBlockReason, bridgeClientRoot);
        thread = { id: entry.jamId, primaryMachine: { kind: "device" }, reused: true };
      } else {
      if (toolBridgeActive) {
        toolBridgeHub.failAll(entry.jamId, "调用方没有回传工具结果，请重新发起。");
        this.registerBridgeContext(entry.jamId, session, jwt, request, clientTools, nativeToolBlockReason, bridgeClientRoot);
      } else if (toolBridge) {
        nativeToolGuard?.block(entry.jamId, nativeToolBlockReason);
      } else {
        nativeToolGuard?.unblock(entry.jamId);
      }
      // 广告赞助模型的免费额度要求客户端“加载”线程广告。复用线程发新消息前先按官方客户端
      // 同样的方式 GET 一次线程广告（/jams/{jam}/ad），尽力而为：失败不阻断发送，只记日志。
      // 目的：避免官方客户端未打开该线程时，上游以「广告未加载」502 拦截最近的消息。
      if (adsModel)
        await this.preflightThreadAd(session, jwt, entry.jamId, run.signal);
      try {
        await this.options.app.sendMessage(jwt, session.orgId, entry.jamId, {
          text: prompt,
          modelId,
          ...run.reasoningMode ? { reasoningMode: run.reasoningMode } : {},
          ...filesForTurn().length > 0 ? { files: filesForTurn() } : {},
          clientKey: this.options.ids.uuid(),
        }, run.signal, session.clientId);
        thread = { id: entry.jamId, primaryMachine: { kind: "device" }, reused: true };
      } catch (error) {
        if (toolBridgeActive)
          toolBridgeHub.unregister(entry.jamId, "发送消息失败");
        if (toolBridge)
          nativeToolGuard?.unblock(entry.jamId);
        if (isReusableThreadError(error)) {
          if (key)
            this.options.conversations?.dropIfCurrent(key, entry);
          else if (entry)
            entry.dropped = true;
          acquired = null;
          release = () => {};
          reused = false;
          entry = null;
          if (run.reuseEntry)
            throw new CapyError("invalid_request", "previous_response_id 对应的线程已不存在，请重发完整对话历史");
          if (run.deltaInput && run.conversation?.conversationId)
            throw new CapyError("invalid_request", "conversation 对应的线程已不存在，请重发完整对话历史");
          prompt = buildPrompt(request.messages, { toolInstruction: promptInstruction, nonce: this.options.ids.uuid() });
        } else {
          throw error;
        }
      }
      }
    }
    if (!reused) {
      const jamId = `jam_${this.options.ids.ulid()}`;
      const requestId = this.options.ids.ulid();
      const create = async (promptVariant) => {
        if (toolBridgeActive)
          this.registerBridgeContext(jamId, session, jwt, request, clientTools, nativeToolBlockReason, bridgeClientRoot);
        else if (toolBridge)
          nativeToolGuard?.block(jamId, nativeToolBlockReason);
        if (useHeadless && workspace?.kind === "linked" && workspace.root)
          this.options.device.bindWorkspace?.(session, jamId, workspace.root);
        try {
          return await this.options.app.createJam(jwt, session.orgId, {
            jamId,
            requestId,
            clientKey: requestId,
            message: prompt,
            modelId,
            deviceId,
            ...projectId ? { projectId } : {},
            ...workspace ? { workspace } : {},
            ...run.reasoningMode ? { reasoningMode: run.reasoningMode } : {},
            ...filesForTurn().length > 0 ? { files: filesForTurn() } : {},
            ...promptVariant ? { promptVariant } : {}
          }, run.signal, session.clientId);
        } catch (error) {
          if (toolBridgeActive)
            toolBridgeHub.unregister(jamId, "创建线程失败");
          if (toolBridge)
            nativeToolGuard?.unblock(jamId);
          throw error;
        }
      };
      try {
        thread = await create(run.promptVariant);
      } catch (error) {
        if (isAccountSuspended(error)) {
          this.options.device.noteSuspended?.(session);
          throw error;
        }
        if (run.promptVariant === "minimal" && error instanceof CapyError && error.status === 403) {
          run.onVariantFallback?.();
          try {
            thread = await create();
          } catch (fallbackError) {
            if (isAccountSuspended(fallbackError))
              this.options.device.noteSuspended?.(session);
            throw fallbackError;
          }
        } else {
          throw error;
        }
      }
    }
    if (thread.primaryMachine.kind !== "device") {
      throw new CapyError("upstream_unavailable", "Capy 没有把线程放到设备（返回了云端机器）");
    }
    run.onThread?.(thread);
    if (run.signal?.aborted) {
      try {
        await this.options.app.interruptJam(jwt, session.orgId, thread.id, undefined, session.clientId);
      } catch {}
      throw new DOMException("Aborted", "AbortError");
    }
    let detailPromise = null;
    if (!reused) {
      const createBlocked = askError(thread);
      if (createBlocked)
        throw createBlocked;
      if (thread.ask === undefined) {
        detailPromise = this.options.app.getJam(jwt, session.orgId, thread.id, run.signal, session.clientId)
          .catch((error) => {
            if (isAccountSuspended(error))
              this.options.device.noteSuspended?.(session);
            throw error;
          });
      }
    }
    const realtime = this.options.realtime;
    let realtimeIterator = null;
    let realtimeFirst = null;
    let toolBridgeSession = null;
    if (toolBridgeActive && realtime) {
      toolBridgeSession = toolBridgeHub.sessionFor(thread.id, {
        realtime,
        token: jwt,
        refreshToken: () => this.sessionJwt(session, run.signal),
      });
      if (continuation) {
        await toolBridgeSession.waitSubscribed();
        const newUserText = deltaMessages
          .filter((message) => message.role === "user" && !isToolImageEcho(message))
          .map((message) => textOfContent(message.content).trim())
          .filter(Boolean)
          .join("\n\n");
        const pendingImages = toolImagesOf(deltaMessages);
        // 只应清理「上一轮回复里真正交给客户端、但客户端没执行」的调用。
        // Capy 可能在上一次响应返回后又陆续发出同一批并行调用（间隔超过 batchMs），
        // 它们还挂在 pending 里等待下一轮 held_tool 交付；此时绝不能当成“未执行”fail 掉。
        const deliveredCallIds = new Set();
        for (const message of deltaMessages) {
          if (message.role !== "assistant" || !Array.isArray(message.toolCalls))
            continue;
          for (const call of message.toolCalls) {
            if (call?.id)
              deliveredCallIds.add(call.id);
          }
        }
        const settled = new Set();
        matchedToolResults.forEach((message, index) => {
          const content = textOfContent(message.content);
          const suffix = index === matchedToolResults.length - 1 && newUserText
            ? `\n\nThe user added a message meanwhile:\n${newUserText}`
            : "";
          const pending = toolBridgeHub.findByCallId?.(message.toolCallId);
          const images = pending?.image && pendingImages.length > 0 ? [pendingImages.shift()] : [];
          toolBridgeHub.settle(thread.id, message.toolCallId, {
            content: `${content}${suffix}`,
            isError: message.isError === true,
            ...images.length > 0 ? { images } : {},
          });
          settled.add(message.toolCallId);
        });
        for (const pending of toolBridgeHub.pendingFor(thread.id)) {
          if (!settled.has(pending.callId) && deliveredCallIds.has(pending.callId))
            toolBridgeHub.fail(thread.id, pending.callId, "这个调用没有被调用方执行，请重新发起。");
        }
      }
    } else if (realtime) {
      realtimeIterator = realtime.stream({
        token: jwt,
        refreshToken: () => this.sessionJwt(session, run.signal),
        jamId: thread.id,
        signal: run.signal
      })[Symbol.asyncIterator]();
      realtimeFirst = realtimeIterator.next();
      realtimeFirst.catch(() => {});
    }
    if (detailPromise) {
      let detail;
      try {
        detail = await detailPromise;
      } catch (error) {
        await realtimeIterator?.return?.();
        if (toolBridgeSession) {
          toolBridgeHub.closeSession(thread.id);
          toolBridgeHub.unregister(thread.id, "读取线程失败");
          nativeToolGuard?.unblock(thread.id);
        }
        throw error;
      }
      const blocked = askError(detail);
      if (blocked) {
        await realtimeIterator?.return?.();
        if (toolBridgeSession) {
          toolBridgeHub.closeSession(thread.id);
          toolBridgeHub.unregister(thread.id, "线程阻塞");
          nativeToolGuard?.unblock(thread.id);
        }
        throw blocked;
      }
    }
    try {
      if (realtime) {
        let emitted = false;
        let emittedText = false;
        let reasoningText = "";
        let nativeToolSeen = false;
        let nativeToolCount = 0;
        const interruptThread = async () => {
          try {
            const interruptSignal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
              ? AbortSignal.timeout(5000)
              : undefined;
            await this.options.app.interruptJam(jwt, session.orgId, thread.id, interruptSignal, session.clientId);
            interrupted = true;
            return true;
          } catch {
            return false;
          }
        };
        const promoteReasoning = () => {
          if (nativeToolSeen || emittedText || !reasoningText)
            return false;
          emittedText = true;
          return true;
        };
        const finishWithReasoning = function* (needsProbe = false) {
          if (toolChoiceRequired) {
            yield { type: "error", error: toolChoiceMiss() };
            return;
          }
          if (needsProbe)
            run.needsProbe = true;
          completedNormally = true;
          finalizeThread();
          yield { type: "delta", text: reasoningText, fallback: true };
          yield { type: "done" };
        };
        const fallbackTimers = new Set();
        const clearFallbackTimers = () => {
          for (const timer of fallbackTimers)
            clearTimeout(timer);
          fallbackTimers.clear();
        };
        const emitHeldCalls = function* (calls) {
          clearFallbackTimers();
          heldToolEmitted = true;
          run.needsProbe = true;
          completedNormally = true;
          finalizeThread(true);
          yield { type: "tool", calls };
        };
        try {
          const events = toolBridgeSession
            ? toolBridgeSession.queue
            : (async function* () {
                try {
                  const step = await realtimeFirst;
                  if (step.done)
                    return;
                  yield step.value;
                  for (;; ) {
                    const next = await realtimeIterator.next();
                    if (next.done)
                      return;
                    yield next.value;
                  }
                } finally {
                  await realtimeIterator.return?.();
                }
              })();
          const watchedEvents = useHeadless && typeof this.options.device?.peek === "function"
            ? this.watchDeviceStall(events, session)
            : events;
          for await (const event of watchedEvents) {
            if (event.type === "usage") {
              recordUsage(event.usage);
              continue;
            }
            if (event.type === "held_tool") {
              const calls = Array.isArray(event.calls) ? event.calls.filter((call) => call && typeof call.name === "string") : [];
              if (calls.length === 0)
                continue;
              yield* emitHeldCalls(calls);
              return;
            }
            if (event.type === "native_tool_fallback") {
              if (heldToolEmitted || request.toolChoice === "none")
                continue;
              abandonThread = true;
              const call = nativeToolCallOf(event.name, event.input, clientToolNames);
              const forced = forcedToolName(request.toolChoice);
              if (call && forced && call.name !== forced)
                continue;
              if (call) {
                if (!await interruptThread())
                  guardSticky = true;
                completedNormally = true;
                finalizeThread();
                yield { type: "tool", calls: [call] };
                return;
              }
              if (nativeToolCount > NATIVE_TOOL_LIMIT) {
                abandonThread = false;
                if (!await interruptThread())
                  guardSticky = true;
                this.options.logger?.event?.("native_tool_guard_triggered", { tool: event.name });
                yield { type: "error", error: new CapyError("upstream_unavailable", `模型连续调用 Capy 内置工具（${event.name}），已中止线程；请重试`) };
                return;
              }
              continue;
            }
            if (event.type === "native_tool") {
              // 原生工具桥主轨下，execute 是云端编排层、bash/read/write 等由设备隧道
              // /v1/invocations 触发 hold/settle；realtime 上的这些 native_tool 只是通知，
              // 一律忽略，不计数不熔断，避免正常工具链被误判为"连续调用内置工具"。
              if (nativeBridgePrimary && (event.name === "execute" || isBridgeableHandler(event.name)))
                continue;
              nativeToolSeen = true;
              nativeToolCount += 1;
              run.needsProbe = true;
              if (toolBridgeActive) {
                // 所有被计数的 native_tool（含主轨下未桥接的名字）都必须在超过上限时熔断；
                // 之前只在可桥接分支检查，导致主轨下未桥接工具可无限重试/30s 挂起。
                if (nativeToolCount > NATIVE_TOOL_LIMIT) {
                  if (!await interruptThread())
                    guardSticky = true;
                  this.options.logger?.event?.("native_tool_guard_triggered", { tool: event.name });
                  yield { type: "error", error: new CapyError("upstream_unavailable", `模型连续调用 Capy 内置工具（${event.name}），已中止线程；请重试`) };
                  return;
                }
                if (isBridgeableHandler(event.name) || event.name === "execute")
                  continue;
                if (nativeBridgePrimary)
                  continue;
                const timer = setTimeout(() => {
                  fallbackTimers.delete(timer);
                  toolBridgeSession?.push({ type: "native_tool_fallback", name: event.name, input: event.input });
                }, 150);
                timer.unref?.();
                fallbackTimers.add(timer);
                continue;
              }
              abandonThread = true;
              const call = nativeToolCallOf(event.name, event.input, clientToolNames);
              if (call) {
                if (!await interruptThread())
                  guardSticky = true;
                completedNormally = true;
                finalizeThread();
                yield { type: "tool", calls: [call] };
                return;
              }
              if (nativeToolCount > NATIVE_TOOL_LIMIT) {
                abandonThread = false;
                if (!await interruptThread())
                  guardSticky = true;
                this.options.logger?.event?.("native_tool_guard_triggered", { tool: event.name });
                yield { type: "error", error: new CapyError("upstream_unavailable", `模型连续调用 Capy 内置工具（${event.name}），已中止线程；请重试`) };
                return;
              }
              continue;
            }
            if (event.type === "reasoning") {
              emitted = true;
              reasoningText += event.text;
              yield event;
              continue;
            }
            if (event.type === "delta") {
              emitted = true;
              emittedText = true;
              yield event;
              continue;
            }
            if (event.type === "done") {
              clearFallbackTimers();
              if (!heldToolEmitted && toolBridgeActive) {
                const calls = toolBridgeHub.flushHeld(thread.id);
                if (calls.length > 0) {
                  yield* emitHeldCalls(calls);
                  return;
                }
              }
              if (!emitted)
                break;
              if (promoteReasoning()) {
                yield* finishWithReasoning();
                return;
              }
              if (nativeToolSeen && !emittedText) {
                yield { type: "error", error: new CapyError("upstream_unavailable", "模型只调用了 Capy 内置工具，没有返回客户端工具调用或正文") };
                return;
              }
              if (toolChoiceRequired) {
                yield { type: "error", error: toolChoiceMiss() };
                return;
              }
              completedNormally = true;
              finalizeThread();
              yield event;
              return;
            }
            if (event.type === "failed") {
              clearFallbackTimers();
              const failure = await this.jamFailure(jwt, session.orgId, thread.id, run.signal, session.clientId);
              if (isEmptyReplyError(failure) && promoteReasoning()) {
                yield* finishWithReasoning(true);
                return;
              }
              yield {
                type: "error",
                error: failure ?? new CapyError("upstream_error", "Capy 线程失败，但没有返回错误详情")
              };
              return;
            }
            if (event.type === "error") {
              clearFallbackTimers();
              if (isEmptyReplyError(event.error) && promoteReasoning()) {
                yield* finishWithReasoning(true);
                return;
              }
              if (isAccountSuspended(event.error))
                this.options.device.noteSuspended?.(session);
              yield event;
              return;
            }
            yield event;
          }
          clearFallbackTimers();
          if (emitted) {
            if (promoteReasoning()) {
              yield* finishWithReasoning();
              return;
            }
            if (nativeToolSeen && !emittedText) {
              yield { type: "error", error: new CapyError("upstream_unavailable", "模型只调用了 Capy 内置工具，没有返回客户端工具调用或正文") };
              return;
            }
            if (toolChoiceRequired) {
              yield { type: "error", error: toolChoiceMiss() };
              return;
            }
            completedNormally = true;
            finalizeThread();
            yield { type: "done" };
            return;
          }
          if (reused) {
            yield { type: "error", error: new CapyError("upstream_unavailable", "实时流在完成前中断") };
            return;
          }
        } catch (error) {
          clearFallbackTimers();
          if (isAbort(error))
            throw error;
          if (isEmptyReplyError(error) && promoteReasoning()) {
            yield* finishWithReasoning(true);
            return;
          }
          if (emitted) {
            if (isAccountSuspended(error))
              this.options.device.noteSuspended?.(session);
            yield {
              type: "error",
              error: error instanceof CapyError ? error : new CapyError("upstream_unavailable", errorMessage(error), { cause: error })
            };
            return;
          }
          if (reused) {
            yield {
              type: "error",
              error: error instanceof CapyError ? error : new CapyError("upstream_unavailable", errorMessage(error), { cause: error })
            };
            return;
          }
        }
      }
      if (reused) {
        yield { type: "error", error: new CapyError("upstream_unavailable", "复用线程需要实时流") };
        return;
      }
      const normalizer = new PublicSseNormalizer;
      for await (const frame of this.options.publicApi.streamThread(session.accessToken, thread.id, run.signal)) {
        for (const event of normalizer.push(frame))
          yield event;
        if (normalizer.completed)
          break;
      }
      if (!normalizer.text && !normalizer.hasError) {
        const failure = await this.jamFailure(jwt, session.orgId, thread.id, run.signal, session.clientId);
        if (failure) {
          yield { type: "error", error: failure };
          return;
        }
      }
      const finishEvents = normalizer.finish();
      for (const event of finishEvents) {
        if (event.type === "done") {
          completedNormally = true;
          finalizeThread();
        }
        yield event;
      }
    } catch (error) {
      if (error instanceof CapyError) {
        yield { type: "error", error };
        return;
      }
      if (isAbort(error))
        throw error;
      yield {
        type: "error",
        error: new CapyError("upstream_unavailable", errorMessage(error), { cause: error })
      };
    } finally {
      const activeJamId = thread?.id || entry?.jamId || "";
      if (completedNormally || run.toolCallDetected) {
        finalizeThread();
      } else if (abandonThread) {
        abandonThread = false;
        if (reused && entry && !entry.dropped) {
          run.needsProbe = true;
          finalizeThread(false, true);
        } else if (thread?.id && thread.primaryMachine?.kind === "device") {
          run.needsProbe = true;
          finalizeThread(false, true);
        } else {
          finalizeThread();
        }
      } else if (reused && entry && !entry.dropped) {
        run.needsProbe = true;
        finalizeThread(false, true);
      } else if (thread?.id && thread.primaryMachine?.kind === "device") {
        run.needsProbe = true;
        finalizeThread(false, true);
      } else if (reused) {
        if (key)
          this.options.conversations?.dropIfCurrent(key, entry);
        else if (entry)
          entry.dropped = true;
      }
      release();
      if (!completedNormally && activeJamId && !interrupted) {
        try {
          const interruptSignal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(5000) : undefined;
          await this.options.app.interruptJam(jwt, session.orgId, activeJamId, interruptSignal, session.clientId);
        } catch {
          guardSticky = true;
        }
      }
      if (toolBridgeActive) {
        if (toolBridgeSession && activeJamId)
          toolBridgeHub.closeSession(activeJamId);
        if (!heldToolEmitted && activeJamId) {
          toolBridgeHub.unregister(activeJamId, "工具桥已关闭");
          if (!guardSticky)
            nativeToolGuard?.unblock(activeJamId);
        }
      } else if (activeJamId && !guardSticky) {
        nativeToolGuard?.unblock(activeJamId);
      }
    }
    } catch (error) {
      if (!completedNormally && !run.toolCallDetected && !abandonThread) {
        if (reused && entry && !entry.dropped) {
          run.needsProbe = true;
          finalizeThread(false, true);
        } else if (thread?.id && thread.primaryMachine?.kind === "device") {
          run.needsProbe = true;
          finalizeThread(false, true);
        }
      }
      if (thread?.id && !heldToolEmitted) {
        if (toolBridgeActive) {
          toolBridgeHub?.closeSession?.(thread.id);
          toolBridgeHub?.unregister?.(thread.id, "请求失败");
        }
        if (!guardSticky)
          nativeToolGuard?.unblock(thread.id);
      }
      release();
      throw error;
    }
  }
  // 无头设备掉线时 Capy 会把线程挂起等重连：实时流既不发事件也不发 turn-end/run-end，
  // 网关只能无限等待（实测挂 11 分钟到用户取消）。这里在设备确认离线且流静默超过宽限期时
  // 产出一个 error 事件结束本次流；其余时间原样透传事件。
  async* watchDeviceStall(events, session) {
    const graceMs = Number(this.options.deviceOfflineGraceMs) > 0
      ? Number(this.options.deviceOfflineGraceMs)
      : DEFAULT_DEVICE_OFFLINE_GRACE_MS;
    const probeEveryMs = Math.max(20, Math.min(5000, Math.floor(graceMs / 3)));
    let lastActivityAt = Date.now();
    let offlineSince = 0;
    let offlineDevice = "";
    let timer = null;
    let pending = null;
    const iterator = events[Symbol.asyncIterator]();
    try {
      for (;; ) {
        if (!pending)
          pending = iterator.next();
        const waited = pending.then((step) => ({ step }), (error) => ({ error }));
        // 若本轮先被定时器唤醒而提前退出，之后 pending 才拒绝也不能变成未处理拒绝。
        waited.catch(() => {});
        const outcome = await Promise.race([
          waited,
          new Promise((resolve) => {
            timer = setTimeout(() => { timer = null; resolve({ tick: true }); }, probeEveryMs);
          })
        ]);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (outcome.tick) {
          let info = null;
          try {
            info = this.options.device.peek(session);
          } catch {}
          // id 为空是“尚未连过设备”的占位读数，不是掉线信号。
          if (info && info.connected === false && info.id) {
            const now = Date.now();
            if (!offlineSince) {
              offlineSince = now;
              offlineDevice = info.name || info.id || "";
            }
            // 设备离线与流静默都要超过宽限期才中止：掉线瞬间可能还有尾部事件在流。
            if (now - offlineSince >= graceMs && now - Math.max(lastActivityAt, offlineSince) >= graceMs) {
              const label = offlineDevice ? `（${offlineDevice}）` : "";
              this.options.logger?.event?.("device_stall_aborted", { device: offlineDevice });
              yield { type: "error", error: new CapyError("upstream_unavailable", `无头设备${label}已掉线，Capy 线程在等待设备重连，本次请求已中止。设备会自动重连；恢复后请重试。`) };
              return;
            }
          } else {
            offlineSince = 0;
            offlineDevice = "";
          }
          continue;
        }
        pending = null;
        if (outcome.error)
          throw outcome.error;
        if (outcome.step.done)
          return;
        lastActivityAt = Date.now();
        offlineSince = 0;
        yield outcome.step.value;
      }
    } finally {
      if (timer)
        clearTimeout(timer);
      try {
        void iterator.return?.();
      } catch {}
    }
  }
  async threadState(jwt, orgId, jamId, signal, clientId = "") {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (signal?.aborted)
        return "aborted";
      let detail = null;
      try {
        detail = await this.options.app.getJam(jwt, orgId, jamId, signal, clientId);
      } catch (error) {
        if (error instanceof CapyError && (error.status === 404 || error.status === 410 || error.detail === "missing" || /NotFound|missing/iu.test(String(error.detail ?? ""))))
          return "missing";
        // 限流/鉴权失败必须原样上抛（带 retryAfter），不能在探测循环里被吞成 busy 再放大重试。
        if (error instanceof CapyError && (error.status === 429 || error.status === 401 || error.status === 403 || error.code === "rate_limited" || error.retryAfterMs != null))
          throw error;
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt + Math.floor(Math.random() * 100)));
          continue;
        }
        return "busy";
      }
      if (!detail)
        return "missing";
      const status = String(detail.status ?? "").toLowerCase();
      const runStatus = String(detail.runStatus ?? "").toLowerCase();
      if (status === "failed" || runStatus === "failed")
        return "failed";
      if (status === "waiting" || runStatus === "waiting")
        return "waiting";
      const terminal = (value) => value === "idle" || value === "done" || value === "aborted" || value === "cancelled" || value === "canceled" || value === "interrupted";
      const running = (value) => value === "working" || value === "running";
      if (terminal(status) || terminal(runStatus)) {
        if (!running(status) && !running(runStatus))
          return "idle";
      }
      if (attempt < 9)
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return "busy";
  }
  async waitForIdle(jwt, orgId, jamId, signal, clientId = "") {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (signal?.aborted)
        return false;
      const detail = await this.options.app.getJam(jwt, orgId, jamId, signal, clientId).catch(() => null);
      const status = String(detail?.status ?? "").toLowerCase();
      const runStatus = String(detail?.runStatus ?? "").toLowerCase();
      if (!detail || status === "failed" || status === "waiting" || runStatus === "failed" || runStatus === "waiting")
        return false;
      const idle = (value) => value === "idle" || value === "done";
      if ((idle(status) || idle(runStatus)) && status !== "working" && status !== "running" && runStatus !== "running" && runStatus !== "working")
        return true;
      if (attempt < 9)
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  }
  async jamFailure(jwt, orgId, jamId, signal, clientId = "") {
    const detail = await this.options.app.getJam(jwt, orgId, jamId, signal, clientId).catch(() => null);
    const blocked = askError(detail);
    if (blocked)
      return blocked;
    const status = String(detail?.status ?? "").toLowerCase();
    const runStatus = String(detail?.runStatus ?? "").toLowerCase();
    if (status !== "failed" && runStatus !== "failed")
      return null;
    const events = await this.options.app.getJamEvents(jwt, orgId, jamId, signal, clientId).catch(() => []);
    for (const event of [...events].reverse()) {
      if (event.kind !== "error")
        continue;
      const code = event.payload?.code ?? "";
      const message = event.payload?.message ?? "Capy 线程失败";
      return mapJamError(code, message);
    }
    return new CapyError("upstream_error", "Capy 线程失败，但没有返回错误详情");
  }
  // 读取线程广告（广告赞助模型的展示凭据），对应官方客户端打开线程时的 GET /ad。
  // 只用于广告模型的复用线程预检；结果只记是否成功与字段数，不记录广告内容。
  async preflightThreadAd(session, jwt, jamId, signal) {
    const app = this.options.app;
    if (!app || typeof app.getThreadAd !== "function")
      return null;
    try {
      const ad = await app.getThreadAd(jwt, session.orgId, jamId, signal, session.clientId);
      const fields = ad && typeof ad === "object" && !Array.isArray(ad) ? Object.keys(ad).length : 0;
      this.options.logger?.event?.("thread_ad_preflight", { jamId, ok: true, fields });
      return ad;
    } catch (error) {
      if (isAbort(error))
        throw error;
      this.options.logger?.event?.("thread_ad_preflight", { jamId, ok: false, error: errorMessage(error).slice(0, 200) });
      return null;
    }
  }
  async cancel(session, jamId) {
    try {
      this.options.toolBridge?.cancel(jamId);
      this.options.nativeToolGuard?.unblock(jamId);
      const jwt = await this.sessionJwt(session);
      await this.options.app.interruptJam(jwt, session.orgId, jamId, undefined, session.clientId);
    } catch {}
  }
  async sessionJwt(session, signal) {
    const key = `${accountKey(session)}:${session.clerk.sessionId}`;
    const hit = this.jwtCache.get(key);
    const now = this.options.clock.now();
    if (hit) {
      if (hit.expiresAt > now)
        return hit.jwt;
      this.jwtCache.delete(key);
    }
    const inflight = this.jwtInflight.get(key);
    if (inflight)
      return await inflight;
    const task = (async () => {
      const jwt = await this.options.app.sessionJwt(session.clerk, signal);
      while (this.jwtCache.size >= MAX_JWT_ENTRIES) {
        const oldest = this.jwtCache.keys().next().value;
        if (oldest === undefined)
          break;
        this.jwtCache.delete(oldest);
      }
      this.jwtCache.set(key, { jwt, expiresAt: this.options.clock.now() + JWT_TTL_MS });
      return jwt;
    })();
    this.jwtInflight.set(key, task);
    try {
      return await task;
    } finally {
      if (this.jwtInflight.get(key) === task)
        this.jwtInflight.delete(key);
    }
  }
}
function targetKeyOf(target) {
  if (!target)
    return "";
  return JSON.stringify({
    projectId: target.projectId ?? "",
    deviceId: target.deviceId ?? "",
    workspace: target.workspace ?? null,
  });
}
function isReusableThreadError(error) {
  if (!(error instanceof CapyError))
    return false;
  if (error.kind === "model_not_found")
    return false;
  const detail = typeof error.detail === "string" ? error.detail : "";
  if (/model/iu.test(detail) && /notfound|missing/iu.test(detail))
    return false;
  if (error.status === 404 || error.status === 410)
    return true;
  return /JamNotFound|ThreadNotFound|missing/iu.test(detail);
}
function askError(detail) {
  const ask = detail?.ask;
  if (!ask)
    return null;
  if (ask.kind === "credits") {
    return new CapyError("insufficient_quota", ask.text || "Capy 额度不足");
  }
  if (ask.kind === "desktop") {
    return new CapyError("upstream_unavailable", ask.text || "Capy 线程需要人工/桌面端操作");
  }
  return new CapyError("upstream_error", ask.text || `Capy 线程阻塞：${ask.kind}`);
}
function isEmptyReplyError(error) {
  if (!error)
    return false;
  const parts = [error.message, error.detail, error.code].filter((value) => typeof value === "string");
  return /empty reply|answered nothing|empty[_-]?(?:turn|reply)/iu.test(parts.join(" "));
}
function mapJamError(code, message) {
  if (isAdsNotLoadedMessage(message))
    return adsNotLoadedError();
  if (code === "region_unsupported")
    return new CapyError("region_unsupported", message, { detail: code });
  if (code === "unauthorized")
    return new CapyError("session_expired", message, { detail: code });
  if (code === "forbidden")
    return new CapyError("upstream_error", message, { status: 403, detail: code });
  if (code === "rate_limited")
    return new CapyError("rate_limited", message, { detail: code });
  if (/quota|credit/iu.test(code))
    return new CapyError("insufficient_quota", message, { detail: code });
  if (/ModelSelection/iu.test(code))
    return new CapyError("model_not_found", message, { detail: code });
  return new CapyError("upstream_error", message, { detail: code });
}
function isAbort(error) {
  return error instanceof DOMException && error.name === "AbortError";
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
const NATIVE_TOOL_LIMIT = 5;
function nativeToolCallOf(name, input, clientToolNames) {
  const params = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  if (name === "execute" && clientToolNames.has("execute")) {
    const code = typeof params.code === "string" ? rewriteCapyTools(params.code) : "";
    if (!code.trim())
      return null;
    return { name: "execute", arguments: JSON.stringify({ ...params, code }) };
  }
  if (clientToolNames.has(name))
    return { name, arguments: JSON.stringify(params) };
  if (!clientToolNames.has("execute"))
    return null;
  const code = nativeToolCode(name, params);
  return code ? { name: "execute", arguments: JSON.stringify({ code }) } : null;
}
