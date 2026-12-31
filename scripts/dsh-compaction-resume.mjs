import { isDeepStrictEqual as same } from "node:util";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { hashDigests, messageDigestsOf, replyDigest, sentHistoryOf } from "../src/capy/application/conversation.mjs";
import { threadStateOf } from "../src/capy/application/thread-state.mjs";
import { isTurnUpdate } from "../src/capy/application/turn-history.mjs";
import { PROMPT_CHAR_LIMIT, textOfContent } from "../src/capy/domain/chat.mjs";
import { sameProjection } from "./dsh-compaction-evidence.mjs";
import { captureSurface } from "./dsh-compaction-history.mjs";
import { readText } from "./dsh-compaction-inbox.mjs";
import { captureTurn } from "./dsh-compaction-turns.mjs";
import { creationGuard, waitForModel } from "./dsh-compaction-trial.mjs";

const digest = value => hashDigests([JSON.stringify(value)]);
const reject = reason => ({ reason });

// 只给父进程留下已核对的分支、引用和短视图边界。不能从相同正文或磁盘上的创建占位推导投递状态。
function boundary(registry, source, scope) {
  const { entries, responses } = registry.store.readAccount(source.accountKey);
  const family = hashDigests([scope]);
  const rows = entries.filter(row => row.key === scope || row.forkOf === family);
  const refs = responses.filter(r => r.entryKey === source.key).map(r => r.responseId).sort();
  const current = registry.get(source.key);
  const local = [...registry.responses].filter(([, r]) => r.entry === current).map(([id]) => id).sort();
  if (!refs.length || !same(refs, local) || !rows.some(row => row.key === source.key
    && row.generation === source.generation && row.jamId === source.jamId && row.prefixHash === source.prefixHash
    && row.sentCount === source.sentCount && row.replyHash === source.replyHash)) return;
  return digest([rows, refs]);
}

// 在同一条目上一次提交短输入的位置、完整答复和新引用。原线程没有重建，旧引用继续有效。
// 回放没有为跳过的回合建立可重建的历史证明，不能据此再轮换。
function bindAnswer(registry, entry, messages, text, responseId) {
  const digests = messageDigestsOf(messages);
  const now = registry.now();
  const patch = {
    lastUsed: now, previousPrefixHash: entry.prefixHash, prefixHash: hashDigests(digests),
    sentCount: messages.length, sentHistory: sentHistoryOf(messages, digests), msgDigests: digests,
    replyHash: replyDigest({ role: "assistant", content: text }), rewindPoints: [], rotationHistoryComplete: false,
  };
  if (!patch.replyHash) return false;
  registry.entries.set(entry.key, { ...entry, ...patch });
  registry.responses.set(responseId, { entry, lastUsed: now });
  let saved = false;
  try {
    saved = registry.persistAccount(entry.accountKey, entry.key) !== false;
  } finally {
    registry.entries.set(entry.key, entry);
    if (!saved) registry.responses.delete(responseId);
  }
  if (saved) Object.assign(entry, patch);
  return saved;
}

