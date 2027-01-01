import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { _internal } from "../../../index.mjs";
import {
  ConversationRegistry, conversationKeyOf, hashDigests, hashMessages, messageDigestsOf, replyDigest, sentHistoryOf,
} from "../../../src/capy/application/conversation.mjs";
import { parseChatRequest } from "../../../src/capy/protocol/openai.mjs";
import { compareBranch } from "./evidence.mjs";

// 仅供合成回放。只接受父进程的专用 IPC，不提供 HTTP 接口，不能把请求体直接当作 IPC 帧。
const reject = reason => ({ reason });
export const compactHeader = "x-deepseek-harness-compact";
const fields = ["user-agent", "originator", "x-session-id", compactHeader];

export function sdkPacket(headers, body) {
  return { headers: Object.fromEntries(fields.filter(h => headers.has(h)).map(h => [h, headers.get(h)])), body };
}

// 两端分别用插件路由和 Chat 解析器读取，不接收另一端算好的会话标识或分支归属。
export function readPacket({ headers, body }, mainModel) {
  const parsed = parseChatRequest(body);
  const visible = _internal.conversationOf(null, { headers }, "/chat/completions");
  const conversation = { ...visible, conversationId: parsed.conversationId };
  const keyFor = modelId => conversationKeyOf({ accountKey: "local@offline", orgId: "offline", targetKey: "",
    modelId, messages: parsed.messages, conversation });
  return {
    messages: parsed.messages, model: parsed.model, key: keyFor(parsed.model), mainKey: keyFor(mainModel),
    sessionId: visible.sessionId, session: Boolean(visible.sessionId), compact: headers[compactHeader] === "1",
  };
}

function plainText(m) {
  return ["user", "assistant", "system"].includes(m?.role)
    && m.tool_calls === undefined && m.tool_call_id === undefined
    && m.toolCalls === undefined && m.toolCallId === undefined
    && (typeof m.content === "string" || (Array.isArray(m.content) && m.content.length > 0
      && m.content.every(b => b?.type === "text" && typeof b.text === "string")));
}

export function readText(packet, mainModel, compact) {
  const { body, headers } = packet;
  if (body.tools !== undefined || body.tool_choice !== undefined) return reject("unsupported");
  const wire = readPacket(packet, mainModel);
  if (!wire.session || !wire.key || wire.compact !== compact || (!compact && Object.hasOwn(headers, compactHeader))
    || Object.keys(headers).some(h => !fields.includes(h))) return reject("routing");
  if (!body.messages.every(plainText)) return reject("unsupported");
  return wire;
}

export function createCompactionInbox({ now = () => performance.now(), ttlMs = 30000, limit = 16 } = {}) {
  const registry = new ConversationRegistry();
  const pending = new Map();
  // 父进程提供原分支编号，子进程按自己解析的会话分组，另行维护本地映射代次。
  const localKey = (scope, key) => key === scope ? scope : hashDigests([scope, key]);

  function receive({ action, ticket, scope, origin, packet, reply, evidence, expected }) {
    const time = now();
    const active = pending.get(ticket);
    for (const [key, item] of pending) if (item.until <= time) pending.delete(key);
    if ((action === "seed" || action === "open") && (typeof origin?.key !== "string" || !origin.key
      || !Number.isSafeInteger(origin.generation) || origin.generation < 1)) return reject("branch");
    if (action === "seed") {
      // 仅由原轮合成调用建立基线，后续请求无权补造原始前缀或答复。
      const previous = readText(packet, packet.body.model, false);
      if (previous.reason) return previous;
      if (reply?.role !== "assistant" || !plainText(reply) || !replyDigest(reply)) return reject("reply");
      const { messages, key: family, model } = previous;
      const key = localKey(family, origin.key);
      registry.bind(key, { jamId: randomUUID(), modelId: model, sentCount: messages.length,
        parentGeneration: origin.generation, forkOf: key === family ? undefined : hashDigests([family]),
        prefixHash: hashMessages(messages), replyHash: replyDigest(reply),
        sentHistory: sentHistoryOf(messages, messageDigestsOf(messages)) });
      return { seeded: true };
    }
    if (action === "open") {
      const source = registry.get(localKey(scope, origin.key));
      if (!source || source.parentGeneration !== origin.generation) return reject("branch");
      const summary = readText(packet, source.modelId, true);
      if (summary.reason) return summary;
      if (summary.mainKey !== scope) return reject("routing");
      for (const item of pending.values()) if (item.scope === scope) return reject("busy");
      if (pending.size >= limit) return reject("capacity");
      const id = randomUUID();
      pending.set(id, { scope, source: { ...source }, summary, until: time + ttlMs });
      return { ticket: id };
    }
    if (!active) return reject("unknown");
    pending.delete(ticket); // 在解析续轮之前消费，异常、取消和错配均不能重试同一编号。
    if (active.until <= time) return reject("expired");
    if (action === "cancel") return { cancelled: true };
    if (action !== "finish" || !Number.isSafeInteger(evidence?.covered) || evidence.covered <= 0
      || !Number.isSafeInteger(evidence.retained) || evidence.retained < 0) return reject("no_commit");
    const follow = readText(packet, active.source.modelId, false);
    if (follow.reason) return follow;
    return compareBranch({ ...active, registry, follow, next: { messages: expected }, evidence });
  }
  return frame => {
    try { return receive(frame); } catch { return reject("malformed"); }
  };
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  const receive = createCompactionInbox();
  process.on("message", ({ seq, frame }) => {
    const result = receive(frame);
    if (process.connected) process.send({ seq, result }, error => { if (error) process.exitCode = 1; });
  });
}
