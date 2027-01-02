import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { textOfContent } from "../domain/chat.mjs";
import { InvocationRegistry, settlementReason } from "./invocations.mjs";
import { JamSession } from "./jam-session.mjs";
import {
  PROXY_TOOL_NAME, buildClientCall, buildProxyCall, checkClientRead, coAuthorGuardPolicy, forcedToolName,
  describeClientTool, isBridgeableHandler, isExtraClientTool, isImagePath, isProxyToolName,
  matchClientTool, mediaReadPathKey, namedClientTool, parseProxyArguments, readMediaCandidate, remoteAttachmentReason,
  summarizeShellCommand,
} from "./tool-mapping.mjs";
import {
  DEFAULT_MCP_RESULT_MAX_CHARS, UNRETURNED_TOOL_CAUTION, failureResult, inferToolError,
  ok, shapeClientResult, shapeImageResult, toolErrorStatus, toolTimeoutMessage,
} from "./tool-result-shaper.mjs";

// 保留原工具桥入口，供设备隧道、会话和协议适配器继续使用。
export {
  BRIDGEABLE, PROXY_TOOL_DEFINITION, PROXY_TOOL_NAME, buildClientCall, forcedToolName,
  READ_SHELL_FALLBACK_KIND,
  isBridgeableHandler, isExtraClientTool, matchClientTool, mcpToolsOf, nativeToolCode, readMediaDeclaration,
  parseClientTools, redirectWorktreePathInCommand, rewriteCapyTools, rewritePatchPaths,
  stripCapyCoAuthorGuard, summarizeShellCommand, wrapPosixForPowerShell,
} from "./tool-mapping.mjs";
export {
  DEFAULT_MCP_RESULT_MAX_CHARS, UNRETURNED_TOOL_CAUTION, inferToolError,
  shapeClientResult, toolTimeoutMessage, truncateToolText,
} from "./tool-result-shaper.mjs";

const SERIAL_TOOL_HINT = "parallel_tool_calls=false，本轮只发一个调用。当前已有工具在处理，请等待结果返回后再发起下一项。";
const FILE_HANDLERS = new Set(["read", "file_read", "write", "file_write", "edit", "apply_patch"]);
const TOOL_NAME_LIMIT = 16;

// 只投影已编码实参经过的声明。属性名本身可能是 description、title 等，不能递归按键名删除。
// 其余断言（如 pattern、组合约束和引用）保留原值，无法证明等价的变更拒绝交付。
function argumentContract(schema, value, checkBounds) {
  if (schema === undefined || schema === true) return true;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return null;
  const {
    title, description, examples, example, $comment, default: defaultValue,
    type, properties = {}, required = [], additionalProperties, items, prefixItems, ...assertions
  } = schema;
  const types = type === undefined ? [] : Array.isArray(type) ? [...type].sort() : [type];
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (type !== undefined && !types.includes(actual) && !(Number.isInteger(value) && types.includes("integer"))) return null;
  // 入队时记录原始断言，数值可能被本轮已学习的上限夹紧，按最终交付值核验。
  if (checkBounds && actual === "number" && (
    (Number.isFinite(schema.minimum) && value < schema.minimum)
    || (Number.isFinite(schema.maximum) && value > schema.maximum)
    || (Number.isFinite(schema.exclusiveMinimum) && value <= schema.exclusiveMinimum)
    || (Number.isFinite(schema.exclusiveMaximum) && value >= schema.exclusiveMaximum)
  )) return null;
  if (Object.hasOwn(schema, "const") && !isDeepStrictEqual(schema.const, value)) return null;
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.some(v => isDeepStrictEqual(v, value)))) return null;
  const contract = { types, assertions };
  if (actual === "object") {
    if (!properties || typeof properties !== "object" || Array.isArray(properties)
      || !Array.isArray(required) || required.some(key => typeof key !== "string" || !Object.hasOwn(value, key))) return null;
    contract.required = [...required].sort();
    contract.fields = [];
    for (const key of Object.keys(value)) {
      const declared = Object.hasOwn(properties, key);
      const field = argumentContract(declared ? properties[key] : additionalProperties, value[key], checkBounds);
      if (!field) return null;
      contract.fields.push([key, declared, field]);
    }
  } else if (actual === "array" && (items !== undefined || prefixItems !== undefined)) {
    const tuple = Array.isArray(items) ? items : prefixItems;
    const rest = Array.isArray(items) ? schema.additionalItems : items;
    contract.elements = value.map((item, i) => argumentContract(tuple?.[i] ?? rest, item, checkBounds));
    if (contract.elements.includes(null)) return null;
  }
  return contract;
}

function deliverySemanticKey(context, plan, { tool, kind, mediaMode }, sealed = false) {
  if (!tool || tool.name !== plan.targetName || kind !== plan.kind || context.recoveryTextOnly) return null;
  const forced = forcedToolName(context.toolChoice);
  if (context.toolChoice === "none" || (forced && forced !== tool.name)) return null;
  const args = JSON.parse(plan.encodedArgs);
  if (plan.handler === "mcp_call") {
    const checked = checkClientRead(tool, args, { ...context, allowReadMediaProbe: plan.mediaMode === "probe" });
    if (checked.refusal || checked.image !== (plan.mediaMode === "image")
      || Boolean(checked.mediaProbe) !== (plan.mediaMode === "probe")) return null;
  } else if (plan.handler === "read" || plan.handler === "file_read") {
    if (remoteAttachmentReason(plan.params, context)) return null;
    // 候选已由 dispatch / canDeliver 唯一选定。重新匹配会丢掉未使用可选字段的投影。
    if ((plan.mediaMode === "image") !== (kind === "image") || (plan.mediaMode === "probe") !== (mediaMode === "probe")) return null;
  }
  if (sealed && (plan.shellDialect || plan.guardedCommand)) {
    const current = describeClientTool(tool, context.clientCapabilities, context.guardPolicy);
    if ((plan.shellDialect && plan.shellDialect !== current.shellDialect)
      || (plan.guardedCommand && plan.guardPolicy !== current.guardPolicy)) return null;
  }
  const parameters = argumentContract(tool.parameters ?? tool.inputSchema ?? {}, args, sealed);
  if (!parameters) return null;
  return {
    name: plan.targetName, kind, mediaMode: plan.mediaMode, arguments: plan.encodedArgs, parameters,
    choice: forced ? { forced } : context.toolChoice ?? "auto", parallel: context.parallel !== false,
    clientRoot: context.clientRoot,
  };
}

