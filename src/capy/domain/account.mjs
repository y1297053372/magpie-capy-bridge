import { fingerprint } from "../../credential.mjs";
import { CapyError } from "./errors.mjs";

function identity(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function accountKey(session) {
  const user = identity(session?.uid) || identity(session?.accountId);
  const org = identity(session?.orgId);
  // 内部 JWT 刷新也可只带组织与 Clerk 会话。独立命名且不暴露原始会话 ID。
  if (!user && org && identity(session?.clerk?.sessionId))
    return "session:" + fingerprint(JSON.stringify([org, session.clerk.sessionId]));
  if (!user || !org)
    throw new CapyError("sign_in_required", "Capy 登录态不完整，请重新登录");
  // 最后一个 @ 是唯一边界。保留含 @ 的用户标识及普通组织的既有持久化键。
  return `${user}@${org.replaceAll("%", "%25").replaceAll("@", "%40")}`;
}
