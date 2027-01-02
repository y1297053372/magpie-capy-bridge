import { digest } from "../../application/history-digest.mjs";
import { textOfContent } from "../../domain/chat.mjs";

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function requestHeaderOf(input, init, name) {
  const wanted = name.toLowerCase();
  const fromInit = init?.headers;
  if (fromInit instanceof Headers) {
    const value = fromInit.get(name);
    if (value) return value;
  }
  if (Array.isArray(fromInit)) {
    for (const pair of fromInit) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === wanted && pair[1] !== undefined && pair[1] !== null)
        return String(pair[1]);
    }
  } else if (fromInit && typeof fromInit === "object") {
    for (const [key, value] of Object.entries(fromInit)) {
      if (key.toLowerCase() === wanted && value !== undefined && value !== null) return String(value);
    }
  }
  if (input instanceof Request) return input.headers.get(name) ?? "";
  return "";
}

export function parseRequestSessionIdentity(body) {
  const value = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const metadata = value.metadata && typeof value.metadata === "object" && !Array.isArray(value.metadata)
    ? value.metadata : {};
  const conversation = typeof value.conversation === "string"
    ? clean(value.conversation)
    : value.conversation && typeof value.conversation.id === "string"
      ? clean(value.conversation.id) : "";
  const first = (source, names) => names.map(name => clean(source[name])).find(Boolean) ?? "";
  const topSessionId = first(value, ["conversation_id", "conversationId", "session_id", "sessionId"]);
  const metadataSessionId = first(metadata, ["conversation_id", "conversationId", "session_id", "sessionId"]);
  const sessionId = topSessionId || metadataSessionId;
  const cacheHint = clean(value.prompt_cache_key);
  const conversationId = conversation || sessionId || cacheHint;
  return {
    conversation,
    sessionId,
    cacheHint,
    conversationId,
    explicit: Boolean(conversation || sessionId),
  };
}

function capabilityRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function parseCapabilityHeader(value) {
  const text = clean(value);
  if (!text || text.length > 32_768) return undefined;
  if (text.startsWith("{")) {
    try {
      return capabilityRecord(JSON.parse(text));
    } catch { return undefined; }
  }
  const normalized = text.toLowerCase().replaceAll("-", "_");
  const match = /^(?:co_author_guard|coauthor_guard)\s*=\s*([a-z_]+)$/u.exec(normalized);
  if (match) return { coAuthorGuard: match[1] };
}

// 只提取请求明确提供的能力容器。metadata 和消息正文不参与能力授权，避免普通业务
// 字段或提示词内容改变工具执行语义。返回值由映射层继续按已知能力键解释。
export function extractClientCapabilities(body, input, init) {
  const value = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const records = [value.clientCapabilities, value.client_capabilities, value.toolCapabilities,
    value.tool_capabilities, value.capabilities].map(capabilityRecord).filter(Boolean);
  const header = parseCapabilityHeader(requestHeaderOf(input, init, "x-magpie-client-capabilities"))
    ?? parseCapabilityHeader(requestHeaderOf(input, init, "x-capy-client-capabilities"))
    ?? parseCapabilityHeader(requestHeaderOf(input, init, "x-client-capabilities"));
  if (header) records.push(header);
  if (!records.length) return undefined;
  return Object.fromEntries(records.flatMap(record => Object.entries(record)));
}

export function resolveConversationIdentity(input, init, route = "") {
  const header = name => requestHeaderOf(input, init, name).trim();
  const clientFingerprint = `${route}|${header("originator")}|${header("user-agent")}`;
  const sources = [];
  function collect(trust, role, ...names) {
    let first = "";
    for (const source of names) {
      const value = header(source);
      if (!value) continue;
      sources.push({ trust, role, source, value });
      first ||= value;
    }
    return first;
  }
  const session = collect("host", "session", "x-magpie-session", "x-magpie-session-id");
  const worker = collect("host", "agent", "x-magpie-subagent", "x-magpie-subagent-id");
  const parent = collect("host", "parent", "x-magpie-parent-subagent", "x-magpie-parent-subagent-id");
  const ocParent = collect("native", "session", "x-opencode-parent-session-id");
  const oc = collect("native", ocParent ? "agent" : "session", "x-opencode-session-id", "x-opencode-session");
  const claude = collect("native", "session", "x-claude-code-session-id");
  const agent = collect("native", "agent", "x-claude-code-agent-id");
  const lead = collect("native", "parent", "x-claude-code-parent-agent-id");
  const generic = collect("fallback", "session", "x-magpie-conversation", "x-capy-session", "x-session-id",
    "x-session-affinity", "session-id", "session_id", "x-conversation-id", "conversation-id",
    "x-multi-turn-session-id", "x-litellm-session-id", "x-tfy-conversation-id");
  const [sessionId, subagentId, parentSubagentId] = session || worker ? [session, worker, parent]
    : ocParent || oc ? [ocParent || oc, ocParent ? oc : "", ""]
      : [claude || generic, agent, lead || parent];
  const selected = { session: sessionId, agent: subagentId, parent: parentSubagentId };
  const composite = (ocParent && !oc) || sources.some(({ role, value }) => selected[role] !== value);
  return {
    conversation: { clientFingerprint, sessionId, subagentId, parentSubagentId, declared: Boolean(sources.length) },
    sources, identityHash: composite ? digest(JSON.stringify(sources)) : "",
  };
}

export function extractClientWorkDirFromMessages(messages) {
  let found = "";
  const dshRe = /(?:^|\n)\s*Current working directory:\s*("(?:[^"\\]|\\.)*")/gu;
  const codexEnvRe = /<environment_context>([\s\S]{0,4096}?)<\/environment_context>/gu;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role === "assistant" || message.role === "tool") continue;
    const text = textOfContent(message.content);
    const hasDsh = text.includes("Current working directory:");
    const hasCodex = text.includes("<environment_context>") && text.includes("<cwd>");
    if (!hasDsh && !hasCodex) continue;
    let lastIndex = -1;
    if (hasDsh) {
      dshRe.lastIndex = 0;
      let match;
      while ((match = dshRe.exec(text)) !== null) {
        try {
          const value = JSON.parse(match[1]);
          if (typeof value === "string" && value.trim() && match.index >= lastIndex) {
            found = value;
            lastIndex = match.index;
          }
        } catch {}
      }
    }
    if (hasCodex) {
      codexEnvRe.lastIndex = 0;
      let match;
      while ((match = codexEnvRe.exec(text)) !== null) {
        if (match[1].includes("<environment_context>")) continue;
        const cwdMatch = /<cwd>([^\r\n<>]+)<\/cwd>/u.exec(match[1]);
        const value = cwdMatch?.[1]?.trim() ?? "";
        if (value && match.index >= lastIndex) {
          found = value;
          lastIndex = match.index;
        }
      }
    }
  }
  return found;
}

export const extractDshWorkDir = extractClientWorkDirFromMessages;
