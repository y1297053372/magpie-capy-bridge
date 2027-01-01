import { isDeepStrictEqual as same } from "node:util";
import { hashDigests, hashMessages, messageDigestsOf, replyDigest } from "../../../src/capy/application/conversation.mjs";
import { declaredHistory } from "../../../src/capy/application/turn-history.mjs";
import { textOfContent } from "../../../src/capy/domain/chat.mjs";

// 仅供离线回放。在 DSH 的 llm/stream 边界观察一次摘要调用，不从 HTTP 头或正文构造提交证明。
// 每次只接受纯文本、无省略的直接替换。返回计数或失败分类，不返回会话数据。
const reject = reason => ({ reason });
const textOnly = message => Array.isArray(message?.content) && message.content.length > 0
  && message.content.every(block => block?.type === "text" && typeof block.text === "string")
  && !message.toolCalls?.length && !message.toolCallId;

export function sameProjection(expected, actual) {
  return Array.isArray(expected) && Array.isArray(actual) && expected.length === actual.length
    && expected.every((item, i) => {
      const message = actual[i];
      return textOnly(item) && item.role === message?.role && !message.toolCalls?.length && !message.toolCallId
        && (typeof message.content === "string" || textOnly(message))
        && textOfContent(message.content) === textOfContent(item.content);
    });
}

export function observeSummary(session, request) {
  const start = session.eventAt(session.seq - 1);
  const id = start?.data?.compactionId;
  if (request.purpose !== "compaction" || start?.type !== "compaction/start" || !id)
    return () => reject("no_start");
  const { sessionId, provider, model } = request;
  const route = { ...session.requestHeader()?.config };
  if (!sessionId || sessionId !== session.id || !provider || !model || !route.provider || !route.model)
    return () => reject("scope");
  const nodes = [...session.surface.nodes];
  const generation = session.surface.replaceGeneration;
  const read = seq => {
    const event = session.eventAt(seq);
    return event && session.deriveEventMessage(event);
  };
  const messages = nodes.map(read);
  if (!messages.length || !messages.every(m => textOnly(m) && ["system", "user", "assistant"].includes(m.role)))
    return () => reject("unsupported_history");
  // 原始事件是不可变的。另取快照，能检测复用相同序号但改写了内容的测试输入。
  const before = structuredClone(messages);
  const input = structuredClone(request.messages);

  return ({ current, result, output, next }) => {
    // 手动路径在 end 后还会 flush，压力路径还会复测阈值。两者都必须等引擎成功返回。
    if (!result || request.signal?.aborted || next?.signal?.aborted) return reject("not_completed");
    if (current !== session || current.id !== sessionId || next?.sessionId !== sessionId
      || next.purpose !== undefined || next.provider !== route.provider || next.model !== route.model)
      return reject("scope");
    const { startSeq, summarySeq, endSeq, shadowedSeqs, shadowedRange } = result;
    if (result.compactionId !== id || startSeq !== start.seq || start.data.compactionId !== id
      || current.eventAt(startSeq) !== start
      || !Number.isSafeInteger(summarySeq) || summarySeq !== startSeq + 1 || endSeq !== summarySeq + 2)
      return reject("transaction");
    const summary = current.eventAt(summarySeq);
    const checkpoint = current.eventAt(summarySeq + 1);
    const end = current.eventAt(endSeq);
    if (summary?.type !== "compaction/summary" || summary.seq !== summarySeq || summary.data?.compactionId !== id
      || end?.type !== "compaction/end" || end.seq !== endSeq || end.data?.compactionId !== id || end.data.error !== undefined)
      return reject("transaction");
    const record = summary.data;
    if (record.provider !== provider || record.model !== model || record.llmStreamCall !== true
      || !textOnly({ content: output }) || !output.some(block => block.text.trim())
      || !same(output, record.rawOutput) || !same(output, record.summary) || !same(output, result.summary))
      return reject("summary");
    const head = before[0]?.role === "system" ? 1 : 0;
    const last = shadowedRange ? nodes.indexOf(shadowedRange.end) : -1;
    const covered = nodes.slice(head, last + 1);
    if (!covered.length || shadowedRange.start !== covered[0] || before[last].role !== "assistant"
      || !same(covered, shadowedSeqs) || !same(covered, record.shadowedSeqs)
      || !same(shadowedRange, record.shadowedRange) || record.omittedSeqs?.length
      || !Array.isArray(input) || input.at(-1)?.role !== "user" || !same(input.slice(0, -1), before.slice(0, last + 1)))
      return reject("range");
    const message = checkpoint?.data;
    if (checkpoint?.type !== "user/message" || checkpoint.seq !== summarySeq + 1 || message?.role !== "user"
      || message.source?.kind !== "compact-checkpoint" || message.source.compactionId !== id
      || !same(checkpoint.surfaceOp, { op: "replace", startSeq: covered[0], endSeq: covered.at(-1) })
      || !same(checkpoint.sourceEventSeqs, [startSeq, summarySeq, ...covered])
      || !textOnly(message) || !same(message.content.slice(1, -1), output))
      return reject("replacement");
    const after = [...nodes.slice(0, head), checkpoint.seq, ...nodes.slice(last + 1)];
    const expected = [...before.slice(0, head), message, ...before.slice(last + 1)];
    // 压力压缩一般保留未答问题。空闲时手动压缩也可能在完成后才收到第一条新问题。
    const questionAfter = before.at(-1).role === "assistant" && current.surface.nodes.length === after.length + 1;
    if (questionAfter) {
      const appended = current.eventAt(current.surface.nodes.at(-1));
      if (appended?.type !== "user/message" || appended.seq !== current.surface.nodes.at(-1)
        || appended.seq <= endSeq || appended.surfaceOp !== "append" || appended.sourceEventSeqs !== undefined)
        return reject("no_question");
      after.push(appended.seq);
      expected.push(current.deriveEventMessage(appended));
    }
    if (current.surface.replaceGeneration !== generation + 1 || !same(current.surface.nodes, after)
      || !same(before, nodes.map(read)) || !same(expected, after.map(read)))
      return reject("surface");
    const question = expected.at(-1);
    if (question?.role !== "user" || question.source?.kind !== "user" || !textOnly(question)
      || !question.content.some(block => block.text.trim())) return reject("no_question");
    if (!same(next.messages, expected) || expected.length >= before.length) return reject("projection");
    const retained = nodes.length - last - 1;
    // pre-step 压力处理时用户仍在收件箱。保留区若以答复结束，新问题不占保留名额。
    return { covered: covered.length, retained, ...questionAfter && retained > 0 && { questionAfter: true } };
  };
}

