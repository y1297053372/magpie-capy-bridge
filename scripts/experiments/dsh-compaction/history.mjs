import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { FileConversationStore } from "../../../src/capy/adapters/capy/conversation-store.mjs";
import { hashDigests, hashMessages, replyDigest } from "../../../src/capy/application/conversation.mjs";
import { textOfContent } from "../../../src/capy/domain/chat.mjs";
import { previousTurn } from "./evidence.mjs";

const digest = value => hashDigests([JSON.stringify(value)]);
const isDigest = value => typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);

// 仅父进程能取得事件来源。节点下标按替换前后的各自顺序保存，不能按事件序号排序。
// 检查点对应的命令、摘要、替换关系和保留区也参与核对，不能只认相同文本。
export function captureSurface(session) {
  const { replaceGeneration } = session.surface;
  const nodes = [...session.surface.nodes];
  const read = seq => session.deriveEventMessage(session.eventAt(seq));
  const messages = nodes.map(read);
  const head = messages[0]?.role === "system" ? 1 : 0;
  const checkpoint = messages[head]?.source;
  const seq = nodes[head];
  function stamp(count) {
    const positions = nodes.slice(0, count);
    const origin = checkpoint?.kind === "compact-checkpoint"
      ? (checkpoint.sourceCommandId ? [-3, -2, -1, 0, 1, 2] : [-2, -1, 0, 1]).map(offset => session.eventAt(seq + offset))
      : null;
    return digest([session.id, replaceGeneration, positions, positions.map(read), origin]);
  }
  const initial = stamp(nodes.length);
  return { messages, checkpoint, stamp, unchanged: () => stamp(nodes.length) === initial };
}

// 独立于版本 1 会话文件与创建占位。只记检查点长度、核对摘要和已失效的引用摘要。
// 只有实际提交的纯文字首轮可建立起点，只有观察到普通追问完整结束才可推进。
const maxRetired = 256;
const references = (registry, entry) => [...registry.responses].filter(([, r]) => r.entry === entry).map(([id]) => id).sort();

function recordAt(registry, scope, entry, messages, replyHash, exclude) {
  const { store } = registry;
  if (!(store instanceof FileConversationStore) || !store.dir || !replyHash) return;
  const refs = references(registry, entry);
  const { entries, responses } = store.readAccount(entry.accountKey);
  const row = entries.find(r => r.key === entry.key);
  if (row?.generation !== entry.generation || row.jamId !== entry.jamId || row.rotationHistoryComplete !== false) return;
  const disk = responses.filter(r => r.entryKey === entry.key).map(r => r.responseId).sort();
  if (!same(refs, disk)) return;
  const ids = refs.filter(id => id !== exclude);
  if (!ids.length) return;
  const boundary = digest([scope, entry.accountKey, entry.orgId, entry.modelId, entry.targetKey ?? "",
    entry.key, entry.generation, entry.jamId, messages.length, hashMessages(messages), replyHash]);
  const file = join(store.dir, "trial-" + boundary + ".proof");
  const verify = (count, anchor, retired) => digest([boundary, count, anchor, retired, ids,
    messages.map(m => [m.role, textOfContent(m.content)])]);
  return {
    write({ count, anchor, retired }) {
      if (retired.length > maxRetired || ids.some(id => retired.includes(digest(id)))) return;
      const saved = verify(count, anchor, retired);
      writeFileSync(file, JSON.stringify({ count, anchor, retired, saved }), { flag: "wx", mode: 0o600 });
    },
    read() {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 10240) return;
      const { count, anchor, retired, saved } = JSON.parse(readFileSync(file, "utf8"));
      if (Number.isSafeInteger(count) && count > 0 && count <= messages.length && isDigest(anchor)
        && Array.isArray(retired) && retired.length <= maxRetired && retired.every(isDigest)
        && saved === verify(count, anchor, retired)) return { count, anchor, retired };
    },
  };
}

export function recordCheckpoint({ registry, scope, replacement, follow }, entry, responseId, retired) {
  if (registry.getResponse(responseId) !== entry || entry.rotationHistoryComplete !== false) return;
  const { messages } = follow;
  recordAt(registry, scope, entry, messages, entry.replyHash)?.write({
    count: messages.length, anchor: replacement.stamp(messages.length), retired,
  });
}

export function recordFollowUp(registry, run, request, events, sent) {
  if (!registry.store || run.historyKind !== "matched" || request.tools !== undefined || sent.length !== 1
    || events.length !== 2 || events[0].type !== "delta" || events[1].type !== "done"
    || events[1].finishReason !== "stop") return;
  const { messages } = request;
  const { conversationKey: scope, responseId } = run;
  const entry = registry.getResponse(responseId);
  const previous = messages.slice(0, -2);
  if (!entry || entry.rotationHistoryComplete !== false || entry.heldTool || entry.needsProbe
    || sent[0].jamId !== entry.jamId || messages.at(-1)?.role !== "user"
    || sent[0].text !== textOfContent(messages.at(-1).content)
    || entry.sentCount !== messages.length || entry.prefixHash !== hashMessages(messages)
    || entry.previousPrefixHash !== hashMessages(previous)
    || entry.replyHash !== replyDigest({ role: "assistant", content: events[0].text })) return;
  const prior = recordAt(registry, scope, entry, previous, replyDigest(messages.at(-2)), responseId)?.read();
  if (prior) recordAt(registry, scope, entry, messages, entry.replyHash)?.write(prior);
}

// 首次检查点在当前输入中的位置不变。至少一个新增问答必须已经在该代短线程上完成。
// 后续替换仍须独立通过两端的覆盖区、尾部、前缀和最后答复核对。
export function verifiedHistory({ registry, scope, prior, replacement, summary, follow }, entry, responseId) {
  const before = prior.messages;
  const checkpoints = before.filter(m => m?.source?.kind === "compact-checkpoint");
  const retiring = references(registry, entry).map(digest);
  if (entry.rotationHistoryComplete === true)
    return checkpoints.length ? { reason: "checkpoint" } : { retired: retiring };
  if (entry.rotationHistoryComplete !== false || checkpoints.length !== 1
    || prior.checkpoint?.kind !== "compact-checkpoint" || !prior.checkpoint.compactionId) return { reason: "checkpoint" };
  if (prior.checkpoint.compactionId === replacement.checkpoint?.compactionId) return { reason: "transaction" };
  const original = previousTurn(summary, follow);
  let record;
  try { record = recordAt(registry, scope, entry, original.slice(0, -1), entry.replyHash)?.read(); }
  catch { return { reason: "history_record" }; }
  if (!record) return { reason: "history_record" };
  if (record.count + 2 > entry.sentCount || (entry.sentCount - record.count) % 2) return { reason: "no_turn" };
  if (entry.previousPrefixHash !== hashMessages(original.slice(0, -3))) return { reason: "previous_prefix" };
  if (record.retired.includes(digest(responseId))) return { reason: "retired_response" };
  if (record.retired.length + retiring.length > maxRetired) return { reason: "reference_limit" };
  if (record.anchor !== prior.stamp(record.count)) return { reason: "checkpoint" };
  for (let i = record.count; i < entry.sentCount; i += 2) {
    if (before[i]?.role !== "assistant" || !replyDigest(before[i])
      || before[i + 1]?.role !== "user" || before[i + 1].source?.kind !== "user"
      || !textOfContent(before[i + 1].content).trim()) return { reason: "no_turn" };
  }
  return { retired: [...record.retired, ...retiring] };
}
