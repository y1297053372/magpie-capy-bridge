import { CapyError } from "../domain/errors.mjs";

// exp 只缩短本地复用时间，鉴权仍由上游完成。非 JWT 占位值沿用调用方 TTL。
export function jwtExpiresAt(jwt, now, ttlMs) {
  const deadline = now + ttlMs;
  if (typeof jwt !== "string") return deadline;
  const parts = jwt.split(".");
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      if (Number.isFinite(payload?.exp))
        return Math.min(deadline, payload.exp * 1000 - 20_000);
    } catch {}
  }
  return deadline;
}

export function isSessionExpired(error) {
  return error instanceof CapyError && error.kind === "session_expired";
}

// 只捕获第一次业务请求的鉴权拒绝。Clerk 换票和第二次业务请求的错误直接交给调用方。
export async function withFreshJwt(auth, session, signal, fn) {
  const jwt = await auth.sessionJwt(session, signal);
  try {
    return await fn(jwt);
  } catch (error) {
    if (!isSessionExpired(error) || signal?.aborted) throw error;
    auth.invalidate(session, jwt);
    const fresh = await auth.sessionJwt(session, signal, { forceRefresh: true });
    signal?.throwIfAborted();
    return fn(fresh);
  }
}
