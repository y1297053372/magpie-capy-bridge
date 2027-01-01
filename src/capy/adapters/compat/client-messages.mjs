import { textOfContent } from "../../domain/chat.mjs";

const STARTED = "The history inherited by this branch records this tool call starting but does not include its result";
const NOT_STARTED = "The history inherited by this branch has no record of this tool call starting";
const ERROR_LABEL = /^\[?(TOOL_OUTCOME_UNKNOWN|ToolOutcomeUnknownError|TOOL_NOT_STARTED|ToolNotStartedError)\b\]?:?\s*/u;
const INTERRUPTED = /^The tool call was interrupted (?:after it was recorded, but no result was durably recorded|before the Harness recorded it as started)/u;
const SERIALIZED = /"(?:code|name|message|error)"\s*:\s*"(?:TOOL_OUTCOME_UNKNOWN|ToolOutcomeUnknownError|TOOL_NOT_STARTED|ToolNotStartedError|The history inherited by this branch)\b/u;

const SESSION_INTRO = "The following information describes your current session:";
const SESSION_REPLACEMENT = "The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.";
const SESSION_CLEARED = "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";
const INSTRUCTIONS_INTRO = "The following instructions are ACTIVE and MANDATORY for this session.";
const SKILLS_INITIAL = "A skill is a reusable set of task-specific instructions. The following skills are available in this session:";
const SKILLS_INTRO = "The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:";
const SKILLS_PARTIAL = "Skill discovery is incomplete. This catalog of currently available skills replaces every earlier available-skills list in this session:";
const SKILLS_FOOTER = /(?:^|\n)A user may (?:also )?invoke a skill directly; its <skill_content> block then appears in this conversation\. Follow it, and do not call the `skill` tool (?:again for that skill|for it)\.$/u;

function plainUserTextMessage(message) {
  return message?.role === "user" && !message.toolCallId && !message.name
    && (message.toolCalls == null || (Array.isArray(message.toolCalls) && !message.toolCalls.length))
    && (typeof message.content === "string" || (Array.isArray(message.content) && message.content.length === 1
      && ["text", "input_text"].includes(message.content[0]?.type)));
}

const MAGPIE_TOOL_IMAGE_ECHO = /^\[From the result of [^\r\n()]{1,256} \(tool call ([^\s\r\n()]{1,256})\):\]$/u;

export function toolImageEchoCallId(text) {
  if (typeof text !== "string") return "";
  const match = MAGPIE_TOOL_IMAGE_ECHO.exec(text.trim());
  return match ? match[1] : "";
}

