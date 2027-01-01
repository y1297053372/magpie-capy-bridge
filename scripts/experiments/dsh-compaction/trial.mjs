import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FileConversationStore } from "../../../src/capy/adapters/capy/conversation-store.mjs";
import { ChatUseCase } from "../../../src/capy/application/chat.mjs";
import { hashDigests, messageDigestsOf, replyDigest } from "../../../src/capy/application/conversation.mjs";
import { threadStateOf } from "../../../src/capy/application/thread-state.mjs";
import { beginThreadTransition } from "../../../src/capy/application/thread-transition.mjs";
import { parseClientTools, ToolBridgeHub } from "../../../src/capy/application/tool-bridge.mjs";
import { PromptToolBridge } from "../../../src/capy/application/tools.mjs";
import { buildPrompt } from "../../../src/capy/domain/chat.mjs";
import { compareBranch, previousTurn } from "./evidence.mjs";
import { recordCheckpoint, recordFollowUp, verifiedHistory } from "./history.mjs";

// 仅供受控的离线回放。原轮与下轮使用相同的角色标签和新问题，超限时两边都不裁剪。
const promptOf = messages => buildPrompt(messages, { allowTruncation: false, nonce: "offline-check" });

// 即使假模型一直不返回，超时或通道关闭也必须结束等待。迟到结果不能再触发提交。
export async function waitForModel(run, signals, timeoutMs = 5000) {
  const signal = AbortSignal.any(signals.filter(Boolean));
  signal.throwIfAborted();
  const stop = Promise.withResolvers();
  const cancel = () => stop.reject(new Error("stopped"));
  const timer = setTimeout(cancel, timeoutMs);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([stop.promise, run()]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

// 原轮和切换后的普通追问经过实际的会话编排。只替换设备、应用和实时流，不接入网络。
export function createReplayClient(registry, hub = new ToolBridgeHub(), onSend) {
  const session = { uid: "local", orgId: "offline", clerk: {} };
  const creates = [], sends = [], probes = [];
  const history = [];
  const create = ({ jamId, modelId, message }) => {
    creates.push({ jamId, modelId, message });
    return { id: jamId, primaryMachine: { kind: "device" }, ask: null };
  };
  const probe = id => {
    probes.push(id);
    return { id, status: "idle" };
  };
  const chat = new ChatUseCase({
    logger: { event(name, { reason } = {}) {
      if (name === "history_resume_blocked" || name === "reuse_invalid") history.push(reason);
    } },
    conversations: registry, toolBridge: hub, reuseEnabled: true, nativeBridgePrimary: true,
    clock: Date, ids: { ulid: randomUUID, uuid: randomUUID }, tools: new PromptToolBridge(), toolsEnabled: true,
    device: { async ensure() { return { id: "offline" }; } },
    app: {
      async sessionJwt() {},
      async createJam(_, org, input) { return create(input); },
      async getJam(_, org, id) { return probe(id); },
      async sendMessage(_, org, jamId, { text }) {
        sends.push({ jamId, text });
        onSend?.(jamId);
      },
    },
    realtime: { async *stream({ jamId, onSubscribed }) {
      onSubscribed?.();
      if (!hub.hasPending(jamId) || hub.contextOf(jamId)?.offeredCallIds?.size)
        yield { type: "delta", text: "ok" };
      yield { type: "done", finishReason: "stop" };
    } },
  });
  async function turn(scope, request, responseId) {
    const events = [];
    const run = { conversationKey: scope, responseId };
    const start = sends.length;
    for await (const event of chat.stream(session, request, run)) events.push(event);
    history.push(run.historyKind);
    try { recordFollowUp(registry, run, request, events, sends.slice(start)); }
    catch {} // 追问已完成。缺少独立记录只禁止下一次切换。
    return events;
  }
  return { hub, creates, sends, probes, turn, probe, create, history };
}

function shorterPrompt({ summary, follow }) {
  const before = promptOf([...previousTurn(summary, follow), follow.messages.at(-1)]);
  const after = promptOf(follow.messages);
  return before && after && after.length < before.length ? after : null;
}

async function firstResult(events) {
  let text = "";
  for await (const event of events) {
    if (event.type === "delta" && typeof event.text === "string") text += event.text;
    else if (event.type === "held_tool") return { text, tool: true };
    else if (event.type === "done" && event.finishReason === "stop" && text.trim()) return { text };
    else return;
  }
}

function writeAttempt(file, transaction) {
  const fd = openSync(file, "wx", 0o600);
  // 只有独占创建者在确定未调用模型时可撤销。一旦可能已投递，保留到临时目录清理。
  const undo = () => {
    try { unlinkSync(file); } catch {} // 撤销不明时继续阻止重试。
  };
  try {
    try {
      writeFileSync(fd, transaction);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    undo();
    throw error;
  }
  return { undo };
}

// 合成实例只允许从同一原支边界发起一次切换。不同事务也不能抢占结果未知的创建。
// 只用测试的临时目录，版本 1 快照仍由原注册表提交。两个文件不构成原子事务。
const memoryAttempts = new WeakMap();
export function creationGuard({ registry, source, scope, transaction }, entry, responseId) {
  const conflict = previous => ({ reason: previous === transaction ? "attempted" : "conflict" });
  if (!/^[a-f0-9]{32}$/u.test(transaction)) throw new Error("unverified transaction");
  const { store } = registry;
  const boundary = hashDigests([JSON.stringify([
    source.accountKey, source.orgId, source.modelId, source.targetKey ?? "", scope, source.key,
    source.generation, source.jamId, source.sentCount, source.prefixHash, source.replyHash,
  ])]);
  if (!store) {
    function prior() {
      const saved = memoryAttempts.get(entry);
      if (saved?.boundary === boundary) return conflict(saved.transaction);
    }
    function reserve() {
      const previous = prior();
      if (previous) return previous;
      memoryAttempts.set(entry, { boundary, transaction });
      return { undo: () => memoryAttempts.delete(entry) };
    }
    return { prior, reserve };
  }
  if (!(store instanceof FileConversationStore) || !store.dir) throw new Error("missing snapshot");
  const file = join(store.dir, `trial-${boundary}.attempt`);
  function prior() {
    // 老快照载入后会补本进程代次，不能把它当作跨实例标识。
    const { entries, responses } = store.readAccount(source.accountKey);
    const row = entries.find(r => r.key === source.key);
    if (row?.generation !== source.generation || row.jamId !== source.jamId
      || row.sentCount !== source.sentCount || row.prefixHash !== source.prefixHash || row.replyHash !== source.replyHash
      || responses.some(r => r.responseId === responseId)) throw new Error("unverified snapshot");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.size !== 32) throw new Error("incomplete attempt");
    const previous = readFileSync(file, "utf8");
    if (!/^[a-f0-9]{32}$/u.test(previous)) throw new Error("invalid attempt");
    return conflict(previous);
  }
  // 探测前的只读检查只能减少无效请求。实际互斥依靠独占创建，争用或读写异常不能重试。
  function reserve() {
    try { return prior() || writeAttempt(file, transaction); }
    catch (error) {
      if (error.code === "EEXIST") return prior() || { reason: "reservation" };
      throw error;
    }
  }
  return { prior, reserve };
}

// 在完整提交证据和两端原分支核对之后才调用。所有传输均由本机合成模型提供。
// 不经阈值判断，复用原键轮换的提交和回滚语义，旧引用随旧映射失效。
export async function runShortCandidate(proof, trial, changed, signals, prepareResume) {
  const { registry, source, scope, follow } = proof;
  const { hub, responseId } = trial;
  const store = registry.store;
  const messages = follow.messages;
  const pending = id => hub.hasPending(id) || hub.invocations.hasPendingForJam(id);
  const wait = run => waitForModel(run, signals, trial.timeoutMs);
  let lease, transition, candidate, reservation, retired, dispatched = false, committed = false;
  let failed, deferred = false;
  const check = () => {
    const entry = registry.get(source.key);
    if (changed() || registry.store !== store || !compareBranch(proof, lease).matched
      || entry.sentCount !== source.sentCount || entry.rotationHistoryComplete !== source.rotationHistoryComplete
      || entry.accountKey !== source.accountKey || entry.orgId !== source.orgId
      || entry.targetKey !== source.targetKey || entry.modelId !== follow.model
      || !registry.matchesDisk(entry.accountKey, entry.key, scope)
      || pending(entry.jamId) || hub.sessionOf(entry.jamId)
      || !responseId || registry.getResponse(responseId)) throw new Error("unavailable");
    const history = verifiedHistory(proof, entry, responseId);
    if (history.reason) {
      reason = history.reason;
      throw new Error("unverified history");
    }
    retired = history.retired;
  };
  let reason = "unavailable";
  try {
    check();
    const prompt = shorterPrompt(proof);
    if (!prompt) return { reason: "prompt" };
    lease = await registry.acquire(source.key);
    if (lease.busy) return { reason };
    check();
    reason = "reservation";
    const guard = creationGuard(proof, lease.entry, responseId);
    const previous = guard.prior();
    if (previous) return previous;
    // 只允许本次核对的持有者观察投递边界。另一实例命中占位时不能获得续聊资格。
    if (store && !trial.tools?.length) failed = prepareResume?.(retired);
    reason = "unavailable";
    const detail = await wait(() => trial.probe(source.jamId));
    const state = threadStateOf(detail);
    if (detail?.id !== source.jamId || (state !== "idle" && state !== "failed")) {
      deferred = detail?.id === source.jamId && state === "running";
      return { reason: "state" };
    }
    check();
    const digests = messageDigestsOf(messages);
    transition = beginThreadTransition({
      kind: "rotated", prompt, source: lease.entry, responseId, messages, digests, clientRoot: "",
      historyComplete: false, release: lease.release, checkSource: check, hasPending: pending,
      options: { conversations: registry, clock: Date },
    });
    const jamId = randomUUID();
    if (registry.hasJam(jamId) || hub.contextOf(jamId) || pending(jamId)) return { reason };
    candidate = jamId;
    // 仅独立工具对照组显式声明新工具。摘要、旧桥和 HTTP 元数据均不能提供工具表。
    const tools = parseClientTools(trial.tools ?? []);
    if (tools.length) hub.register(jamId, { clientTools: tools });
    reason = "reservation";
    const create = trial.create.bind(trial);
    reservation = guard.reserve();
    if (reservation.reason) return reservation;
    check();
    const created = await wait(() => {
      reason = "create";
      dispatched = true;
      return create({ jamId, modelId: follow.model, message: transition.prompt });
    });
    if (created?.id !== jamId || created.primaryMachine?.kind !== "device") return { reason };
    check();
    reason = "incomplete";
    const first = await wait(() => firstResult(created.events));
    if (!first || (!first.tool && pending(jamId))) return { reason };
    let calls, toolRecovery;
    if (first.tool) {
      calls = hub.callsForDelivery(jamId, hub.flushHeld(jamId, { includeQueued: true }));
      if (!calls.length || calls.length > 128) return { reason: "tool" };
      toolRecovery = {
        batchHash: hashDigests(calls.map(call => call.id).sort()), rootHash: hashDigests([""]), timedOut: false,
        count: calls.length, sentCount: messages.length, prefixHash: hashDigests(digests),
      };
    }
    reason = "binding";
    const { text } = first;
    transition.finish(jamId, {
      completed: !calls, heldTool: Boolean(calls), needsProbe: Boolean(calls), toolRecovery,
      replyHash: replyDigest({ role: "assistant", content: text, toolCalls: calls }),
    }, bound => {
      committed = true;
      // 绑定成功后再写。掉电或写入失败均不能推断未交付，更不能撤销已经生效的映射。
      if (!calls) {
        try { recordCheckpoint(proof, bound, responseId, retired); } catch {}
      }
    });
    if (!committed) return { reason };
    if (calls) hub.contextOf(jamId).offeredCallIds = new Set(calls.map(call => call.id));
    return calls ? { committed: "tool", calls, text } : { committed: "text", text };
  } catch {
    return { reason };
  } finally {
    if (!dispatched) reservation?.undo?.();
    if (!committed) {
      if (transition) transition.fail(candidate);
      else lease?.release();
      if (candidate) hub.unregister(candidate);
      if (dispatched || deferred) {
        try { failed?.(dispatched); } catch {} // 观察证据已失效时只保留原失败结果。
      }
    }
  }
}
