import { CAPY_WORKTREE_INSTRUCTION_NOTICE, isCapyWorktreeFrameworkPath } from "../../application/framework-reads.mjs";
import { matchCapyBootstrapProbe, runCapyBootstrapProbe } from "../../application/bootstrap-probes.mjs";
import { isBridgeableHandler, isExtraClientTool, mcpToolsOf, PROXY_TOOL_DEFINITION } from "../../application/tool-bridge.mjs";
import { FILE_DELIVERY_ALIAS, selectFileDeliveryTool } from "../../application/tool-mapping.mjs";
import { contextOf, fail, machineRefusal, ok, runMachineTool } from "./device-machine-tools.mjs";
import { fileDeliveryRefusal, isFileDeliveryHandler } from "./machine-capability.mjs";
import { jamIdOf, resolveMachineRoot } from "./machine-path.mjs";
import { ConsoleLogger } from "../platform/console-logger.mjs";

export const RECOVERY_ALLOWED_HANDLERS = Object.freeze([
  "worktree_ensure",
  "worktree_list",
  "mcp_sync"
]);

const recoveryAllowed = new Set(RECOVERY_ALLOWED_HANDLERS);
const RECOVERY_REFUSAL = "恢复首轮只允许文字答复，工具未执行。";

export function isRecoveryHandlerAllowed(handler) {
  return recoveryAllowed.has(String(handler ?? ""));
}

export function recoveryTextOnlyOf(deps, jamId) {
  const context = deps.toolBridge?.contextOf?.(jamId);
  return {
    context,
    active: Boolean(context?.recoveryTextOnly || (!context && deps.nativeToolGuard?.isRecoveryJam?.(jamId)))
  };
}

export function recoveryDecision(deps, jamId, handler) {
  const state = recoveryTextOnlyOf(deps, jamId);
  if (state.active && !isRecoveryHandlerAllowed(handler))
    return fail("MachineServer.Unavailable", RECOVERY_REFUSAL);
  return null;
}

export const INVOCATION_MAX_WAIT_MS = 30_000;

function observeInvocation(deps, target, event, fields) {
  try {
    const host = deps.toolBridge?.host;
    const connectionId = target?.connectionId ?? deps.connectionId;
    (deps.logger ?? deps.toolBridge?.logger)?.event?.(event, {
      .../^[a-f0-9]{8}$/u.test(host) ? { host } : {},
      ...Number.isSafeInteger(connectionId) ? { connectionId } : {},
      ...fields,
    });
  } catch {} // 观测不能改变取消或流控结果。
}

function invocationWaitMs(path, method) {
  const queryAt = path.indexOf("?");
  if (queryAt < 0) return;
  const query = new URLSearchParams(path.slice(queryAt + 1));
  if (!query.has("wait") && !query.has("hold")) return;
  const parseParam = name => {
    const value = Number(query.get(name));
    return Number.isFinite(value) && value >= 0 ? Math.min(value, INVOCATION_MAX_WAIT_MS) : 0;
  };
  const wait = parseParam("wait");
  const waitMs = method === "GET" && query.has("wait") ? wait : wait || parseParam("hold");
  return { method, wait: query.has("wait"), hold: query.has("hold"), waitMs };
}

// 每条流只拥有自己的响应挂载。轮询到期既不取消调用，也不释放防重占位。
function responseEmitter(deps, req, target, window) {
  let emitted, timer, detach, release;
  let closed = false;
  let deferred = false;
  const responder = req.respond ?? deps.respond;
  const close = () => {
    closed = true;
    clearTimeout(timer);
    target.detach = null;
    release?.();
  };
  const emit = (status, payload) => {
    if (closed) return false;
    close();
    emitted = { status, payload };
    if (window) {
      // 同一调用同一方法只记录第一次 running，终态响应仍可独立核对。
      const running = payload?.status === "running";
      if (!running || !pollEntry?.polled?.has(window.method)) {
        if (running && pollEntry) (pollEntry.polled ??= new Set()).add(window.method);
        observeInvocation(deps, target, "invocation_poll", { ...window, running });
      }
    }
    // 无回调的直接调用只能取到路由返回前的同步响应。
    return typeof responder === "function" ? responder(status, payload) : !deferred;
  };
  const attach = claim => {
    if (closed || !claim.detach) return;
    detach = claim.detach;
    target.detach = () => {
      if (closed) return;
      close();
      detach();
    };
  };
  let pollEntry;
  const poll = (entry, dispatch) => {
    pollEntry = entry;
    const waitMs = window?.waitMs;
    if (closed || !detach || waitMs === undefined) return dispatch;
    const running = () => {
      if (closed) return;
      detach({ pollExpired: true });
      // written 仅追踪最终信封。后续 GET 会从调用记录重新取得同一编号。
      target.deliveryId = undefined;
      target.pollExpired = true;
      try {
        const sent = emit(200, { status: "running" });
        sent?.catch?.(() => {});
      } catch {} // 响应流失败不影响仍在执行的调用。
    };
    if (waitMs === 0) return running();
    timer = setTimeout(running, waitMs);
    timer.unref?.();
    // 机器工具可以比这条流活得更久。到期或断线后不再阻塞路由，原调用仍负责缓存终态。
    if (dispatch) return Promise.race([dispatch, new Promise(resolve => { release = resolve; })]);
  };
  const outcome = () => {
    deferred = !emitted;
    return { handled: true, deferred, response: emitted };
  };
  return { emit, attach, poll, outcome, get emitted() { return emitted; } };
}