// 仅在原支已选定且两端已经核对本次替换时调用。重载可以换注册表，不能换观察者或会话。
export function prepareResumption({ session, registry: original, source, scope, transaction, retired,
  hub, responseId: failedId, failedRequest, signal }) {
  const { dir } = original.store;
  const baseline = boundary(original, source, scope);
  if (!baseline || source.recoveryRootHash || source.derived) return;
  const { id, seq, surface } = session;
  const count = surface.nodes.length;
  const anchor = captureSurface(session).stamp(count);
  const lastQuestion = digest(session.eventAt(surface.nodes.at(-1)));
  const { provider, model } = session.requestHeader().config;
  const turn = captureTurn(session, failedRequest);
  if (failedRequest.signal && !turn) return;
  let consumed = false, running = false;

  return async function resume({ current, next, follow, registry, responseId, probe, send, timeoutMs }, dispatched) {
    if (consumed || running) return reject(consumed ? "consumed" : "busy");
    running = true;
    let lease, reservation, reason = "origin";
    try {
      const store = registry.store;
      if (current !== session || session.id !== id || next === failedRequest
        || !(store instanceof FileConversationStore) || store.dir !== dir
        || !responseId || responseId === failedId || retired.includes(digest(responseId))) return reject(reason);
      const wire = readText(follow.packet, model, false);
      if (wire.reason) return wire;
      const { messages } = wire;
      const appended = messages.length === count + 1;
      const text = textOfContent(messages.at(-1)?.content);
      if (!text.trim() || text.length > PROMPT_CHAR_LIMIT || isTurnUpdate(messages.at(-1))) return reject("question");
      if (!turn && next.signal) return reject("origin");
      if (turn && next.signal === failedRequest.signal) return reject("retry");
      const snapshot = structuredClone(next.messages);
      const packet = structuredClone(follow.packet);
      const extraSeq = turn ? session.seq - 1 : seq;
      const extra = appended && structuredClone(session.eventAt(extraSeq));
      const validInput = () => {
        const { config: route, tools } = session.requestHeader();
        if (signal.aborted || next.signal?.aborted || session.id !== id || next.sessionId !== id
          || follow.request !== next || next.purpose !== undefined || next.model !== model || next.provider !== provider
          || route.provider !== provider || route.model !== model || wire.sessionId !== id || wire.key !== scope
          || wire.model !== model || !same(packet, follow.packet) || !same(snapshot, next.messages)
          || tools?.length || next.tools !== undefined || next.toolHistory?.length
          || session.surface.nodes.length !== count + Number(appended)
          || (turn ? !appended || !turn(next) : session.seq !== seq + Number(appended))) return false;
        const view = captureSurface(session);
        if (view.stamp(count) !== anchor || digest(session.eventAt(session.surface.nodes[count - 1])) !== lastQuestion
          || !same(view.messages, next.messages) || !sameProjection(next.messages, messages)) return false;
        if (!appended) return true;
        const event = session.eventAt(extraSeq);
        return same(extra, event) && !event?.sourceEventSeqs?.length && session.surface.nodes.at(-1) === extraSeq
          && event?.seq === extraSeq && event.type === "user/message"
          && event.surfaceOp === "append" && event.data?.role === "user" && event.data.source?.kind === "user";
      };
      if (!validInput()) return reject("projection");
      if (dispatched && !appended) return reject("unconfirmed");
      const entry = registry.get(source.key);
      const guard = creationGuard({ registry, source, scope, transaction }, entry, responseId);
      const check = () => {
        if (!validInput() || registry.store !== store || !entry || registry.get(source.key) !== entry
          || (lease ? lease.entry !== entry || !lease.isCurrent() : entry.busy)
          || entry.dropped || entry.heldTool || entry.toolRecovery || entry.recoveryAttempt || entry.needsProbe
          || entry.recoveryRootHash || entry.derived || entry.accountKey !== source.accountKey
          || entry.modelId !== model || entry.orgId !== source.orgId || entry.targetKey !== source.targetKey
          || entry.jamId !== source.jamId || entry.generation !== source.generation
          || entry.sentCount !== source.sentCount || entry.prefixHash !== source.prefixHash || entry.replyHash !== source.replyHash
          || entry.rotationHistoryComplete !== source.rotationHistoryComplete
          || registry.responses.size >= registry.max || registry.getResponse(responseId) || registry.getResponse(failedId)
          || hub.hasPending(source.jamId) || hub.invocations.hasPendingForJam(source.jamId) || hub.sessionOf(source.jamId)
          || !registry.matchesDisk(source.accountKey, source.key, scope) || boundary(registry, source, scope) !== baseline)
          throw new Error("changed");
        const previous = guard.prior();
        if ((dispatched || reservation) ? previous?.reason !== "attempted" : previous) throw new Error("attempt");
      };
      reason = "unavailable";
      check();
      lease = await registry.acquire(source.key);
      check();
      const wait = run => waitForModel(run, [signal, next.signal], timeoutMs);
      const detail = await wait(() => probe(source.jamId));
      if (detail?.id !== source.jamId || threadStateOf(detail) !== "idle") return reject("state");
      check();
      // 未创建过时也须与其他实例的创建争同一占位。调用发送回调以后，任何错误均不可重试。
      if (!dispatched) {
        reservation = guard.reserve();
        if (reservation.reason) return reservation;
        check();
      }
      const events = await wait(() => {
        consumed = true;
        reason = "send";
        return send({ jamId: source.jamId, text });
      });
      if (!Array.isArray(events) || events.length !== 2 || events[0]?.type !== "delta"
        || typeof events[0].text !== "string" || !events[0].text.trim()
        || events[1]?.type !== "done" || events[1].finishReason !== "stop") return reject("incomplete");
      reason = "binding";
      check();
      if (!bindAnswer(registry, entry, messages, events[0].text, responseId)) return reject(reason);
      return { committed: "text", text: events[0].text, skipped: appended };
    } catch {
      return reject(reason);
    } finally {
      if (!consumed) reservation?.undo?.();
      lease?.release();
      running = false;
    }
  };
}
