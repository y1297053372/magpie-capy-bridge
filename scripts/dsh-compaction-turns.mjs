import { isDeepStrictEqual as same } from "node:util";

// 只记录本进程中 AgentLoop 交给模型的调用。事件序号和请求对象都不从 HTTP 取得。
// 同一轮内的重试共用取消信号。仅核对一次普通失败或一次有完整记录的重试。
const calls = new WeakMap();
const turns = new WeakMap();

export async function* observeTurn(session, request, chunks) {
  const { signal } = request;
  if (calls.has(request)) throw new Error("repeated loop request");
  const attempts = turns.get(signal) ?? [];
  turns.set(signal, attempts);
  const call = { session, request, seq: session.seq, attempts, active: true, frames: [] };
  attempts.push(call);
  calls.set(request, call);
  try {
    for await (const chunk of chunks) {
      // 有任何正文、工具、推理或未知片段即停止收集，无需保留内容。
      if (call.frames && call.frames.length < 2 && ["usage", "finish"].includes(chunk.type))
        call.frames.push(structuredClone(chunk));
      else call.frames = null;
      yield chunk;
    }
  } finally {
    call.active = false;
  }
}

function at(session, seq, type) {
  const e = session.eventAt(seq);
  if (e?.seq === seq && e.type === type && e.sourceEventSeqs === undefined && e.surfaceOp === undefined)
    return e.data;
}

// 验证一条从 next-turn 入队、取出到写入短视图的用户消息。只覆盖第一步，无插队或取消。
function admission(session, request, seq, initial) {
  const header = at(session, seq - 1, "request/header");
  if (header) {
    if (!initial || header.reason !== "resume" || !same(header.header, session.requestHeader())) return;
    seq--;
  }
  const event = session.eventAt(--seq);
  const message = event?.data;
  if (event?.seq !== seq || session.surface.nodes.at(-1) !== seq || event.type !== "user/message"
    || event.surfaceOp !== "append" || event.sourceEventSeqs !== undefined || message?.role !== "user"
    || !same(message.source, { kind: "user" }) || typeof message.id !== "string" || !message.id
    || !same(message, request.messages.at(-1))) return;
  const step = at(session, --seq, "step/start");
  if (step?.step !== 1 || !Number.isSafeInteger(step.turn) || step.turn < 1) return;
  const { turn } = step;
  // 独立压力入口在取出用户消息之后、写入 step/start 之前替换。替换本身仍由提交观察者核对。
  if (initial && at(session, seq - 1, "compaction/end")) {
    const start = at(session, seq - 4, "compaction/start");
    const checkpoint = session.eventAt(seq - 2);
    if (start?.turn !== turn || !start.compactionId || checkpoint?.data?.source?.compactionId !== start.compactionId
      || !session.surface.nodes.includes(checkpoint.seq) || at(session, seq - 1, "compaction/end").turn !== turn) return;
    seq -= 4;
  }
  if (!same(at(session, --seq, "agent/inbox/spliced"), { target: "next-turn", start: 0, removedCount: 1, inserted: [] })
    || !same(at(session, --seq, "turn/start"), { turn })
    || !same(at(session, --seq, "agent/inbox/spliced"), { target: "next-turn", start: 0, inserted: [message] })) return;
  return { seq, turn, id: message.id };
}

function failureOf(call, event, position) {
  const frames = call.frames;
  if (call.active || !frames || !same(event, { ...position, stream: event?.stream })
    || !Array.isArray(event.stream) || event.stream.length !== frames.length
    || !event.stream.every((s, i) => Number.isFinite(s.time) && same(s.chunk, frames[i]))) return;
  const [usage, finish] = frames;
  if (usage?.type !== "usage") return;
  if (!finish) return { cancelled: true };
  const reason = finish.reason;
  if (finish.type === "finish" && reason?.kind === "error" && reason.failure?.code) return { error: reason.failure };
}

// 进入创建前固定原轮。后续每次复核都要求新请求正在同一观察者的模型出口，原轮已经关闭。
export function captureTurn(session, request) {
  const origin = calls.get(request);
  if (!origin || origin.session !== session || !origin.active || origin.seq !== session.seq
    || origin.attempts.length !== 1 || origin.frames?.length !== 0 || request.tools !== undefined
    || request.toolHistory?.length || request.signal.aborted) return;
  const first = admission(session, request, origin.seq, true);
  if (!first) return;
  const range = (start, end) => Array.from({ length: end - start }, (_, i) => session.eventAt(start + i));
  const prefix = structuredClone(range(first.seq, origin.seq));
  const position = { turn: first.turn, step: 1 };
  let verified;
  return next => {
    const incoming = calls.get(next);
    if (incoming?.session !== session || !incoming.active || incoming.frames?.length !== 0
      || incoming.seq !== session.seq || incoming.attempts.length !== 1 || next.signal === request.signal
      || next.signal.aborted || !same(prefix, range(first.seq, origin.seq))) return false;
    const current = admission(session, next, session.seq, false);
    if (!current || current.turn !== first.turn + 1 || current.id === first.id) return false;
    let seq = origin.seq;
    const read = type => at(session, seq++, type);
    let failed = failureOf(origin, read("assistant/attempt"), position);
    if (!failed) return false;
    let attempts = 1;
    if (at(session, seq, "llm/retry")) {
      const retry = read("llm/retry");
      if (!failed.error || !same(retry.failure, failed.error) || retry.turn !== first.turn || retry.step !== 1
        || retry.provider !== request.provider || retry.mode !== "normal" || typeof retry.retryId !== "string"
        || !retry.retryId.trim() || retry.retry !== 1) return false;
      if (at(session, seq, "llm/retry-started")) {
        if (!same(read("llm/retry-started"), { ...position, retryId: retry.retryId, retry: 1 })) return false;
        const again = origin.attempts[attempts++];
        if (again?.session !== session || again.seq !== seq || again.request === request
          || !same(again.request, request)) return false;
        failed = failureOf(again, read("assistant/attempt"), position);
        if (!failed) return false;
      } else failed = { cancelled: true };
    }
    if (origin.attempts.length !== attempts || !same(read("step/end"), position)) return false;
    const reason = failed.cancelled ? { kind: "aborted", reason: { kind: "user" } } : { kind: "error", error: failed.error };
    if (!same(read("turn/end"), { turn: first.turn, reason }) || seq !== current.seq
      || (failed.cancelled ? !request.signal.aborted || request.signal.reason?.kind !== "user" : request.signal.aborted)) return false;
    // 成对改写重试编号仍能通过结构核对。首次核对后把整个间隔固定到本次观察者。
    const interval = range(origin.seq, session.seq);
    verified ??= structuredClone(interval);
    return same(verified, interval);
  };
}