// 去掉摘要指令、重复的系统消息、检查点和本轮问题，还原上一轮的输入与答复。
export function previousTurn(summary, follow) {
  const head = summary.messages[0]?.role === "system" ? 1 : 0;
  return [...summary.messages.slice(0, -1), ...follow.messages.slice(head + 1, -1)];
}

// 仅在同一回放中有 DSH 侧证据时，对照两个 SDK 请求与压缩前已记录的分支。
// 不从网络接受 evidence，也不授予切换权限。摘要模型可变，原请求和续轮使用主模型的作用域。
export function compareBranch({ registry, source, scope, summary, follow, next, evidence }, lease) {
  if (!evidence || evidence.reason) return reject("no_commit");
  if (!summary.compact || follow.compact || !summary.session || !follow.session || !scope || follow.key !== scope)
    return reject("routing");
  const head = summary.messages[0]?.role === "system" ? 1 : 0;
  const { retained, questionAfter } = evidence;
  if (summary.messages.length !== head + evidence.covered + 1
    || (questionAfter !== undefined && (questionAfter !== true || retained < 1 || follow.messages.at(-2)?.role !== "assistant"))
    || follow.messages.length !== head + 2 + (questionAfter ? retained : Math.max(0, retained - 1))
    || follow.messages[head]?.role !== "user" || follow.messages.at(-1)?.role !== "user")
    return reject("bounds");
  const original = previousTurn(summary, follow);
  const history = declaredHistory(original, messageDigestsOf(original), false);
  const selected = registry.keyForDeclared(scope, history);
  if (selected.reason || selected.key !== source.key) return reject("branch");
  const entry = registry.get(selected.key);
  if (!entry?.jamId || entry.generation !== source.generation || entry.jamId !== source.jamId
    || (lease ? lease.entry !== entry || !lease.isCurrent() : entry.busy)
    || entry.heldTool || entry.toolRecovery || entry.needsProbe || entry.recoveryAttempt)
    return reject("unavailable");
  if (entry.sentCount !== original.length - 1 || entry.prefixHash !== source.prefixHash
    || hashMessages(original.slice(0, -1)) !== entry.prefixHash) return reject("prefix");
  if (!entry.replyHash || entry.replyHash !== source.replyHash || replyDigest(original.at(-1)) !== entry.replyHash)
    return reject("reply");
  // 恢复出的旧前缀不含检查点与新问题，须单独比对线上格式与 DSH 已核对的下轮输入。
  if (!sameProjection(next.messages, follow.messages)) return reject("wire_projection");
  return { matched: true };
}

