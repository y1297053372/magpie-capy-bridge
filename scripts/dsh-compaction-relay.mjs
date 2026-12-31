import { fork } from "node:child_process";
import { isDeepStrictEqual as same } from "node:util";
import { textOfContent } from "../src/capy/domain/chat.mjs";
import { createCommitProbe, sameProjection } from "./dsh-compaction-evidence.mjs";
import { captureSurface } from "./dsh-compaction-history.mjs";
import { readPacket } from "./dsh-compaction-inbox.mjs";
import { runShortCandidate, waitForModel } from "./dsh-compaction-trial.mjs";
import { prepareResumption } from "./dsh-compaction-resume.mjs";

// 合成适配器独占子进程和 IPC，编号只用于本通道内的应答配对。失联后不重连或重放。
function channel(timeoutMs) {
  const child = fork(new URL("./dsh-compaction-inbox.mjs", import.meta.url), [], {
    execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { MAGPIE_CAPY_STATE_DIR: process.env.MAGPIE_CAPY_STATE_DIR ?? "" },
  });
  const closed = new Promise(resolve => child.once("close", resolve));
  const lifetime = new AbortController();
  const waiting = new Map();
  let seq = 0, stopped = false;
  function stop(reason = "disconnected") {
    if (stopped) return;
    stopped = true;
    lifetime.abort();
    for (const resolve of waiting.values()) resolve({ reason });
    waiting.clear();
    if (child.exitCode === null) child.kill();
  }
  for (const event of ["error", "disconnect", "exit"]) child.once(event, () => stop());
  child.on("message", ({ seq, result }) => {
    waiting.get(seq)?.(result);
    waiting.delete(seq);
  });
  function send(frame) {
    if (stopped || !child.connected) return Promise.resolve({ reason: "disconnected" });
    const id = ++seq;
    return new Promise(resolve => {
      const timer = setTimeout(() => stop("timeout"), timeoutMs);
      waiting.set(id, value => { clearTimeout(timer); resolve(value); });
      try {
        child.send({ seq: id, frame }, error => { if (error) stop(); });
      } catch { stop(); }
    });
  }
  return { send, signal: lifetime.signal, close() { stop(); return closed; } };
}

export function createCompactionRelay({ timeoutMs = 5000 } = {}) {
  const { send, close, signal } = channel(timeoutMs);
  const probe = createCommitProbe();
  const originOf = source => ({ key: source?.key, generation: source?.generation });
  const seed = (packet, reply, source) => send({ action: "seed", packet, reply, origin: originOf(source) });
  function observe(session, request, branch, trial) {
    const { scope, registry } = branch;
    const source = { ...branch.source };
    const origin = originOf(branch.source);
    const mainModel = session.requestHeader()?.config?.model;
    const { model, sessionId } = request;
    const input = structuredClone(request.messages);
    const prior = trial && captureSurface(session);
    let evidence, transaction, summary, opening, generated, refused, resumeFailed, consumed = false;
    const check = probe.observe(session, request, branch, (verified, digest) => {
      evidence = verified;
      transaction = digest;
    }, reason => { refused = reason; });
    function capture(wire) {
      return { ...readPacket(wire.packet, mainModel), request: wire.request };
    }
    function refuse(reason) {
      consumed = true;
      return { reason };
    }
    async function open(wire) {
      if (opening || consumed) return { reason: "consumed" };
      if (refused) return refuse(refused);
      if (wire?.request !== request || request.signal?.aborted || request.purpose !== "compaction"
        || !sessionId || session.id !== sessionId || request.sessionId !== sessionId) return refuse("routing");
      try { summary = capture(wire); } catch { return refuse("malformed"); }
      if (summary.sessionId !== sessionId || !summary.compact || summary.mainKey !== scope
        || summary.model !== model) return refuse("routing");
      if (!sameProjection(input, summary.messages)) return refuse("wire_projection");
      opening = send({ action: "open", scope, origin, packet: wire.packet });
      const result = await opening;
      if (!result.ticket || !trial) return result.ticket ? { opened: true } : result;
      // 只给合成摘要模型一份独立输入，无主线程编号、工具和响应引用。
      try {
        if (!consumed && !signal.aborted && !request.signal?.aborted) {
          const reply = await waitForModel(() => trial.summarize({ model, messages: structuredClone(summary.messages) }),
            [signal, request.signal], trial.timeoutMs);
          if (!consumed && !signal.aborted && !request.signal?.aborted && typeof reply?.text === "string") {
            generated = { text: reply.text, finishReason: reply.finishReason };
            return { opened: true, generated: { ...generated } };
          }
        }
      } catch {
        // 模型失败后只撤销本次登记。不能重试或改走原线程。
      }
      await send({ action: "cancel", ticket: result.ticket });
      return refuse("generation");
    }
    async function finish({ current, next, output, follow }) {
      if (consumed) return { reason: "consumed" };
      consumed = true;
      if (!opening) return { reason: "not_opened" };
      const { ticket, reason } = await opening;
      if (!ticket) return { reason };
      let checked, parsed;
      try {
        parsed = follow && capture(follow);
        checked = check({ current, next, output, summary, follow: parsed });
        if (trial && checked.matched && (generated?.finishReason !== "stop" || !generated.text.trim()
          || generated.text !== textOfContent(output))) checked = { reason: "generation" };
      } catch { checked = { reason: "malformed" }; }
      if (!checked.matched || !evidence) {
        await send({ action: "cancel", ticket });
        return checked.reason ? checked : { reason: "no_commit" };
      }
      const snapshot = structuredClone(next.messages);
      const expected = snapshot.map(({ role, content }) => ({ role, content }));
      const { seq } = session;
      const { replaceGeneration, nodes } = session.surface;
      const positions = [...nodes];
      const replacement = trial && captureSurface(session);
      const result = await send({ action: "finish", ticket, packet: follow.packet, expected, evidence });
      if (!trial || !result.matched) return result;
      // 等待期间旧节点也可能被改写。每次转换只接受本次直接替换和未改变的原始证据。
      const signals = [signal, request.signal, next.signal];
      const changed = () => signals.some(s => s?.aborted) || request.signal?.aborted || next.signal?.aborted
        || session.id !== sessionId || session.seq !== seq || session.surface.replaceGeneration !== replaceGeneration
        || !same(session.surface.nodes, positions) || !same(next.messages, snapshot)
        || !prior.unchanged() || !replacement.unchanged()
        || next.model !== mainModel || next.sessionId !== sessionId || next.purpose !== undefined;
      return runShortCandidate({
        registry, source, scope, summary, follow: parsed, next: { messages: expected }, evidence, transaction, prior, replacement,
      }, trial, changed, signals, retired => {
        const resume = prepareResumption({ session, registry, source, scope, transaction, retired,
          hub: trial.hub, responseId: trial.responseId, failedRequest: next, signal });
        return dispatched => {
          if (resume && !changed() && !trial.tools?.length) resumeFailed = input => resume(input, dispatched);
        };
      });
    }
    // 只在原观察者上接受后续合成调用，不能从 HTTP、磁盘占位或新的 IPC 通道恢复。
    const resume = input => resumeFailed ? resumeFailed(input) : { reason: "no_origin" };
    return { open, finish, resume };
  }
  return { seed, observe, pressure: probe.pressure, close };
}