export function isImagePlaceholderText(text) {
  const value = typeof text === "string" ? text : "";
  return isToolImageEchoText(value)
    || /^\[image omitted to fit request image limits;/u.test(value)
    || /^Image .*; request preview \d+x\d+px\./u.test(value);
}

export function isToolImageEchoText(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  return trimmed === "Attached image(s) from tool result:" || MAGPIE_TOOL_IMAGE_ECHO.test(trimmed);
}

export function isRuntimeMemoryMessage(message) {
  if (message?.role !== "user" || message.name || message.toolCallId || message.toolCalls?.length) return false;
  const content = message.content;
  if (typeof content !== "string" && !(Array.isArray(content) && content.length === 1
      && ["text", "input_text"].includes(content[0]?.type))) return false;
  return /^MNEMON RUNTIME MEMORY SNAPSHOT\r?\nEntry annotations default to importance=[^\r\n]{1,256}Current instructions win\. For old_text\/oldText, use entry content only\.\r?\n\r?\nUSER\.md \(user profile\)\r?\n/u.test(textOfContent(content));
}

export function classifyReminder(raw) {
  if (typeof raw !== "string" || !raw.startsWith("<system-reminder>") || !raw.endsWith("</system-reminder>")) return;
  const frame = raw.replaceAll("\r\n", "\n");
  if (!frame.startsWith("<system-reminder>\n") || !frame.endsWith("\n</system-reminder>")) return;
  const body = frame.slice("<system-reminder>\n".length, -"\n</system-reminder>".length);
  if (/<\/?system-reminder\s*>/iu.test(body)) return;
  if (body === SESSION_CLEARED) return "runtime";
  if (/^This session has a fresh persistent PTC environment for `[^`\n]{1,256}`\. Recreate variables and object handles before using them\. Check files and completed external actions before repeating work\.(?: The parent session has its own environment\.)?$/u.test(body))
    return "ptc-mode";
  if (/^The earlier instructions supplied by MCP server "(?:[^"\\\r\n]|\\["\\/bfnrt]|\\u[\da-fA-F]{4}){1,256}" no longer apply\.$/u.test(body))
    return "mcp";
  const split = body.indexOf("\n\n");
  if (split > 0) {
    const intro = body.slice(0, split);
    const rest = body.slice(split + 2);
    if ((intro === SESSION_INTRO || intro === SESSION_REPLACEMENT) && rest.trim()) return "runtime";
    if (intro.startsWith(INSTRUCTIONS_INTRO) && rest.startsWith("Instructions from: ")) return "instructions";
    if ((intro === SKILLS_INITIAL || intro === SKILLS_INTRO || intro === SKILLS_PARTIAL)
        && rest.startsWith("<available_skills>\n") && rest.includes("\n</available_skills>\n\n")
        && SKILLS_FOOTER.test(rest))
      return intro === SKILLS_INITIAL ? "skills-initial" : "skills";
  }
  if (body.length <= 2048 && body.startsWith("Time sampled while preparing turn ")) {
    const lines = body.split("\n");
    if (!/^Time sampled while preparing turn \d+, step \d+(?:: \d[\dT:+.Z /-]*(?:\[[\w+./-]+\])?)?$/u.test(lines[0])) return;
    if (lines.length === 1 || (lines.length === 3 && lines[1].startsWith("Browser time zone for this request: ")
      && /^Elapsed since the preceding (?:model-visible message|step context): (?:unavailable|(?:\d+d )?(?:\d+h )?(?:\d+m )?\d+s)\.$/u.test(lines[2])))
      return "time";
  }
}

export function isStandaloneClockText(text) {
  const value = typeof text === "string" ? text : "";
  return value.length <= 512
    && /^<system-reminder>\s*Time sampled while preparing turn \d+, step \d+(?:[.,:] ?[0-9][0-9T:+.Z /-]*)?\s*<\/system-reminder>$/u.test(value.trim());
}

export function isClientSnapshotText(raw) {
  const value = typeof raw === "string" ? raw : "";
  if (value.length > 4096) return false;
  if (value.startsWith("<environment_context>"))
    return /^<environment_context>\s*<cwd>[^\r\n<>]+<\/cwd>(?:\s*<(shell|current_date|timezone)>[^\r\n<>]+<\/\1>)*\s*<\/environment_context>$/u.test(value);
  return /^<system-reminder>\r?\n# currentDate\r?\nToday's date is \d{4}-\d{2}-\d{2}\.\r?\n<\/system-reminder>$/u.test(value);
}

export function isBackgroundNoticeMessage(message) {
  if (message?.role !== "user" || message.toolCalls?.length || message.toolCallId) return false;
  if (message.source?.kind === "tool-jobs") return true;
  return plainUserTextMessage(message)
    && /^(?:<system-reminder>\s*)?(?:<task[-_]notification\b|<background[-_]task\b|background (?:job|task)\b[^\r\n]{0,1024}\b(?:finished|completed|failed|cancelled|canceled)\b|job_list$)/iu
      .test(textOfContent(message.content).trim());
}

export function isCompactionSummaryHead(head) {
  const value = typeof head === "string" ? head : "";
  return [
    "Another language model started to solve this problem and produced a summary",
    "The conversation so far was compacted",
    "<compaction_summary>", "<compaction-summary>", "<compacted-summary>",
    "<summary>", "<compaction>", "<conversation_summary>",
    "[Compaction Summary]", "[Conversation Summary]",
    "Conversation summary:", "Summary of earlier conversation:",
    "Summary of previous conversation:", "Earlier conversation summary:",
    "前情摘要：", "前情摘要:", "以下是前情摘要",
  ].some(prefix => value.startsWith(prefix))
    || value.includes("This session is being continued from a previous conversation that ran out of context")
    || value.includes("The conversation is summarized below");
}

function resultKind(message) {
  if (message?.role !== "tool") return "none";
  const { id, error, toolCallId } = message;
  const raw = textOfContent(message.content).trim().replace(/^(?:Error:|\[Error\])\s*/iu, "");
  const label = ERROR_LABEL.exec(raw);
  const text = label ? raw.slice(label[0].length) : raw;
  if ((typeof id === "string" && id.startsWith("interrupted-tool-result-")) || INTERRUPTED.test(text))
    return "suspect";
  const template = [STARTED, NOT_STARTED].find(s => text === s || text.startsWith(s + "."));
  const forkId = typeof id === "string" && id.startsWith("forked-tool-result-");
  const fields = [error?.code, error?.name, message.code, message.name, label?.[1]];
  const unknown = fields.includes("TOOL_OUTCOME_UNKNOWN") || fields.includes("ToolOutcomeUnknownError");
  const unstarted = fields.includes("TOOL_NOT_STARTED") || fields.includes("ToolNotStartedError");
  if (!template && !forkId) {
    if (unknown || unstarted || text.startsWith("The history inherited by this branch")
      || (raw.startsWith("{") && SERIALIZED.test(raw))) return "suspect";
    return "none";
  }
  if (message.isError === false || (unknown && unstarted) || (template === STARTED && unstarted)
    || (template === NOT_STARTED && unknown)) return "suspect";
  const paired = forkId && id.startsWith("forked-tool-result-" + toolCallId + "-");
  if (forkId && !paired && /^forked-tool-result-.+-\d+$/u.test(id)) return "suspect";
  return template || (paired && (unknown || unstarted || message.isError === true)) ? "fork" : "suspect";
}

export function classifySyntheticToolResult(message) {
  return resultKind(message);
}

export function isSnapshotText(text) {
  const value = typeof text === "string" ? text : "";
  return !value || /^<system-reminder>\s*Time sampled while preparing turn \d+, step \d+\b/u.test(value)
    || /^MNEMON RUNTIME MEMORY SNAPSHOT\r?\nUSER\.md \(user profile\)/u.test(value);
}

export function extractCompatMessageEvidence(role, value) {
  const source = value?.source;
  if (role === "user" && ["ptc-mode", "tool-jobs", "memory-snapshot-retired"].includes(source?.kind))
    return { source: { kind: source.kind } };
  if (role !== "tool" || !value || typeof value !== "object") return {};
  const { id, error } = value;
  const code = error?.code ?? value.errorCode ?? value.error_code ?? value.code;
  const name = error?.name ?? value.errorName ?? value.error_name;
  const evidence = {
    ...["TOOL_OUTCOME_UNKNOWN", "TOOL_NOT_STARTED"].includes(code) ? { code } : {},
    ...["ToolOutcomeUnknownError", "ToolNotStartedError"].includes(name) ? { name } : {},
  };
  return {
    ...value.isError === true || value.is_error === true ? { isError: true }
      : value.isError === false || value.is_error === false ? { isError: false } : {},
    ...typeof id === "string" && /^(forked|interrupted)-tool-result-/u.test(id) ? { id } : {},
    ...evidence.code || evidence.name ? { error: evidence } : {},
  };
}