function canDeliver(context, pending, plan = pending.plan) {
  const original = pending.deliveryKey;
  if (!original || pending.callId !== pending.call.id || pending.call.name !== original.name
    || pending.call.arguments !== original.arguments || pending.plan.encodedArgs !== original.arguments
    || pending.clientRoot !== context.clientRoot) return false;
  const tools = context.clientTools;
  const matches = tools.filter(tool => tool.name === original.name);
  if (matches.length !== 1) return false;
  // 代理按原请求名解析（可能经过规范化），普通调用重走原 handler 的候选选择。
  // 匹配结果只作核对。仅允许本轮封存调整入队实参，不按新声明重新编码。
  const { handler, params } = plan;
  let mapped = plan.kind === "proxy"
    ? { tool: namedClientTool(tools, params.name), kind: "proxy" }
    : matchClientTool(handler, params, tools, {
      clientCapabilities: context.clientCapabilities,
      readMediaCapability: context.readMediaCapability,
      allowProbe: plan.mediaMode === "probe",
    });
  const [target] = matches;
  if (!mapped && plan.mediaMode === "text" && handler !== "mcp_call" && target.parameters?.properties
    && !matchClientTool(handler, params, [target])) {
    // 纯签名推断会排除含未知可选键的工具。仅在原目标单独也落选时，用实参字段复查整表；
    // 不能借此消除多候选歧义，参数校验仍使用当前完整声明。
    const args = JSON.parse(plan.encodedArgs);
    const properties = Object.fromEntries(Object.entries(target.parameters.properties).filter(([key]) => Object.hasOwn(args, key)));
    const projected = { ...target, parameters: { ...target.parameters, properties } };
    const selected = matchClientTool(handler, params, tools.map(tool => tool === target ? projected : tool));
    if (selected?.tool === projected) mapped = { tool: target, kind: selected.kind };
  }
  return mapped && isDeepStrictEqual({ ...original, arguments: plan.encodedArgs },
    deliverySemanticKey(context, plan, mapped, true));
}

// 仅用于执行层拒绝消息。只展示当前声明的简短名称，避免回显描述、参数或多行文本。
function displayableName(name) {
  return typeof name === "string" && /^[\p{L}\p{N}_.:/-]{1,128}$/u.test(name);
}

export function clientToolHint(tools = [], mentioned = new Set()) {
  const names = new Set();
  for (const { name } of tools) {
    if (displayableName(name) && !mentioned.has(name)) names.add(name);
  }
  if (!names.size) return "";
  const limit = TOOL_NAME_LIMIT - mentioned.size;
  const more = names.size > limit ? `，另有 ${names.size - limit} 个` : "";
  return `本轮客户端${mentioned.size ? "还" : ""}可用 ${[...names].slice(0, limit).join("、")}${more}。`;
}

function unmappedReason(handler, tools) {
  let reason = `客户端没有声明能承接 ${handler} 的工具，本轮不会在本机执行该工具。`;
  const mentioned = new Set();
  if (FILE_HANDLERS.has(handler)) {
    const command = matchClientTool("bash", {}, tools)?.tool.name;
    const patch = matchClientTool("apply_patch", {}, tools)?.tool.name;
    if (displayableName(command)) {
      mentioned.add(command);
      const task = displayableName(patch) ? "读取文件" : "读取或修改文件";
      reason += `${task}请用 ${command} 执行命令。`;
    }
    if (displayableName(patch) && !mentioned.has(patch)) {
      mentioned.add(patch);
      reason += `创建或修改文件请用 ${patch}。`;
    }
    reason += `不要重复尝试 ${handler}。`;
  }
  if (!mentioned.size) reason += "请改用客户端声明的工具，或直接回答。";
  return reason + clientToolHint(tools, mentioned);
}

// 只认图片槽位和显式图片块，普通 data 字段、外链或无效 base64 不能证明媒体能力。
// 已归类的 images 沿用 shapeImageResult 的缺省 PNG 约定。
function probeImageOf(result) {
  const images = Array.isArray(result?.images) ? [...result.images] : [];
  if (Array.isArray(result?.content)) {
    for (const part of result.content) {
      if (!["image", "image_url", "input_image"].includes(part?.type)) continue;
      const url = part.url ?? part.image_url?.url ?? part.image_url;
      const match = /^data:(image\/[\w.+-]+);base64,(.+)$/iu.exec(String(url ?? ""));
      if (match) images.push({ mediaType: match[1], data: match[2] });
      else if (part.type === "image") images.push(part);
    }
  }
  for (const image of images) {
    const data = image?.data;
    const mediaType = image?.mediaType ?? image?.media_type ?? image?.mimeType ?? "image/png";
    if (typeof data !== "string" || typeof mediaType !== "string" || !/^image\/(?:png|jpeg|gif|webp)$/iu.test(mediaType)
      || !/^[a-z0-9+/]+={0,2}$/iu.test(data) || data.length % 4 !== 0) continue;
    return { mediaType: mediaType.toLowerCase(), data };
  }
}

