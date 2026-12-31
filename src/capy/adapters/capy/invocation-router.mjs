import { CAPY_WORKTREE_INSTRUCTION_NOTICE, isCapyWorktreeFrameworkPath } from "../../application/framework-reads.mjs";
import { matchCapyBootstrapProbe, runCapyBootstrapProbe } from "../../application/bootstrap-probes.mjs";
import { isExtraClientTool, mcpToolsOf, PROXY_TOOL_DEFINITION } from "../../application/tool-bridge.mjs";
import { contextOf, fail, machineRefusal, ok, runMachineTool } from "./device-machine-tools.mjs";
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

function responseEmitter(deps, req) {
  let emitted;
  const responder = req.respond ?? deps.respond;
  const emit = (status, payload) => {
    emitted = { status, payload };
    if (typeof responder === "function")
      responder(status, payload);
    return emitted;
  };
  return { emit, get emitted() { return emitted; } };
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
  const recovery = recoveryDecision(deps, jamId, handler);
  if (recovery)
    return complete(recovery);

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

  const context = recoveryTextOnlyOf(deps, jamId).context;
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
    if (!isResponseOpen(deps, target)) {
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
      if (target)
        target.deliveryId = claim.entry.deliveryId;
      return;
    }
    if (outcome?.refusal) {
      complete(ok(outcome.refusal));
      return;
    }
  }

  const ctx = routerContext(deps, jamId, root);
  const immediate = machineRefusal(handler, ctx) ?? deps.invocations.toolOutput(claim.entry, handler, params, ctx.root);
  if (immediate) {
    complete(immediate);
    return;
  }
  const result = await runMachineTool(handler, params, ctx);
  if (handler === "worktree_ensure" && result.status === "succeeded") {
    const created = result.result?.root;
    if (jamId && typeof created === "string" && created)
      deps.roots?.set?.(jamId, created);
  }
  complete(result);
}

export function routeMcpSync(deps, jamId, params = {}) {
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
  const emitter = responseEmitter(deps, req);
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

  const { invocationId, cancel } = decodeInvocationId(pathname, method);
  const jamId = String(req.jamId ?? jamIdOf(req.headers ?? {})).trim();
  const scope = deps.invocationScope ?? "";
  if (invocationId && (method === "GET" || cancel)) {
    const found = deps.invocations.lookup(invocationId, { scope, jamId });
    if (found.conflict)
      emit(409, { error: "ambiguous invocation" });
    else if (!found.entry)
      emit(404, { error: "invocation not found" });
    else if (!cancel)
      target.detach = deps.invocations.wait(found.entry, reply, target).detach;
    else if (found.entry.callId && deps.toolBridge?.fail?.(found.entry.jamId, found.entry.callId,
      "调用已取消，客户端可能仍在执行。请检查文件或进程状态，不要盲目原样重试。"))
      reply({ status: "cancelled" });
    else
      emit(409, { error: "invocation is already complete or cannot be cancelled" });
    return { handled: true, deferred: !emitter.emitted, response: emitter.emitted };
  }

  if (method !== "POST") {
    emit(200, fail("MachineServer.Unavailable", `未实现的路径 ${pathname}`));
    return { handled: true, response: emitter.emitted };
  }

  const record = directInvocation ? req : paramsOf(req.record);
  const handler = String(record.handler ?? "");
  const params = paramsOf(record.params);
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
  target.detach = claim.detach;
  if (!claim.entry)
    return { handled: true, deferred: !emitter.emitted, response: emitter.emitted };
  claim.entry.outputOwnerKnown = deps.outputOwnerKnown;
  try {
    await dispatchInvocation(deps, invocation, claim, target, emit);
  } catch (error) {
    deps.invocations.complete(claim.entry, fail("MachineServer.Internal", error?.message ?? String(error)));
  }
  return { handled: true, deferred: !emitter.emitted, response: emitter.emitted };
}

export { RECOVERY_REFUSAL };
