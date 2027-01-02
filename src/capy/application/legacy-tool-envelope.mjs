import { CapyError } from "../domain/errors.mjs";
import { digest } from "./history-digest.mjs";
import { toolChoiceDirective, toolChoiceRequiresCall } from "./thread-ops.mjs";
import { clientToolHint, forcedToolName, parseClientTools } from "./tool-bridge.mjs";

const UNMAPPED = "该工具未映射到客户端，无法在本机执行。请改用客户端声明的工具，或直接回答。";

// 回填可能沿用本 jam 原有的工具表，注册后才能确定实际的禁用文案。
export function bridgeContextBlockReason(options, tools, reason) {
  if (options.nativeBridgePrimary !== false) return UNMAPPED + clientToolHint(tools);
  const names = tools.map(tool => tool.name);
  return names.length
    ? `Capy 内置工具在本轮已禁用：客户端提供了自己的工具（${names.join(", ")}），请通过 JSON 信封调用它们，不要调用 Capy 原生工具。`
    : reason;
}

// 仅显式关闭原生桥、没有装配桥的兼容调用方或关闭实时通道时才生成旧信封。
// 本轮的原生调用经设备隧道交付，动态工具由 mcp_sync 的常驻代理提供。
export function resolveToolTrackStrategy({ options, request, run = {} }) {
  const realtimeClient = options.realtime;
  const realtimeAvailable = Boolean(realtimeClient)
    && (typeof realtimeClient.isAvailable !== "function" || realtimeClient.isAvailable());
  const toolBridgeHub = options.toolBridge;
  const requestNo = toolBridgeHub?.nextRequest?.();
  const clientTools = parseClientTools(request.tools ?? []);
  const clientToolNames = new Set(clientTools.map((tool) => tool.name));
  const toolBridge = clientToolNames.size > 0;
  const nativeEnabled = options.nativeBridgePrimary !== false && Boolean(toolBridgeHub);
  if (nativeEnabled && toolBridge && realtimeClient && !realtimeAvailable)
    throw new CapyError("upstream_unavailable", "Capy 实时通道暂时不可用，请稍后重试");
  const nativeBridgePrimary = nativeEnabled && toolBridge && realtimeAvailable;
  const legacy = !nativeEnabled || !realtimeClient;
  const toolInstruction = legacy && options.toolsEnabled
    ? options.tools.instruction(request.tools ?? [], request.toolChoice, request.parallelToolCalls !== false)
    : "";
  const toolHash = toolInstruction ? digest(`legacy-tool-instruction:v1\n${toolInstruction}`) : "";
  const toolChoiceHint = nativeBridgePrimary && options.toolsEnabled ? toolChoiceDirective(request.toolChoice) : "";
  const responseDirective = typeof request.responseDirective === "string" ? request.responseDirective.trim() : "";
  const bridgeClientRoot = typeof run.clientWorkDir === "string" ? run.clientWorkDir.trim() : "";
  // 工作目录与本轮约束不属于工具表，不能影响复用时的 toolHash。
  const cwdNote = bridgeClientRoot
    ? `工作目录说明：本会话的命令和文件相对路径实际以 ${bridgeClientRoot} 为根（客户端工作目录）；Capy 环境说明里若出现临时 worktree 根目录，桥接执行时已重定向到该目录。除非用户明确指定其他路径，新建的脚本、中间产物和输出文件请优先放在当前工作目录内，不要写到 ~/.capy/work。`
    : "";
  // 工具表按线程及 toolHash 管理。本轮约束随每条新消息发送，不写入工具结果。
  const turnInstruction = [toolChoiceHint, responseDirective, cwdNote].filter(Boolean).join("\n");
  const promptInstruction = [toolInstruction, turnInstruction].filter(Boolean).join("\n");
  const forcedName = forcedToolName(request.toolChoice);
  const required = toolChoiceRequiresCall(request.toolChoice);
  const enabled = options.toolsEnabled !== false && clientTools.length > 0 && request.toolChoice !== "none";
  const mode = !enabled ? "disabled" : nativeBridgePrimary ? "native" : legacy ? "legacy" : "disabled";
  const parallel = request.parallelToolCalls !== false;
  const strategy = {
    mode,
    acceptTextEnvelope: mode === "legacy",
    allowNewCalls: mode !== "disabled" && !run.recoveryTextOnly,
    allowedNames: clientTools.map(tool => tool.name),
    forcedName,
    required,
    parallel,
  };
  run.toolTrackStrategy = strategy;
  run.legacyToolEnvelope = strategy.mode === "legacy" && strategy.acceptTextEnvelope;
  const toolChoiceRequired = mode !== "disabled" && required;
  const toolChoiceMiss = () => {
    return new CapyError("invalid_request", forcedName ? `本轮 tool_choice 指定必须调用工具 "${forcedName}"，但模型没有返回该工具调用；请重试` : "本轮 tool_choice=required 要求调用工具，但模型只返回了文本；请重试");
  };
  const nativeToolBlockReason = !toolBridge
    ? ""
    : nativeBridgePrimary
      ? UNMAPPED + clientToolHint(clientTools) + "不要使用 execution:\"background\"/\"detached\" 或 wait。工具桥不可用时请直接结束回答，等待客户端重试，不要反复更换参数重试工具。"
      : `Capy 内置工具在本轮已禁用：客户端提供了自己的工具（${[...clientToolNames].join(", ")}），必须通过 JSON 信封调用它们。不要调用 execute/read/write/edit/bash/wait 等 Capy 原生工具。请只回复一个 JSON 对象：{"tool_calls":[{"name":"<客户端工具名>","arguments":{...}}]}。`;

  // 回填可省略 tools，也可显式撤销后续调用。仍须处理原桥已交付的结果。
  function delivery(toolBridgeActive, continuation) {
    const active = toolBridgeActive || Boolean(continuation && toolBridgeHub && realtimeAvailable);
    return { toolBridgeActive: active, nativeBridgeEvents: active && nativeEnabled };
  }

  return {
    realtimeClient, realtimeAvailable, requestNo, toolBridgeHub, toolBridge, bridgeClientRoot,
    clientTools, clientToolNames, nativeBridgePrimary, nativeToolBlockReason, delivery,
    toolInstruction, toolHash, turnInstruction, promptInstruction, responseDirective, cwdNote,
    toolChoiceRequired, toolChoiceMiss, toolTrackStrategy: strategy,
  };
}

export function validateToolTrackCalls(strategy, calls, { recoveryTextOnly = false } = {}) {
  if (!strategy || !Array.isArray(calls) || calls.length === 0)
    return new CapyError("invalid_request", "工具调用为空，未交付工具。请重试");
  if (recoveryTextOnly || strategy.mode === "disabled" || !strategy.allowNewCalls)
    return new CapyError("invalid_request", "恢复首轮或本轮策略不允许交付工具调用。请先核实旧操作");
  const allowed = new Set(strategy.allowedNames ?? []);
  for (const call of calls) {
    const name = typeof call?.name === "string" ? call.name.trim() : "";
    if (!name || !allowed.has(name))
      return new CapyError("invalid_request", `工具调用名称不在本轮声明范围内：${name || "(空)"}`);
    if (strategy.forcedName && name !== strategy.forcedName)
      return new CapyError("invalid_request", `tool_choice 指定了 ${strategy.forcedName}，不能交付 ${name}`);
  }
  if (!strategy.parallel && calls.length > 1)
    return new CapyError("invalid_request", "parallel_tool_calls=false 时旧信封只能包含一个工具调用");
}