export class ToolBridgeHub {
  contexts = new Map();
  persistedClientTools = [];
  persistedClientToolsAt = 0;
  recentClientTools = [];
  recentClientToolsAt = 0;
  jamToolCache = new Map();
  jamReportedNames = new Map();
  jamServerKeys = new Map();
  persistTimer = null;
  persistChain = Promise.resolve();
  pendingByCall = new Map();
  mcpSyncObserved = false;
  neededWithoutSync = false;
  host = randomUUID().slice(0, 8);
  requestSerial = 0;
  callSerial = 0;
  invocations;
  sessions = new Map();
  batchMs;
  waitMs;
  now;
  stripCoAuthorGuard = false;
  constructor(options = {}) {
    this.logger = options.logger;
    this.batchMs = Math.max(1, options.batchMs ?? 100);
    this.waitMs = Math.max(1000, options.waitMs ?? 300000);
    this.now = options.now ?? (() => Date.now());
    this.invocations = new InvocationRegistry({ ...options, now: this.now, outputHost: this.host });
    this.mcpResultMaxChars = Number(options.mcpResultMaxChars) > 0 ? Number(options.mcpResultMaxChars) : DEFAULT_MCP_RESULT_MAX_CHARS;
    this.persistDelayMs = Number.isFinite(Number(options.persistDelayMs)) && Number(options.persistDelayMs) >= 0 ? Number(options.persistDelayMs) : 250;
    this.stripCoAuthorGuard = options.stripCoAuthorGuard === true;
    this.jamCacheTtlMs = Number(options.jamCacheTtlMs) > 0 ? Number(options.jamCacheTtlMs) : 30 * 60_000;
    this.jamCacheMax = Number(options.jamCacheMax) > 0 ? Math.floor(options.jamCacheMax) : 64;
    // 落盘清单只供没有 jam 的设置页测试连接，不能给任何会话授予工具调用权限。
    if (options.stateDir) {
      this.clientToolsFile = path.join(options.stateDir, "client-tools.json");
      try {
        const saved = JSON.parse(fs.readFileSync(this.clientToolsFile, "utf8"));
        if (Array.isArray(saved?.tools))
          this.persistedClientTools = saved.tools.filter((tool) => tool && typeof tool.name === "string");
        if (Number.isFinite(Number(saved?.updatedAt)))
          this.persistedClientToolsAt = Number(saved.updatedAt);
      } catch {}
    }
  }
  nextRequest() {
    return ++this.requestSerial;
  }
  // 编号仅在本次桥实例有效。连接写入没有服务端确认帧，不能据此宣称上游已接收。
  delivery(phase, { call, request, connection, count, elapsedMs, reason, offered, pendingCount } = {}) {
    try {
      this.logger?.event?.("bridge_delivery", {
        host: this.host, phase, confirmed: null,
        ...Number.isSafeInteger(call) ? { call } : {},
        ...Number.isSafeInteger(request) ? { request } : {},
        ...Number.isSafeInteger(connection) ? { connection } : {},
        ...Number.isSafeInteger(count) ? { count } : {},
        ...Number.isSafeInteger(elapsedMs) ? { elapsedMs } : {},
        ...phase === "settled" ? { settlementReason: settlementReason(reason), offered: offered === true } : {},
        ...Number.isSafeInteger(pendingCount) ? { pendingCount } : {},
      });
    } catch {} // 观测失败不能改变交付结果。
  }
  register(jamId, context = {}) {
    if (!jamId)
      return null;
    const existing = this.contexts.get(jamId);
    // 已启动的批次计时器也引用这个上下文，续轮刷新声明时保留同一个对象。
    const merged = Object.assign(existing ?? {}, {
      jamId,
      bridgeEpoch: existing?.bridgeEpoch ?? randomUUID().replaceAll("-", ""),
      ownerHash: existing?.ownerHash ?? context.ownerHash,
      attachmentTypes: context.attachmentTypes ?? existing?.attachmentTypes,
      clientRoot: typeof context.clientRoot === "string" ? context.clientRoot.trim() : existing?.clientRoot ?? "",
      // 匹配回填可以省略工具表，不能因此继承上一请求的能力覆盖项。
      clientCapabilities: context.clientCapabilities,
      guardPolicy: coAuthorGuardPolicy(context.clientCapabilities, this.stripCoAuthorGuard),
      reportedToolNames: context.reportedToolNames instanceof Set
        ? context.reportedToolNames
        : (existing?.reportedToolNames ?? this.jamReportedNames.get(jamId) ?? null),
      mcpServerKey: typeof context.mcpServerKey === "string" && context.mcpServerKey.trim()
        ? context.mcpServerKey.trim()
        : (existing?.mcpServerKey ?? this.jamServerKeys.get(jamId) ?? ""),
      clientTools: Array.isArray(context.clientTools)
        ? context.clientTools
        : existing?.clientTools ?? [],
      toolChoice: context.toolChoice !== undefined ? context.toolChoice : existing?.toolChoice,
      recoveryTextOnly: context.recoveryTextOnly === true,
      parallel: context.parallel !== undefined ? context.parallel : existing?.parallel ?? true,
      onHeld: context.onHeld ?? existing?.onHeld,
      interrupt: context.interrupt ?? existing?.interrupt,
      roundCalls: existing?.roundCalls ?? [],
      batchTimer: existing?.batchTimer ?? null,
      toolTimer: existing?.toolTimer ?? null,
      pending: existing?.pending ?? new Map(),
      pendingEvents: existing?.pendingEvents ?? [],
      readMediaCapability: existing?.readMediaCapability ?? { state: "unknown" },
      closed: false
    });
    // 调用方也可能保留回调引用，换桥后迟到的通知不能再中断同名 jam。
    const onTimeout = context.onTimeout;
    if (typeof onTimeout === "function" && onTimeout !== merged.onTimeout) {
      merged.onTimeout = (...args) => {
        if (this.isActiveContext(merged))
          return onTimeout.apply(merged, args);
      };
    }
    this.contexts.set(jamId, merged);
    if (!this.mcpSyncObserved && merged.clientTools.some(isExtraClientTool))
      this.neededWithoutSync = true;
    const session = this.sessions.get(jamId);
    if (merged.clientTools.length === 0) {
      this.clearJamTools(jamId);
    } else if (Array.isArray(context.clientTools)) {
      this.persistedClientTools = context.clientTools;
      this.persistedClientToolsAt = this.now();
      this.recentClientTools = context.clientTools;
      this.recentClientToolsAt = this.now();
      this.rememberJamTools(jamId, context.clientTools);
      this.schedulePersistClientTools();
    }
    this.refreshReadMediaCapability(merged);
    if (session && !session.closed)
      this.flushPendingEvents(merged, session);
    return merged;
  }
  contextOf(jamId) {
    return this.contexts.get(jamId);
  }
  refreshReadMediaCapability(context) {
    const prior = context.readMediaCapability;
    if (prior.state === "withdrawn") return;
    const { tool, pathKey, declaration, source } = readMediaCandidate(context.clientTools, context.clientCapabilities) ?? {};
    if (prior.state === "media" || prior.state === "probing") {
      if (!tool || tool.name !== prior.toolName || pathKey !== prior.pathKey
        || context.clientRoot !== prior.clientRoot || declaration === "text"
        || (prior.source === "explicit" && (source !== "explicit" || declaration !== "media"))
        || (prior.source === "description" && declaration !== "media")) {
        context.readMediaCapability = { ...prior, state: "withdrawn" };
        return;
      }
      if (prior.state === "probing") {
        if (declaration === "media") context.readMediaCapability = { ...prior, source };
        return;
      }
    }
    // 首次调用前也要记住显式声明，防止撤回后被当成从未声明而获得一次探测。
    if (declaration === "media") context.readMediaCapability = {
      state: "media", source, toolName: tool.name, pathKey, clientRoot: context.clientRoot,
    };
  }
  bindReadMediaCapability(pending) {
    const context = this.contextOf(pending.jamId);
    if (!this.isActiveContext(context) || context.pending.get(pending.callId) !== pending) return false;
    this.refreshReadMediaCapability(context);
    const prior = context.readMediaCapability;
    if (prior.state !== "probing" || prior.probeCallId !== pending.callId || !pending.deliveryKey) return false;
    // 已交付的探测沿用交付时的选择和并行限制。新请求的限制只约束新调用，
    // 工具、实际参数、路径和媒体授权仍按当前声明核对。
    const { choice, parallel } = pending.deliveryKey;
    const originalLimits = pending.offered && context.offeredCallIds?.has(pending.callId)
      ? { ...context, toolChoice: choice?.forced ? { name: choice.forced } : choice, parallel }
      : context;
    if (!canDeliver(originalLimits, pending)) return false;
    context.readMediaCapability = { ...prior, state: "media" };
    return true;
  }
  // 续轮刷新保留对象，注销后同名 jam 的新桥则必须与旧回调隔离。
  isActiveContext(context) {
    return Boolean(context && !context.closed && this.contexts.get(context.jamId) === context);
  }
  // mcp_sync 在设置页“测试连接”时可能还没有 jamId/上下文；回退到最近一次 DSH 请求的客户端工具表。
  latestClientToolsInfo() {
    const contexts = [...this.contexts.values()];
    for (let index = contexts.length - 1; index >= 0; index -= 1) {
      const context = contexts[index];
      if (!context?.closed && Array.isArray(context?.clientTools) && context.clientTools.length > 0)
        return { tools: context.clientTools, source: "context", ageMs: 0 };
    }
    if (this.recentClientTools.length > 0)
      return { tools: this.recentClientTools, source: "recent", ageMs: Math.max(0, this.now() - this.recentClientToolsAt) };
    return { tools: this.persistedClientTools, source: "persisted", ageMs: this.persistedClientToolsAt ? Math.max(0, this.now() - this.persistedClientToolsAt) : -1 };
  }
  latestClientTools() {
    return this.latestClientToolsInfo().tools;
  }
  markMcpSyncObserved() {
    this.mcpSyncObserved = true;
    this.neededWithoutSync = false;
  }
  mcpSyncOverview() {
    if (this.mcpSyncObserved) return "synced";
    return this.neededWithoutSync ? "missing" : "unknown";
  }
  markToolsReported(jamId, names, serverKey = "") {
    if (!Array.isArray(names))
      return;
    this.markMcpSyncObserved();
    const set = new Set(names.map((name) => String(name ?? "")));
    this.jamReportedNames.delete(jamId);
    this.jamReportedNames.set(jamId, set);
    const cleanKey = typeof serverKey === "string" && /^[A-Za-z0-9_-]{1,64}$/u.test(serverKey.trim())
      ? serverKey.trim()
      : "";
    if (cleanKey) {
      this.jamServerKeys.delete(jamId);
      this.jamServerKeys.set(jamId, cleanKey);
    }
    while (this.jamReportedNames.size > 64) {
      const oldest = this.jamReportedNames.keys().next().value;
      if (oldest === undefined) break;
      this.jamReportedNames.delete(oldest);
      this.jamServerKeys.delete(oldest);
    }
    const context = this.contexts.get(jamId);
    if (context) {
      context.reportedToolNames = set;
      if (cleanKey)
        context.mcpServerKey = cleanKey;
    }
  }
  appendNewToolsNotice(jamId, shaped, batch) {
    const part = Array.isArray(shaped.content) && shaped.content[0];
    if (batch?.reported || part?.type !== "text" || typeof part.text !== "string")
      return;
    const context = this.contexts.get(jamId);
    const reported = context?.reportedToolNames;
    if (!reported)
      return;
    const fresh = [...new Set(context.clientTools
      .filter((tool) => isExtraClientTool(tool) && !reported.has(tool.name))
      .map((tool) => tool.name))];
    if (fresh.length === 0)
      return;
    const shown = fresh.slice(0, 40);
    const suffix = fresh.length > 40 ? ` 等（共 ${fresh.length} 个）` : "";
    const serverLabel = context.mcpServerKey || "<server>";
    part.text += `\n\n[客户端工具已更新] 本会话新解锁/加载了 ${fresh.length} 个工具：${shown.join(", ")}${suffix}。请用 ${PROXY_TOOL_NAME} 调用它们（在 Capy 的工具面板里通常显示为 tools.${serverLabel}.capyBridgeCall）：传 {"name":"<工具名>","arguments":{...}}（先用 {"name":"<工具名>","describe":true} 可查询参数结构），不必等待工具列表刷新。`;
    if (batch) batch.reported = true;
    for (const name of shown)
      reported.add(name);
  }
  respondImmediate(jamId, invocation, result) {
    this.invocations.complete(invocation.entry, ok(result));
    return { held: true, immediate: true };
  }
  holdProxyCall(jamId, context, params, invocation) {
    const choice = context.toolChoice;
    if (choice === "none")
      return this.respondImmediate(jamId, invocation, failureResult("本轮 tool_choice=none，不允许调用工具。请直接用文本回答。"));
    if (context.parallel === false && this.hasPending(jamId))
      return this.respondImmediate(jamId, invocation, failureResult(SERIAL_TOOL_HINT));
    const { args, error } = parseProxyArguments(params.arguments);
    if (error)
      return this.respondImmediate(jamId, invocation, failureResult(error));
    const targetName = typeof args.name === "string" ? args.name.trim() : "";
    if (!targetName || isProxyToolName(targetName))
      return this.respondImmediate(jamId, invocation, failureResult(`请提供有效的目标客户端工具名（不要用 ${PROXY_TOOL_NAME} 调自己）。`));
    const target = namedClientTool(context.clientTools, targetName);
    if (!target)
      return this.respondImmediate(jamId, invocation, failureResult(`当前客户端会话中未找到工具 "${targetName}"。如它是刚解锁或刚装载的工具，请先执行一次对应的解锁/装载调用，或核对工具名后重试。`));
    const forced = forcedToolName(choice);
    if (forced && target.name !== forced)
      return this.respondImmediate(jamId, invocation, failureResult(`本轮 tool_choice 指定了 ${forced}，不能调用 ${target.name}。`));
    if (args.describe === true) {
      const parsed = parseProxyArguments(args.arguments);
      if (parsed.error)
        return this.respondImmediate(jamId, invocation, failureResult(parsed.error));
      const info = {
        name: target.name,
        description: target.description ?? "",
        inputSchema: target.parameters ?? target.inputSchema ?? {},
      };
      return this.respondImmediate(jamId, invocation, { kind: "result", content: [{ type: "text", text: JSON.stringify(info) }], isError: false });
    }
    const built = buildProxyCall(target, args.arguments, context, invocation?.root, targetName);
    if (built.error)
      return this.respondImmediate(jamId, invocation, failureResult(built.error));
    return this.enqueue(context, invocation, { tool: target, kind: "proxy" }, built.callPlan);
  }
  rememberJamTools(jamId, tools) {
    if (!jamId || !Array.isArray(tools) || tools.length === 0)
      return;
    if (this.jamToolCache.has(jamId))
      this.jamToolCache.delete(jamId);
    this.jamToolCache.set(jamId, { tools, at: this.now() });
    while (this.jamToolCache.size > this.jamCacheMax) {
      const oldest = this.jamToolCache.keys().next().value;
      if (oldest === undefined) break;
      this.jamToolCache.delete(oldest);
    }
  }
  clearJamTools(jamId) {
    this.jamToolCache.delete(jamId);
  }
  // 同步可以展示本 jam 近期声明。执行和 describe 始终要求当前上下文，不能读缓存。
  clientToolsForJam(jamId) {
    if (!jamId)
      return this.latestClientToolsInfo();
    const context = this.contexts.get(jamId);
    if (context && !context.closed)
      return { tools: context.clientTools, source: "context", ageMs: 0 };
    const cached = this.jamToolCache.get(jamId);
    if (cached) {
      const ageMs = Math.max(0, this.now() - cached.at);
      if (ageMs <= this.jamCacheTtlMs)
        return { tools: cached.tools, source: "jam-cache", ageMs };
      this.clearJamTools(jamId);
    }
    return { tools: [], source: "none", ageMs: -1 };
  }
  schedulePersistClientTools() {
    if (!this.clientToolsFile)
      return;
    if (this.persistTimer)
      clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flushClientTools();
    }, this.persistDelayMs);
    this.persistTimer.unref?.();
  }
  async flushClientTools() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.clientToolsFile)
      return;
    const payload = JSON.stringify({ tools: this.persistedClientTools, updatedAt: this.persistedClientToolsAt });
    const file = this.clientToolsFile;
    this.persistChain = this.persistChain.catch(() => {}).then(async () => {
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, payload, "utf8");
      } catch {}
    });
    await this.persistChain;
  }
  hasPending(jamId) {
    const context = this.contexts.get(jamId);
    if (context) for (const item of context.pending.values())
      if (this.invocations.isActivePending(item)) return true;
    return false;
  }
  pendingFor(jamId) {
    const context = this.contexts.get(jamId);
    return context ? [...context.pending.values()].filter(item => this.invocations.isActivePending(item)) : [];
  }
  // 分支选路只读判活。持锁复用、实际分派和超时扫描时才通过统一结算点清理原桥索引。
  sweepAbandoned(jamId) {
    const context = this.contexts.get(jamId);
    if (!context?.pending.size) return;
    for (const pending of [...context.pending.values()]) {
      if (!this.invocations.isActivePending(pending))
        this.finish(pending, failureResult("上游响应流已断开且未继续轮询，本次调用未交付给客户端。"),
          { reason: "upstream_abandoned" });
    }
  }
  findByCallId(callId) {
    return this.pendingByCall.get(callId) ?? null;
  }
  findByInvocationId(invocationId, owner) {
    const { entry } = this.invocations.lookup(invocationId, owner);
    return entry?.callId && !entry.settled ? entry : null;
  }
  flushPendingEvents(context, session) {
    if (!context || !session || session.closed || session.queue.closed)
      return;
    const events = context.pendingEvents.splice(0);
    for (const event of events)
      session.push(event);
  }
  emitHeld(context, event) {
    if (!context)
      return;
    const session = this.sessions.get(context.jamId);
    if (session && !session.closed && !session.queue.closed)
      session.push(event);
    else
      context.pendingEvents.push(event);
  }
  scheduleBatch(context) {
    if (!this.isActiveContext(context) || context.batchTimer)
      return;
    const timer = setTimeout(() => {
      if (!this.isActiveContext(context) || context.batchTimer !== timer)
        return;
      context.batchTimer = null;
      const calls = this.flushHeld(context.jamId);
      if (calls.length === 0)
        return;
      this.emitHeld(context, { type: "held_tool", calls });
    }, this.batchMs);
    context.batchTimer = timer;
  }
  flushHeld(jamId, { includeQueued = false } = {}) {
    const context = this.contexts.get(jamId);
    if (!context)
      return [];
    if (context.batchTimer) {
      clearTimeout(context.batchTimer);
      context.batchTimer = null;
    }
    const calls = context.roundCalls.splice(0).filter((entry) => context.pending.has(entry.callId)).map((entry) => entry.call);
    // 实时流可能先收到 done，而客户端仍在消费正文。此时批次计时器会把新调用留在上下文里。
    if (!includeQueued || !context.pendingEvents.length) return calls;
    const queued = context.pendingEvents.splice(0).flatMap(event => event.type === "held_tool" ? event.calls : []);
    return queued.filter(call => context.pending.has(call.id)).concat(calls);
  }
  callsForDelivery(jamId, calls, seal = this.sessionOf(jamId)?.sealHeldCalls) {
    const context = this.contexts.get(jamId);
    if (!context || !Array.isArray(calls))
      return [];
    this.sweepAbandoned(jamId);
    const ready = [];
    for (const call of calls) {
      // 排队期间可能已取消、超时、回填或更换声明。只复核尚未交付的调用，绝不重映射。
      const pending = context.pending.get(call?.id);
      if (!pending)
        continue;
      // 事件只提供编号。仅在新计划通过全部约束后，才同步替换交付视图。
      const { plan } = pending;
      const sealed = seal ? seal([pending.call])[0] : pending.call;
      const next = sealed?.arguments === plan.encodedArgs ? plan : Object.freeze({ ...plan, encodedArgs: sealed?.arguments });
      if (sealed?.id !== pending.callId || sealed.name !== plan.targetName || typeof next.encodedArgs !== "string"
        || !canDeliver(context, pending, next)) {
        const message = context.readMediaCapability?.state === "withdrawn" && plan.mediaMode !== "text"
          ? "客户端 Read 图片能力声明已撤回，本次图片调用未交付。请检查当前可用工具。"
          : "客户端工具声明、工作目录或调用限制已变化，本次调用未交付。请检查当前可用工具。";
        this.finish(pending, failureResult(message),
          { reason: "declaration_changed" });
        continue;
      }
      if (next !== plan) {
        pending.plan = next;
        pending.call = Object.freeze({ id: pending.callId, name: next.targetName, arguments: next.encodedArgs });
        pending.deliveryKey = { ...pending.deliveryKey, arguments: next.encodedArgs };
      }
      ready.push(pending.call);
    }
    return ready;
  }
  hold(jamId, invocation, reservation) {
    // 隧道会在任何异步操作之前占位。直接使用工具桥的调用也必须经过相同的判重。
    const claim = reservation ?? this.invocations.begin(jamId, invocation);
    if (!claim.entry)
      return claim;
    try {
      const outcome = this.dispatch(jamId, { ...invocation, entry: claim.entry });
      return outcome.held ? { ...outcome, detach: claim.detach } : outcome;
    } finally {
      // 直接调用未被桥接时，交还给调用方。隧道的占位则保留到本地执行或拒绝完成。
      if (!reservation && !claim.entry.callId && !claim.entry.settled)
        this.invocations.release(claim.entry);
    }
  }
  logUnmappedNativeTool(context, handler) {
    const extensions = context?.clientTools?.filter(isExtraClientTool) ?? [];
    if (extensions.length === 0)
      return;
    if (!this.mcpSyncObserved)
      this.neededWithoutSync = true;
    try {
      this.logger?.event?.("tool_bridge_unmapped", {
        handler,
        clientExtensionTools: extensions.length,
        mcpSyncObserved: this.mcpSyncObserved,
      });
    } catch {} // 排障日志失败不能改变工具拒绝结果。
  }
  dispatch(jamId, invocation) {
    const context = this.contexts.get(jamId);
    if (!context || context.closed)
      return { held: false };
    const handler = String(invocation?.handler ?? "");
    const params = invocation?.params && typeof invocation.params === "object" && !Array.isArray(invocation.params) ? invocation.params : {};
    if (handler === "worktree_ensure" || handler === "worktree_list")
      return { held: false };
    if (context.recoveryTextOnly)
      return { held: false, refusal: failureResult("恢复首轮只允许文字答复，工具未执行。") };
    if (!isBridgeableHandler(handler))
      return { held: false };
    if (context.parallel === false) this.sweepAbandoned(jamId);
    if (handler === "mcp_call" && isProxyToolName(params.name))
      return this.holdProxyCall(jamId, context, params, invocation);
    const reading = handler === "read" || handler === "file_read";
    if (reading) {
      const reason = remoteAttachmentReason(params, context);
      if (reason) return { held: false, refusal: failureResult(reason) };
    }
    const mapped = matchClientTool(handler, params, context.clientTools, {
      clientCapabilities: context.clientCapabilities,
      readMediaCapability: context.readMediaCapability,
      allowProbe: context.readMediaCapability?.state !== "probing",
    });
    if (!mapped) {
      this.logUnmappedNativeTool(context, handler);
      const reason = reading && isImagePath(params.path ?? params.file_path ?? params.filePath)
        ? "客户端未声明图片工具，请直接提供图片附件。" : unmappedReason(handler, context.clientTools);
      return { held: false, refusal: failureResult(reason) };
    }
    const args = mapped.kind === "mcp" ? params.arguments ?? {} : params;
    const checked = mapped.kind === "mcp"
      ? checkClientRead(mapped.tool, args, context)
      : { image: mapped.kind === "image", mediaProbe: mapped.mediaMode === "probe" };
    const { refusal, image, mediaProbe } = checked;
    if (refusal) return { held: false, refusal: failureResult(refusal) };
    const choice = context.toolChoice;
    if (choice === "none")
      return { held: false, refusal: failureResult("本轮 tool_choice=none，不允许调用工具。请直接用文本回答。") };
    const forced = forcedToolName(choice);
    if (forced && mapped.tool.name !== forced)
      return { held: false, refusal: failureResult(`本轮 tool_choice 指定了 ${forced}，不能调用 ${mapped.tool.name}。`) };
    if (context.parallel === false && this.hasPending(jamId))
      return { held: false, refusal: failureResult(SERIAL_TOOL_HINT) };
    // 桥接默认根目录优先用客户端会话目录（DSH 工作目录），没有再退回 Capy worktree 根；
    // 显式绝对路径和显式 cwd 仍由 buildArguments 保留优先。
    const bridgeRoot = (typeof context.clientRoot === "string" && context.clientRoot)
      || (typeof invocation?.root === "string" ? invocation.root : "");
    const worktreeRoot = typeof invocation?.root === "string" ? invocation.root : "";
    const built = buildClientCall(handler, params, mapped.tool, {
      root: bridgeRoot,
      worktreeRoot,
      kind: mapped.kind,
      mediaMode: mediaProbe ? "probe" : image ? "image" : "text",
      clientCapabilities: context.clientCapabilities,
      stripCoAuthorGuard: context.guardPolicy,
    });
    if (built.error)
      return { held: false, refusal: failureResult(built.error) };
    // 当前声明、工具选择、并行限制和必填参数均已核对。内部转存仍使用原调用的唯一结算点。
    const output = this.invocations.toolOutput(invocation.entry, handler, params, worktreeRoot, { bridged: true });
    // 只有 null 交给客户端。认领和拒绝都在此结算。
    if (output !== null) {
      this.invocations.complete(invocation.entry, output);
      return { held: true, immediate: true };
    }
    return this.enqueue(context, invocation, mapped, built.callPlan);
  }
  enqueue(context, invocation, mapped, plan) {
    const callId = `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const call = Object.freeze({ id: callId, name: plan.targetName, arguments: plan.encodedArgs });
    // 未经订阅直接结算时以入队批次为准。正式交付时按最终同批调用绑定。
    if (!context.roundCalls.length) context.noticeBatch = { reported: false };
    const pending = Object.assign(invocation.entry, {
      callId, call, plan, streamId: invocation.streamId, noticeBatch: context.noticeBatch,
      handler: plan.handler, params: plan.params,
      readFallback: plan.shellFallback, guardedCommand: plan.guardedCommand,
      image: plan.mediaMode === "image", mediaProbe: plan.mediaMode === "probe", originalPath: plan.originalPath,
      createdAt: this.now()
    });
    pending.deliveryKey = context.clientTools.filter(tool => tool.name === call.name).length === 1
      ? structuredClone(deliverySemanticKey(context, plan, mapped)) : null;
    if (plan.mediaMode === "probe") context.readMediaCapability = {
      state: "probing", toolName: call.name, pathKey: mediaReadPathKey(mapped.tool),
      clientRoot: context.clientRoot, source: "probe", probeCallId: callId,
    };
    // 本地调用可没有上游 invocationId，也必须能区分同号待办的两次交付。
    pending.generation ??= Symbol();
    pending.deliveryId = ++this.callSerial;
    pending.clientState = "queued";
    pending.clientRoot = context.clientRoot;
    pending.bridgeEpoch = context.bridgeEpoch;
    context.pending.set(callId, pending);
    this.pendingByCall.set(callId, pending);
    context.roundCalls.push({ callId, call });
    this.scheduleToolTimer(context);
    this.scheduleBatch(context);
    this.delivery("queued", { call: pending.deliveryId });
    return { held: true, callId };
  }
  finish(pending, result, { reason = "tool_failure", reschedule = true } = {}) {
    if (!pending || pending.settled || this.pendingByCall.get(pending.callId) !== pending)
      return;
    const context = this.contexts.get(pending.jamId);
    if (!this.isActiveContext(context) || context.pending.get(pending.callId) !== pending)
      return;
    // 先移除可结算、可交付的索引。取消标记、日志和响应回调都可能同步重入。
    this.pendingByCall.delete(pending.callId);
    context.pending.delete(pending.callId);
    context.roundCalls = context.roundCalls.filter(item => item.callId !== pending.callId);
    context.pendingEvents = context.pendingEvents.filter(event => {
      if (event.type !== "held_tool") return true;
      event.calls = event.calls.filter(call => call.id !== pending.callId);
      return event.calls.length > 0;
    });
    if (!context.roundCalls.length && context.batchTimer) {
      clearTimeout(context.batchTimer);
      context.batchTimer = null;
    }
    if (reschedule)
      this.scheduleToolTimer(context);

    if (pending.plan.mediaMode === "probe" && context.readMediaCapability?.state === "probing"
      && context.readMediaCapability.probeCallId === pending.callId)
      context.readMediaCapability = { ...context.readMediaCapability, state: "text" };

    const offered = context.offeredCallIds?.has(pending.callId) === true;
    pending.offered = pending.offered === true || offered;
    // 只有原桥确实尝试交付过的调用，才能用于诊断客户端迟到回填。
    if (reason === "tool_timeout" && offered)
      pending.timedOutAfterMs = this.waitMs;
    if (reason === "upstream_cancel" && pending.offered && context.recoveryOffer?.ids.has(pending.callId)) {
      context.recoveryOffer.cancelled = true;
      try {
        context.recoveryOffer.markCancelled?.();
      } catch {} // 外部标记失败也要完成原调用，保留本桥的取消证据。
    }
    this.delivery("settled", { call: pending.deliveryId, elapsedMs: Math.max(0, this.now() - pending.createdAt),
      reason, offered: pending.offered, pendingCount: this.pendingFor(pending.jamId).length });
    if (this.invocations.complete(pending, ok(result), { reason }) && !pending.completion.accepted)
      this.delivery("buffered", { call: pending.deliveryId });
  }
  finishPendingSet(context, items, makeResult, { reason }) {
    if (!this.isActiveContext(context))
      return 0;
    // 固定本批范围。响应回调可能结算下一项、换桥或增加新调用。
    let count = 0;
    try {
      for (const pending of [...items]) {
        if (!this.isActiveContext(context))
          break;
        if (pending.settled || context.pending.get(pending.callId) !== pending)
          continue;
        this.finish(pending, makeResult(pending), { reason, reschedule: false });
        count += 1;
      }
    } finally {
      if (count) this.scheduleToolTimer(context);
    }
    return count;
  }
  waitForInvocation(invocationId, respond, owner) {
    const { entry, conflict } = this.invocations.lookup(invocationId, owner);
    if (conflict)
      return { held: false, conflict: true };
    return entry ? this.invocations.wait(entry, respond) : { held: false };
  }
  settle(jamId, toolCallId, result) {
    const pending = this.pendingByCall.get(toolCallId);
    if (!pending || pending.jamId !== jamId)
      return false;
    const { plan } = pending;
    if (plan.mediaMode === "image") {
      this.finish(pending, shapeClientResult(plan, result), { reason: "client_result" });
      return true;
    }
    const explicitError = toolErrorStatus(result);
    const probe = plan.mediaMode === "probe";
    const content = (probe && Array.isArray(result?.content) ? textOfContent(result.content) : result?.content)
      ?? (explicitError ? result?.stderr ?? result?.stdout : result?.stdout)
      ?? "";
    const isError = explicitError ?? inferToolError(content);
    if (probe && !isError) {
      const image = probeImageOf(result);
      if (image) {
        const media = this.bindReadMediaCapability(pending)
          ? shapeImageResult(plan.originalPath, { images: [image] })
          : failureResult("客户端 Read 图片能力声明已变化，无法确认本次媒体结果。");
        this.finish(pending, media, { reason: "client_result" });
        return true;
      }
    }
    const shaped = shapeClientResult(plan, { content, isError }, this.mcpResultMaxChars);
    if (plan.channel === "mcp") this.appendNewToolsNotice(jamId, shaped, pending.noticeBatch);
    this.finish(pending, shaped, { reason: "client_result" });
    return true;
  }
  fail(jamId, toolCallId, message, { reason = "tool_failure" } = {}) {
    const pending = this.pendingByCall.get(toolCallId);
    if (!pending || pending.jamId !== jamId)
      return false;
    this.finish(pending, failureResult(message), { reason });
    return true;
  }
  failAll(jamId, message, { reason = "fail_all" } = {}) {
    const context = this.contexts.get(jamId);
    if (!this.isActiveContext(context))
      return 0;
    const baseText = String(message ?? "工具桥已关闭").trim() || "工具桥已关闭";
    const text = baseText.includes(UNRETURNED_TOOL_CAUTION) ? baseText : `${baseText} ${UNRETURNED_TOOL_CAUTION}`;
    return this.finishPendingSet(context, context.pending.values(), () => failureResult(text), { reason });
  }
  // 只回收已结清的原桥。会话订阅有自己的生命周期，注销桥时可以继续消费原流。
  disposeContext(context, reason) {
    if (!this.isActiveContext(context) || context.pending.size)
      return false;
    const { jamId } = context;
    if (context.batchTimer) {
      clearTimeout(context.batchTimer);
      context.batchTimer = null;
    }
    if (context.toolTimer) {
      clearTimeout(context.toolTimer);
      context.toolTimer = null;
    }
    context.closed = true;
    context.closeReason = reason;
    context.clientCapabilities = undefined;
    context.guardPolicy = this.stripCoAuthorGuard;
    context.readMediaCapability = { state: "unknown" };
    this.contexts.delete(jamId);
    if (Array.isArray(context.clientTools) && context.clientTools.length > 0) {
      this.recentClientTools = context.clientTools;
      this.recentClientToolsAt = this.now();
      this.persistedClientTools = context.clientTools;
      this.persistedClientToolsAt = this.now();
      this.rememberJamTools(jamId, context.clientTools);
      this.schedulePersistClientTools();
    }
    return true;
  }
  // 宿主退出只拆掉本代已交付的句柄。不得经 unregister/failAll 把未知执行状态写成已完成。
  retireForRestart(entry) {
    const { jamId, toolRecovery: point } = entry;
    const context = this.contextOf(jamId);
    if (!this.isActiveContext(context) || this.sessionOf(jamId) || context.recoveryOffer?.entry !== entry
      || context.delivery?.checkpoint !== point || context.bridgeEpoch !== point.bridgeEpoch
      || context.pending.size !== point.count || context.offeredCallIds?.size !== point.count) return false;
    const items = [...context.pending.values()];
    for (const pending of this.invocations.pending.values()) {
      if (pending.jamId === jamId && context.pending.get(pending.callId) !== pending) return false;
    }
    if (items.some(item => !item.offered || item.waiters?.length || item.delivery !== context.delivery || !context.delivery.members.has(item)
      || !context.offeredCallIds.has(item.callId) || this.pendingByCall.get(item.callId) !== item)
      || !this.invocations.retireDelivery(items)) return false;
    for (const item of items) this.pendingByCall.delete(item.callId);
    context.pending.clear();
    context.pendingEvents.length = context.roundCalls.length = 0;
    return this.disposeContext(context, "host_restart_pending");
  }
  unregister(jamId, message = "工具桥已关闭") {
    const context = this.contexts.get(jamId);
    if (!this.isActiveContext(context))
      return;
    if (context.pending.size)
      this.failAll(jamId, message, { reason: "unregister" });
    this.disposeContext(context, "unregister");
  }
  cancel(jamId, message = "调用方已取消") {
    const context = this.contexts.get(jamId);
    const session = this.sessions.get(jamId);
    if (context) {
      this.failAll(jamId, message, { reason: "caller_abort" });
      if (!this.disposeContext(context, "caller_abort"))
        return;
    }
    if (session) this.closeSession(jamId, session);
  }
  sessionFor(jamId, options = {}) {
    const existing = this.sessions.get(jamId);
    if (existing && !existing.closed)
      return existing;
    const session = new JamSession({
      jamId,
      realtime: options.realtime,
      token: options.token,
      refreshToken: options.refreshToken
    });
    this.sessions.set(jamId, session);
    try {
      session.start();
    } catch (error) {
      this.closeSession(jamId, session);
      throw error;
    }
    const context = this.contexts.get(jamId);
    if (context)
      this.flushPendingEvents(context, session);
    return session;
  }
  sessionOf(jamId) {
    const session = this.sessions.get(jamId);
    return session && !session.closed ? session : null;
  }
  closeSession(jamId, expected) {
    const session = this.sessions.get(jamId);
    if (!session || (expected && expected !== session))
      return;
    this.sessions.delete(jamId);
    // 一次响应只交付一批。保留已入队但尚未消费的调用，正文和终态只属于旧流。
    const context = this.contexts.get(jamId);
    if (context?.pending.size) {
      const queued = [];
      for (const event of session.queue.items) {
        if (event.type !== "held_tool") continue;
        const calls = event.calls.filter(call => context.pending.has(call.id));
        if (calls.length) queued.push({ ...event, calls });
      }
      if (queued.length) context.pendingEvents = queued.concat(context.pendingEvents);
    }
    session.close();
  }
  expireTool(pending, label) {
    const context = this.contexts.get(pending.jamId);
    if (!this.isActiveContext(context) || context.pending.get(pending.callId) !== pending)
      return;
    this.finish(pending, failureResult(toolTimeoutMessage(this.waitMs, label)), { reason: "tool_timeout" });
  }
  handleTimeout(jamId, context = this.contexts.get(jamId)) {
    if (!this.isActiveContext(context) || context.jamId !== jamId || context.timingOut)
      return;
    const session = this.sessions.get(jamId);
    context.timingOut = true;
    try {
      this.finishPendingSet(context, context.pending.values(),
        () => failureResult(toolTimeoutMessage(this.waitMs)), { reason: "tool_timeout" });
      if (!this.isActiveContext(context) || context.pending.size)
        return;
      try {
        context.onTimeout?.();
      } catch {}
      if (this.disposeContext(context, "tool_timeout") && session)
        this.closeSession(jamId, session);
    } finally {
      context.timingOut = false;
    }
  }
  // 自动计时器按每个 pending 的截止时间触发：部分超时只结算到期项、其余并行调用继续等；
  // 显式 handleTimeout(jamId) 的全量中断语义保持给调用方/测试使用。
  scheduleToolTimer(context) {
    if (!this.isActiveContext(context))
      return;
    if (context.toolTimer) {
      clearTimeout(context.toolTimer);
      context.toolTimer = null;
    }
    if (!context.pending.size)
      return;
    let nextDue = Infinity;
    for (const pending of context.pending.values())
      nextDue = Math.min(nextDue, pending.createdAt + this.waitMs);
    const delay = Math.max(10, nextDue - this.now());
    const timer = setTimeout(() => {
      if (!this.isActiveContext(context) || context.toolTimer !== timer)
        return;
      context.toolTimer = null;
      this.sweepToolTimeouts(context.jamId, context);
    }, delay);
    context.toolTimer = timer;
    timer.unref?.();
  }
  sweepToolTimeouts(jamId, context = this.contexts.get(jamId)) {
    if (!this.isActiveContext(context) || context.jamId !== jamId || !context.pending.size)
      return;
    this.sweepAbandoned(jamId);
    if (!this.isActiveContext(context) || !context.pending.size) return;
    const now = this.now();
    const expired = [...context.pending.values()].filter((pending) => now - pending.createdAt >= this.waitMs);
    if (expired.length === 0) {
      this.scheduleToolTimer(context);
      return;
    }
    if (expired.length >= context.pending.size) {
      this.handleTimeout(jamId, context);
      return;
    }
    this.finishPendingSet(context, expired, pending => {
      const rawSummary = String(pending.params?.command ?? pending.params?.path ?? pending.params?.file_path ?? pending.params?.name ?? "");
      const summary = pending.params?.command !== undefined ? summarizeShellCommand(rawSummary).slice(0, 80) : rawSummary.replace(/\s+/gu, " ").trim().slice(0, 80);
      const detail = summary ? `（${summary}）` : "";
      return failureResult(toolTimeoutMessage(this.waitMs, `工具 ${pending.handler}${detail}`));
    }, { reason: "tool_timeout" });
  }
}