function decodeInvocationId(pathname, method) {
  const rest = pathname.slice("/v1/invocations".length);
  const queryAt = rest.indexOf("?");
  const cleanRest = queryAt >= 0 ? rest.slice(0, queryAt) : rest;
  const segments = cleanRest.split("/").filter(Boolean);
  let invocationId = "";
  try {
    invocationId = segments[0] ? decodeURIComponent(segments[0]) : "";
  } catch {}
  return { invocationId, action: segments[1] ?? "", cancel: method === "POST" && segments[1] === "cancel" };
}

function paramsOf(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function isResponseOpen(deps, target) {
  if (!target || typeof deps.responseIsOpen !== "function")
    return true;
  return deps.responseIsOpen(target);
}

function activeFileDeliveryTool(deps, jamId, context, params) {
  if (!jamId || !Array.isArray(context?.clientTools) || deps.outputOwnerKnown === false
    || context.closed || context.recoveryTextOnly
    || (params?.jamId != null && params.jamId !== jamId)
    || (context.jamId !== undefined && context.jamId !== jamId)
    || (context.invocationScope !== undefined && context.invocationScope !== deps.invocationScope)
    || deps.toolBridge?.isActiveContext?.(context) === false) return null;
  return selectFileDeliveryTool(context.clientTools, context.toolChoice, context.clientCapabilities);
}

function routerContext(deps, jamId, root) {
  return contextOf({
    base: deps.worktreeBase,
    root,
    ...jamId ? { jamId } : {},
    ...deps.linkedRoots?.length > 0 ? { linkedRoots: deps.linkedRoots } : {},
    capability: deps.capability,
    ...deps.audit ? { audit: deps.audit } : {},
    ...deps.nativeToolGuard ? { nativeToolGuard: deps.nativeToolGuard } : {}
  });
}

export async function dispatchInvocation(deps, invocation, claim, target, emit) {
  const { handler, params, root, jamId } = invocation;
  const complete = (envelope) => deps.invocations.complete(claim.entry, envelope);
  const refuse = (phase, envelope) => {
    // handler 与调用编号均来自外部。只记录已知枚举和隧道数字流号。
    const known = typeof handler === "string"
      && (isFileDeliveryHandler(handler) || isBridgeableHandler(handler) || ["message_user", "execute"].includes(handler));
    observeInvocation(deps, target, "machine_invocation_refused", {
      handler: known ? handler : "unknown", phase,
      ...envelope.error ? { code: envelope.error.code } : {},
      ...Number.isSafeInteger(target?.streamId) ? { streamId: target.streamId } : {},
    });
    return complete(envelope);
  };
  const recovery = recoveryDecision(deps, jamId, handler);
  if (recovery)
    return refuse("recovery", recovery);

  // 已通过 begin 查重和恢复守卫。原生附件交付从不进入客户端映射或本地文件路径。
  const context = recoveryTextOnlyOf(deps, jamId).context;
  if (isFileDeliveryHandler(handler)) {
    const tool = activeFileDeliveryTool(deps, jamId, context, params);
    // 设备层仍只提供布尔模板，提示使用本轮选定的原名，绝不代执行。
    const message = tool ? fileDeliveryRefusal(true).replace(FILE_DELIVERY_ALIAS, tool.name) : fileDeliveryRefusal();
    return refuse("file_delivery", fail("MachineServer.Unavailable", message));
  }

  if (handler === "read" && isCapyWorktreeFrameworkPath(params?.path ?? params?.file_path)) {
    new ConsoleLogger("capy").event("framework_read_short_circuited", {
      file: String(params?.path ?? params?.file_path).replace(/^.*[\\/]/, "")
    });
    complete(ok({
      kind: "read",
      path: String(params.path ?? params.file_path ?? ""),
      content: CAPY_WORKTREE_INSTRUCTION_NOTICE,
      offset: 1,
      totalLines: 1,
      isError: false
    }));
    return;
  }

  const probeClientRoot = context?.clientRoot || "";
  const probe = (handler === "bash" || handler === "shell")
    ? matchCapyBootstrapProbe(params?.command, root, probeClientRoot)
    : null;
  if (probe) {
    const effectiveRoot = probeClientRoot || root;
    const probeResult = await runCapyBootstrapProbe(probe, { effectiveRoot, worktreeRoot: root });
    if (probeResult) {
      complete(ok(probeResult));
      new ConsoleLogger("capy").event("bootstrap_probe_short_circuited", {
        probe: probe.kind,
        dir: probe.dir ?? "",
        effectiveRoot,
        redirected: Boolean(probeClientRoot)
      });
      return;
    }
    if (!target?.pollExpired && !isResponseOpen(deps, target)) {
      complete(fail("MachineServer.Unavailable", "探测期间连接已断开，未启动后续操作。"));
      return;
    }
  }

  if (handler === "mcp_sync") {
    complete(routeMcpSync(deps, jamId, params));
    return;
  }

  if (deps.toolBridge && jamId) {
    const outcome = deps.toolBridge.hold(jamId, invocation, claim);
    if (outcome?.held) {
      if (target && !target.pollExpired)
        target.deliveryId = claim.entry.deliveryId;
      return;
    }
    if (outcome?.refusal) {
      refuse("bridge", ok(outcome.refusal));
      return;
    }
  }

  const ctx = routerContext(deps, jamId, root);
  const refusal = machineRefusal(handler, ctx);
  if (refusal) return refuse("machine", refusal);
  const immediate = deps.invocations.toolOutput(claim.entry, handler, params, ctx.root);
  // 拒绝和已认领的内部转存都是终态，只有 null 允许执行机器工具。
  if (immediate !== null) return complete(immediate);
  const result = await runMachineTool(handler, params, ctx);
  if (handler === "worktree_ensure" && result.status === "succeeded") {
    const created = result.result?.root;
    if (jamId && typeof created === "string" && created)
      deps.roots?.set?.(jamId, created);
  }
  complete(result);
}

function mcpSyncScope(outerJamId, params) {
  const jamId = String(outerJamId ?? "").trim();
  const paramsJamId = String(params?.jamId ?? "").trim();
  if (jamId && paramsJamId && jamId !== paramsJamId)
    return { refusal: fail("MachineServer.Refused", "mcp_sync 的外层 jamId 与 params.jamId 不一致。") };
  return { jamId: jamId || paramsJamId };
}

export function routeMcpSync(deps, outerJamId, params = {}) {
  const { jamId, refusal } = mcpSyncScope(outerJamId, params);
  if (refusal) return refusal;
  deps.toolBridge?.markMcpSyncObserved?.();
  const requested = Array.isArray(params.servers) ? params.servers : [];
  const toolInfo = jamId
    ? deps.toolBridge?.clientToolsForJam?.(jamId) ?? { tools: [], source: "none", ageMs: -1 }
    : deps.toolBridge?.latestClientToolsInfo?.() ?? { tools: deps.toolBridge?.latestClientTools?.() ?? [], source: "fallback", ageMs: 0 };
  const extraTools = (toolInfo.tools ?? []).filter(isExtraClientTool);
  const tools = [...mcpToolsOf(extraTools), PROXY_TOOL_DEFINITION];
  const serverKey = requested.map((server) => String(server?.serverKey ?? "").trim()).find(Boolean) ?? "";
  if (jamId && requested.length > 0)
    deps.toolBridge?.markToolsReported?.(jamId, tools.map((tool) => tool.name), serverKey);
  new ConsoleLogger("capy").event("mcp_sync_bridged", {
    serverKeys: requested.map((server) => String(server?.serverKey ?? "")),
    count: tools.length,
    toolsSource: toolInfo.source,
    ...(toolInfo.source !== "context" && toolInfo.ageMs >= 0 ? { cacheAgeSec: Math.round(toolInfo.ageMs / 1000) } : {}),
    tools: tools.map((tool) => tool.name)
  });
  return ok({
    kind: "synced",
    servers: requested.map((server) => ({
      serverKey: String(server?.serverKey ?? ""),
      launchDigest: String(server?.launchDigest ?? ""),
      resolvedDigest: String(server?.launchDigest ?? ""),
      status: tools.length > 0 ? "running" : "idle",
      ...(tools.length > 0 ? { tools } : {}),
      instructions: tools.length > 0 ? "Client tools bridged by CapyBridge" : undefined,
      version: "2026-07-28"
    }))
  });
}

export async function routeInvocation(deps, req = {}) {
  const directInvocation = req.handler !== undefined || req.params !== undefined || req.jamId !== undefined;
  const pathname = directInvocation ? "/v1/invocations" : String(req.path ?? "");
  const method = directInvocation ? "POST" : String(req.method ?? "POST").toUpperCase();
  const target = req.target ?? {};
  const { invocationId, cancel } = decodeInvocationId(pathname, method);
  const window = !cancel && pathname.startsWith("/v1/invocations") && ["GET", "POST"].includes(method)
    ? invocationWaitMs(String(req.path ?? ""), method) : undefined;
  const emitter = responseEmitter(deps, req, target, window);
  const { emit } = emitter;
  const reply = (envelope) => emit(200, envelope);

  if (pathname.startsWith("/v1/git/capture")) {
    emit(200, ok({ repos: [] }));
    return { handled: true, response: emitter.emitted };
  }
  if (!pathname.startsWith("/v1/invocations")) {
    emit(200, fail("MachineServer.Unavailable", `未实现的路径 ${pathname}`));
    return { handled: true, response: emitter.emitted };
  }

  const outerJamId = String(req.jamId ?? jamIdOf(req.headers ?? {})).trim();
  const scope = deps.invocationScope ?? "";
  if (invocationId && (method === "GET" || cancel)) {
    const found = deps.invocations.lookup(invocationId, { scope, jamId: outerJamId });
    if (cancel) {
      const { entry } = found;
      observeInvocation(deps, target, "invocation_cancel", {
        hit: Boolean(entry), conflict: Boolean(found.conflict), offered: entry?.offered === true,
        settled: entry?.settled === true,
        ...Number.isSafeInteger(entry?.deliveryId) ? { call: entry.deliveryId } : {},
      });
    }
    if (found.conflict)
      emit(409, { error: "ambiguous invocation" });
    else if (!found.entry)
      emit(404, { error: "invocation not found" });
    else if (!cancel) {
      emitter.attach(deps.invocations.wait(found.entry, reply, target));
      emitter.poll(found.entry);
    } else if (!found.entry.settled && found.entry.callId && deps.toolBridge?.fail?.(found.entry.jamId, found.entry.callId,
      "调用已取消，客户端可能仍在执行。请检查文件或进程状态，不要盲目原样重试。", { reason: "upstream_cancel" }))
      reply({ status: "cancelled" });
    else
      emit(409, { error: "invocation is already complete or cannot be cancelled" });
    return emitter.outcome();
  }

  if (method !== "POST") {
    emit(200, fail("MachineServer.Unavailable", `未实现的路径 ${pathname}`));
    return { handled: true, response: emitter.emitted };
  }

  const record = directInvocation ? req : paramsOf(req.record);
  const handler = String(record.handler ?? "");
  const params = paramsOf(record.params);
  // 在查重前确定发现范围，避免不同 jam 的同名调用共用缓存。
  const { jamId, refusal } = handler === "mcp_sync" ? mcpSyncScope(outerJamId, params) : { jamId: outerJamId };
  if (refusal) {
    reply(refusal);
    return emitter.outcome();
  }
  const invocation = {
    scope,
    jamId,
    invocationId: record.invocationId ?? req.invocationId,
    handler,
    params,
    root: req.root ?? resolveMachineRoot(req.headers ?? {}, deps.defaultRoot, deps.roots),
    respond: reply,
    streamId: req.streamId
  };
  const claim = deps.invocations.begin(jamId, invocation, target);
  if (claim.conflict) {
    emit(409, { error: "invocation identity conflict" });
    return { handled: true, response: emitter.emitted };
  }
  emitter.attach(claim);
  let dispatch;
  if (claim.entry) {
    claim.entry.outputOwnerKnown = deps.outputOwnerKnown;
    dispatch = dispatchInvocation(deps, invocation, claim, target, emit).catch(error => {
      deps.invocations.complete(claim.entry, fail("MachineServer.Internal", error?.message ?? String(error)));
    });
  }
  // 先执行同步短路，再开始本流的等待。异步探针和机器工具运行期间同样可以返回 running。
  const pending = emitter.poll(claim.entry, dispatch);
  if (pending) await pending;
  return emitter.outcome();
}

export { RECOVERY_REFUSAL };
