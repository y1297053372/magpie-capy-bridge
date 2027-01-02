import { adsNotLoadedError, CapyError, isAdsNotLoadedMessage } from "../domain/errors.mjs";

// 每次读取只挂一对回调。心跳唤醒等待方，不重复 next，也不在静默的 Promise 上累积回调。
// 广告等待可只给截止时间，跨多次短重试共用同一份心跳时刻。
export async function* waitWithKeepalive(pending, heartbeat, signal, until = Infinity) {
  let result, wake;
  const settle = value => {
    result = value;
    wake?.();
  };
  if (pending !== undefined)
    Promise.resolve(pending).then(value => settle({ value }), error => settle({ error }));
  const stop = () => wake?.();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (result) {
        if ("error" in result) throw result.error;
        return result.value;
      }
      const now = Date.now();
      if (now >= until) return;
      if (now >= heartbeat.next) {
        heartbeat.next = now + heartbeat.interval;
        yield { type: "keepalive" };
        continue;
      }
      const time = Math.min(until, heartbeat.next);
      let timer;
      try {
        await new Promise(resolve => {
          wake = resolve;
          if (Number.isFinite(time)) {
            timer = setTimeout(resolve, time - now);
            timer.unref?.();
          }
        });
      } finally {
        wake = undefined;
        clearTimeout(timer);
      }
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

export class PublicSseNormalizer {
  partial = new Map;
  text = "";
  lastCallId = "";
  sawDone = false;
  sawRunEnd = false;
  droppedAfterDelta = false;
  errored = false;
  finished = false;
  finishEmitted = false;
  push(frame) {
    if (!frame || typeof frame !== "object" || Array.isArray(frame))
      return [];
    if (this.errored || this.finished)
      return [];
    if (frame.type === "keepalive")
      return [frame];
    switch (frame.event) {
      case "assistant":
        return this.droppedAfterDelta ? [] : this.onAssistant(parseJson(frame.data));
      case "transcript":
        return this.droppedAfterDelta ? [] : this.onTranscript(parseJson(frame.data));
      case "error":
        return this.onError(parseJson(frame.data));
      case "turn":
        this.onTurn(parseJson(frame.data));
        return [];
      case "run":
        this.onRun(parseJson(frame.data));
        return [];
      case "done":
        this.sawDone = true;
        this.finished = true;
        return [];
      default:
        return [];
    }
  }
  finish() {
    if (this.errored || this.finishEmitted)
      return [];
    this.finishEmitted = true;
    if (!this.completed) {
      this.finished = true;
      return [{
        type: "error",
        error: new CapyError("upstream_unavailable", "上游流在完成前中断")
      }];
    }
    const events = [];
    if (this.text)
      events.push({ type: "final", text: this.text });
    events.push({ type: "done" });
    this.finished = true;
    return events;
  }
  get completed() {
    return this.sawDone || this.sawRunEnd;
  }
  get hasError() {
    return this.errored;
  }
  onAssistant(payload) {
    if (!payload)
      return [];
    const callId = typeof payload.callId === "string" ? payload.callId : "";
    const piece = typeof payload.text === "string" ? payload.text : "";
    if (!callId || !piece)
      return [];
    const previous = this.callPrefix(callId, piece) ?? "";
    // assistant 既可能是累计帧也可能是增量。迟到的短前缀不能撤回已交付的文字。
    if (previous.startsWith(piece)) return [];
    const delta = piece.startsWith(previous) ? piece.slice(previous.length) : piece;
    return this.append(callId, previous, delta);
  }
  onTranscript(payload) {
    if (!payload || payload.source !== "assistant")
      return [];
    const text = typeof payload.text === "string" ? payload.text : "";
    if (!text)
      return [];
    const callId = typeof payload.callId === "string" ? payload.callId : "";
    if (callId && this.lastCallId && callId !== this.lastCallId)
      return [];
    const id = callId || this.lastCallId;
    const previous = this.callPrefix(id, text) ?? this.text;
    // transcript 只补后缀。最终正文与会话摘要始终取实际交付的增量之和。
    if (!text.startsWith(previous) || text.length === previous.length) return [];
    return this.append(id, previous, text.slice(previous.length));
  }
  callPrefix(callId, text) {
    // 首帧 transcript 可能省略编号。只在前缀吻合时将已发文字归到首个具名调用。
    if (callId && !this.lastCallId && this.text && (text.startsWith(this.text) || this.text.startsWith(text))) {
      this.lastCallId = callId;
      this.partial.set(callId, this.text);
    }
    return this.partial.get(callId);
  }
  append(callId, previous, delta) {
    this.lastCallId = callId;
    if (callId) this.partial.set(callId, previous + delta);
    this.text += delta;
    return [{ type: "delta", text: delta }];
  }
  onTurn(payload) {
    if (payload?.phase !== "end" || payload.outcome !== "dropped")
      return;
    // 已发正文无法撤回，不能把后续改答拼成成功响应。仍接收上游错误与结束帧。
    if (this.text) this.droppedAfterDelta = true;
    this.partial.clear();
    this.text = "";
    this.lastCallId = "";
  }
  onRun(payload) {
    if (payload?.phase === "end")
      this.sawRunEnd = true;
  }
  onError(payload) {
    const code = typeof payload?.code === "string" ? payload.code : "";
    const message = typeof payload?.message === "string" && payload.message ? payload.message : "Capy 原生流返回错误";
    this.errored = true;
    return [{ type: "error", error: mapStreamError(code, message) }];
  }
}
function mapStreamError(code, message) {
  if (code === "ads_not_loaded" || isAdsNotLoadedMessage(message))
    return adsNotLoadedError();
  if (code === "region_unsupported") {
    return new CapyError("region_unsupported", message, { detail: code });
  }
  if (code === "unauthorized") {
    return new CapyError("session_expired", message, { detail: code });
  }
  if (code === "forbidden") {
    return new CapyError("upstream_error", message, { status: 403, detail: code });
  }
  if (code === "rate_limited") {
    return new CapyError("rate_limited", message, { detail: code });
  }
  return new CapyError("upstream_error", message, { detail: code });
}
function parseJson(value) {
  if (!value)
    return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
