import { accountKey } from "../domain/account.mjs";
import { CapyError } from "../domain/errors.mjs";
import { withFreshJwt } from "./session-jwt.mjs";

const TERMINAL = new Set(["idle", "done", "aborted", "cancelled", "canceled", "interrupted", "failed"]);

export function threadStateOf(detail) {
  const states = [detail?.status, detail?.runStatus].map(s => String(s ?? "").toLowerCase()).filter(Boolean);
  if (states.includes("offline")) return "offline";
  if (states.includes("running") || states.includes("working")) return "running";
  if (detail?.ask || states.includes("waiting")) return "waiting";
  if (!states.length || !states.every(s => TERMINAL.has(s))) return "unknown";
  return states.includes("failed") ? "failed" : "idle";
}

export function threadUnavailable(state) {
  const messages = {
    local: ["本地会话已有请求正在处理，请稍后重试", "同一会话的请求需要按顺序处理，等待期间请勿重复提交。"],
    running: ["远端会话仍在运行，请稍后重试", "请等 Capy 的上一轮任务完成，核对结果后再继续。"],
    waiting: ["会话正在等待处理，请检查是否有待确认的操作", "可在 Capy 原会话中查看并处理待确认项。"],
    offline: ["会话设备离线，请等待设备重连", "若一直离线，请检查设备网络和 Magpie 连接。重连后先核对上次工具的执行结果。"],
    unknown: ["无法确认会话状态，请稍后重试", "请在 Capy 查看上一轮进度，避免重复提交。"],
    missing: ["无法找到原会话，请检查会话状态", "请核对当前账号和原会话。若已无法访问，请在新会话中提供完整历史或必要背景。"],
    pending: ["会话有待回填的工具，请先处理工具结果", "请在客户端检查是否有待审批或仍在运行的工具，等待结果返回，不要重复启动。"],
  };
  const [message, hint] = messages[state] ?? ["会话正在处理中，请稍后重试", "请先核对上一轮进度，避免重复提交。"];
  return new CapyError("upstream_unavailable", message, { hint });
}

// 延迟任务只持有线程归属信息。取会话、探测和刷新期间原线程随时可能被再次引用。
export async function cleanupOwnedJam(entry, { sessionFor, conversations, toolBridge, chat, app, signal }) {
  const { jamId, orgId, accountKey: owner } = entry;
  if (!jamId || !orgId || !owner || entry.heldTool || entry.needsProbe)
    return false;
  const session = sessionFor(orgId);
  const eligible = () => !signal.aborted && session?.orgId === orgId && accountKey(session) === owner
    && sessionFor(orgId) === session && !conversations.hasJam(jamId)
    && !toolBridge.hasPending(jamId) && !toolBridge.contextOf(jamId) && !toolBridge.sessionOf(jamId);
  if (!eligible()) return false;
  const detail = await withFreshJwt(chat, session, signal, jwt =>
    eligible() ? app.getJam(jwt, orgId, jamId, signal, session.clientId, { maxRetries: 0 }) : null);
  if (detail?.id !== jamId || detail.ask !== null || !["idle", "failed"].includes(threadStateOf(detail)) || !eligible())
    return false;
  return withFreshJwt(chat, session, signal, async jwt => {
    if (!eligible()) return false;
    await app.deleteJams(jwt, orgId, [jamId], signal, session.clientId);
    return true;
  });
}
