import { CapyError } from "../domain/errors.mjs";
import { newClientId, normalizeClientId } from "../adapters/capy/endpoints.mjs";

const recentLoginJwt = new WeakMap();

export function loginJwtOf(session) {
  return session && typeof session === "object" ? recentLoginJwt.get(session) ?? "" : "";
}

export class LoginUseCase {
  options;
  constructor(options) {
    this.options = options;
  }

  async login(method, signal) {
    const credential = method === "local" ? await this.options.sources.local(signal) : await this.options.sources.browser(signal);
    return this.complete(credential, signal);
  }

  async complete(credential, signal) {
    if (!credential || typeof credential !== "object" || typeof credential.clientJwt !== "string" || !credential.clientJwt.trim()) {
      throw new CapyError("sign_in_required", "Capy 登录凭据不完整，请重新登录");
    }
    const sessionId = String(credential.sessionId ?? "").trim()
      || await this.options.app.discoverSessionId(credential.clientJwt, signal);
    const clerk = { clientJwt: credential.clientJwt, sessionId };
    const clientId = normalizeClientId(credential.clientId) || newClientId();
    const jwt = await this.options.app.sessionJwt(clerk, signal);
    const [meRaw, orgResponse] = await Promise.all([
      this.options.app.me(jwt, signal, clientId),
      this.options.app.organizations(jwt, signal, clientId),
    ]);
    const me = objectOf(meRaw, "账号");
    const orgs = Array.isArray(orgResponse)
      ? orgResponse
      : Array.isArray(orgResponse?.organizations) ? orgResponse.organizations : null;
    if (!orgs)
      throw new CapyError("upstream_error", "Capy 组织列表响应格式无效");
    const orgId = pickOrg(orgs, credential.orgId, me.preferredOrgId);
    if (!orgId) {
      throw new CapyError("invalid_request", orgs.length > 1 ? "这个 Capy 账号有多个组织，请先选一个组织再登录（暂不支持在登录时选择组织）" : "这个 Capy 账号没有组织（org），请先在 Capy 里完成初始化");
    }
    const key = await this.options.app.mintApiKey(jwt, orgId, this.options.apiKeyName ?? "CapyBridge", signal, clientId);
    if (!key || typeof key !== "object" || typeof key.plaintext !== "string" || !key.plaintext) {
      throw new CapyError("upstream_error", "Capy API key 响应格式无效");
    }
    const uid = String(me.id || credential.userId).trim();
    const accountId = accountNameOf(me) || credential.accountId || uid;
    const session = {
      accountId,
      uid,
      orgId,
      clientId,
      accessToken: key.plaintext,
      clerk,
      source: credential.source,
      ...accountId ? { displayName: accountId } : {},
      ...key.keyId ? { apiKeyId: key.keyId } : {}
    };
    recentLoginJwt.set(session, jwt);
    return session;
  }
}

function pickOrg(orgs, fromCredential, preferred) {
  const ids = orgs.map((org) => typeof org?.id === "string" ? org.id.trim() : "").filter(Boolean);
  const wanted = String(fromCredential ?? "").trim();
  if (wanted && ids.includes(wanted))
    return wanted;
  const pref = String(preferred ?? "").trim();
  if (pref && ids.includes(pref))
    return pref;
  if (ids.length === 1)
    return ids[0] ?? "";
  return "";
}

function accountNameOf(me) {
  const email = String(me.email ?? "").trim();
  if (email)
    return email;
  const first = String(me.firstName ?? "").trim();
  const last = String(me.lastName ?? "").trim();
  return `${first}${last ? ` ${last}` : ""}`.trim();
}

function objectOf(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new CapyError("upstream_error", `Capy ${label}响应格式无效`);
  return value;
}