// 只核对当前版本的连续事件。命令的成功来源必须是摘要事件本身，不能是替换后的 user 节点。
function commandResult(session, start, commandId, run) {
  const summarySeq = start.seq + 1;
  const endSeq = summarySeq + 2;
  const record = session.eventAt(summarySeq)?.data;
  const checkpoint = session.eventAt(summarySeq + 1)?.data?.source;
  const end = session.eventAt(endSeq)?.data;
  const done = session.eventAt(endSeq + 1);
  if (!commandId || start.data.turn !== null || end?.turn !== null
    || run?.type !== "command/run" || run.seq !== start.seq - 1 || session.eventAt(run.seq) !== run
    || run.data?.name !== "compact" || run.data.source?.kind !== "user" || run.data.commandId !== commandId
    || [start.data, record, checkpoint, end].some(data => data?.sourceCommandId !== commandId)
    || done?.type !== "command/done" || done.seq !== endSeq + 1 || done.data?.commandId !== commandId
    || done.data.kind !== "success" || done.data.sourceEventSeq !== summarySeq) return;
  return { startSeq: start.seq, summarySeq, endSeq, compactionId: record.compactionId,
    shadowedRange: record.shadowedRange, shadowedSeqs: record.shadowedSeqs, summary: record.summary };
}

// 仅供合成回放。观察默认自动处理器不能取得它的返回值。独立调用方必须独占压力入口，
// 不得把 pressure 注册到已有自动处理器的宿主，也不能从下轮请求传入 result 或覆盖计数。
export function createCommitProbe() {
  const running = new WeakMap();
  const observed = new WeakMap();

  async function pressure(engine, agent, signal) {
    const { session } = agent;
    if (running.has(session)) throw new Error("pressure already running");
    const attempt = { signal };
    running.set(session, attempt);
    try {
      const result = await engine.compactIfNeeded(agent, "pressure", signal);
      if (result && !signal.aborted && agent.session === session) attempt.result = structuredClone(result);
      return result;
    } finally {
      running.delete(session);
    }
  }

  function observe(session, request, { registry, source, scope }, onMatch, onReject) {
    const start = session.eventAt(session.seq - 1);
    function refuse(reason) {
      onReject?.(reason);
      return () => reject(reason);
    }
    if (start?.type !== "compaction/start" || !start.data?.compactionId || start.seq !== session.seq - 1
      || request.purpose !== "compaction") return refuse("no_start");
    if (observed.get(session) === start) return refuse("duplicate");
    observed.set(session, start);
    const commandId = start.data.sourceCommandId;
    const run = commandId && session.eventAt(start.seq - 1);
    const attempt = running.get(session);
    const verify = observeSummary(session, request);
    const origin = { ...source };
    const input = structuredClone(request.messages);
    const model = request.model;
    let consumed = false;
    return ({ current, output, next, summary, follow }) => {
      if (consumed) return reject("consumed");
      consumed = true;
      if (current !== session) return reject("scope");
      if (observed.get(session) !== start) return reject("transaction");
      const result = commandId === undefined ? attempt?.result : commandResult(session, start, commandId, run);
      if (commandId !== undefined && (!result || attempt)) return reject("command");
      if (!result || attempt?.signal.aborted) return reject("not_completed");
      if (result.endSeq !== start.seq + 3 || !Number.isSafeInteger(result.endSeq)) return reject("transaction");
      if (attempt) {
        const end = session.eventAt(result.endSeq)?.data;
        if (!Number.isSafeInteger(start.data.turn) || end?.turn !== start.data.turn
          || [result, session.eventAt(start.seq + 1)?.data, session.eventAt(start.seq + 2)?.data?.source, end]
            .some(data => data?.sourceCommandId !== undefined)) return reject("transaction");
      }
      for (let seq = result.endSeq + 1; seq < session.seq; seq++) {
        const event = session.eventAt(seq);
        if (event?.type === "compaction/start") return reject("transaction");
        if (commandId && seq > result.endSeq + 1 && event?.type === "command/done"
          && event.data?.commandId === commandId) return reject("command");
      }
      const evidence = verify({ current, result, output, next });
      if (evidence.reason) return evidence;
      // request 是进程内调用对象。HTTP、头字段和同文重放均不能提供这个引用。
      if (summary?.request !== request || follow?.request !== next || summary.sessionId !== session.id
        || follow.sessionId !== session.id || summary.mainKey !== scope || follow.key !== scope
        || summary.compact !== true || follow.compact !== false
        || summary.model !== model || follow.model !== next.model) return reject("routing");
      if (!sameProjection(input, summary.messages) || !sameProjection(next.messages, follow.messages))
        return reject("wire_projection");
      const checked = compareBranch({ registry, source: origin, scope, summary, follow, next, evidence });
      // 仅父进程保留核对后的事务摘要。通道编号、响应编号和 HTTP 自报字段均不参与。
      if (checked.matched && onMatch) {
        if (typeof result.compactionId !== "string" || !result.compactionId.trim()) return reject("transaction");
        const transaction = hashDigests([JSON.stringify([
          result.compactionId, result.startSeq, result.summarySeq, result.endSeq, result.shadowedSeqs,
          commandId, current.surface.replaceGeneration, current.surface.nodes,
          next.messages.map(m => [m.role, textOfContent(m.content)]),
        ])]);
        onMatch(evidence, transaction);
      }
      return checked;
    };
  }

  return { pressure, observe };
}
