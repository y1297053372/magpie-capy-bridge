import assert from "node:assert/strict";
import { observeTurn } from "./dsh-compaction-turns.mjs";

// 仅在离线脚本中挂载本机 AgentLoop 和重试插件。会话、投影存储、系统提示及模型由夹具提供。
export async function replayTurns({ load, session, events, target, contextWindow, stream, compact, scenario, ask }) {
  const { Context, Service } = await load("cordis");
  const { AgentLoop } = await load("dsh-agent-loop");
  const { apply: registerRetry } = await load("dsh-llm-retry");
  const { createUserMessage, isAgentLoopRequest } = await load("dsh-llm");
  const ctx = new Context();
  const provide = (name, value) => ctx.reflect.provide(name, value);
  const noop = () => {};
  const append = session.append.bind(session);
  let agent, header = session.requestHeader(), first = true;
  const projections = [];
  provide("sessionProjections", {
    register(def) {
      let state = def.init();
      projections.push(event => { state = def.apply(state, event); });
      const read = () => state;
      return { readerFor: () => read, stateOf: read };
    },
  });
  Object.assign(session, {
    append(...args) {
      const event = append(...args);
      if (event.type === "request/header") header = event.data.header;
      for (const update of projections) update(event);
      ctx.emit("session/event", session, event);
      if (event.type === "llm/retry" && scenario === "cancel-retry") agent.cancel({ kind: "user" });
      return event;
    },
    snapshotEvents: () => [...events],
    deriveMessages: () => session.surface.nodes.map(seq => session.deriveEventMessage(events[seq])),
    requestHeader: () => header,
    requestContext: () => ({ ...target, contextWindow }),
  });
  provide("sessions", { enter: () => noop, announce: noop });
  provide("agents", { enter: () => noop, announce: noop, setFactory: () => noop,
    turnBoundaryOf: () => ({ lastTurn: 1 }), withInitiator: (_, run) => run() });
  provide("tools", { getAll: () => [] });
  provide("systemPrompt", { variable: noop, refreshContext: a => a,
    assemble: () => ({ contexts: [], tools: [], systemUpdates: () => [] }) });
  // 只在首轮合成策略中允许一次重试。HTTP 400 不触发 SDK 自带重试。
  async function* run(request) {
    assert.ok(isAgentLoopRequest(request));
    for await (const chunk of stream(request)) {
      if (first && chunk.type === "finish" && chunk.reason.kind === "error") {
        if (scenario.startsWith("partial")) yield { type: "text-delta", index: 0, text: "partial" };
        if (scenario === "tool-error") yield { type: "block-start", index: 0, blockType: "tool-call" };
        if (["cancel", "partial-cancel", "cancel-race"].includes(scenario)) {
          agent.cancel({ kind: "user" });
          // 另测取消时结束帧已离开模型、却未记入 attempt 的情况。
          if (scenario !== "cancel-race") return;
        }
      }
      yield chunk;
    }
  }
  provide("llm", { prepareCall: config => ({ config, context: { contextWindow },
    stream: request => observeTurn(session, request, run(request)),
    ...first && scenario.includes("retry") && { retryPolicy: { mode: "normal", retryableCodes: ["INVALID_REQUEST"],
      initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0, maxRetries: 1 } },
  }) });
  if (compact) ctx.on("agent/pre-step", async ({ signal }, next) => {
    if (first) await compact(agent, signal);
    return next();
  });
  const loop = new AgentLoop(ctx, { maxParallelToolCalls: { get: () => 1 } });
  await loop[Service.init]();
  await registerRetry(ctx);
  const handle = await loop.initializeAgent(ctx, {
    session, agentOptions: target, source: "resume", data: { flush: noop, close: noop },
  });
  agent = handle.agent;
  try {
    const turn = async text => {
      agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text }] }));
      await agent.whenIdle();
      first = false;
      assert.equal(events.at(-1)?.type, "turn/end");
      return events.at(-1).data.reason.kind;
    };
    return await ask(turn);
  } finally {
    await handle.dispose();
    await ctx.fiber.dispose();
  }
}
