#!/usr/bin/env node
// node scripts/setup-dsh-compaction-bridge.mjs              安装或更新
// node scripts/setup-dsh-compaction-bridge.mjs --uninstall  卸载
// 仅管理 DSH_HOME（默认 ~/.dsh）中的独立 Cordis 条目和同名助手。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const patchFile = path.join(home, "cordis.patch.yml");
const helperFile = path.join(home, "capybridge-compaction-bridge.cjs");
const MARK_START = "# >>> capybridge-compaction-bridge (managed by scripts/setup-dsh-compaction-bridge.mjs)";
const MARK_END = "# <<< capybridge-compaction-bridge";
const CREATED = "# patch-file: created";
const EXISTING = "# patch-file: existing";
const uninstall = process.argv.includes("--uninstall");

// DSH 将 insert 中的相对模块名锚定到补丁所在目录。保留块外的 BOM、空行和换行风格。
function patchText(previous) {
  const text = previous ?? "";
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/(?<=\n)/u);
  let start = -1, end = -1;
  for (const [i, line] of lines.entries()) {
    const marker = line.trimEnd();
    if (marker === MARK_START) {
      if (start !== -1) throw new Error("duplicate_block");
      start = i;
    } else if (marker === MARK_END) {
      if (start === -1 || end !== -1) throw new Error("unexpected_end");
      end = i;
    }
  }
  if (start !== -1 && end === -1) throw new Error("unclosed_block");
  // 只有显式记录为新建的文件才可删除。无来源标记的旧块按已有文件处理。
  const created = start === -1 ? previous === null : lines[start + 1].trimEnd() === CREATED;
  if (uninstall) {
    if (start === -1) return previous;
    lines.splice(start, end - start + 1);
    const remaining = bom + lines.join("");
    return created && !remaining ? null : remaining;
  }
  const block = [
    MARK_START, created ? CREATED : EXISTING,
    "- insert:",
    "    - id: capybridge-compaction-bridge",
    '      name: "./capybridge-compaction-bridge.cjs"',
    MARK_END, "",
  ].join(eol);
  if (start !== -1) lines.splice(start, end - start + 1, block);
  // 没有末尾换行的文件放在块后，卸载时仍能逐字节还原。
  else if (body && !body.endsWith("\n")) lines.unshift(block);
  else lines.push(block);
  return bom + lines.join("");
}

function install() {
  const previous = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, "utf8") : null;
  const next = patchText(previous);
  if (!uninstall) {
    fs.mkdirSync(home, { recursive: true });
    // 只序列化下面这个自包含函数，不嵌入安装路径、用户配置或进程环境。
    const source = '"use strict";\nmodule.exports = (' + cordisPlugin.toString() + ')(require);\n';
    fs.writeFileSync(helperFile, source, "utf8");
  }
  if (next !== previous) {
    if (next !== null) fs.writeFileSync(patchFile, next, "utf8");
    else fs.rmSync(patchFile, { force: true });
  }
  if (uninstall) fs.rmSync(helperFile, { force: true });
}

try {
  install();
  console.log(uninstall ? "已卸载压缩桥接。重启 DSH 后生效。" : "已安装压缩桥接。重启 DSH 后生效。");
} catch {
  console.error("压缩桥接配置失败，请检查目录权限和补丁标记是否完整。");
  process.exitCode = 1;
}

function cordisPlugin(require) {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createHash, randomUUID } = require("node:crypto");
  const http = require("node:http");

  const digest = value => createHash("sha256").update(value).digest("hex").slice(0, 32);
  const hashDigests = digests => digest(digests.join("\n"));
  const system = role => role === "system" || role === "developer";
  const isText = part => ["text", "input_text", "output_text"].includes(part?.type);
  const isSystemRole = system;
  const ENVELOPE_START = /\{\s*"tool_calls"\s*:/u;

  function objectEnd(text) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
    return -1;
  }

  function tryJson(text) {
    try { return JSON.parse(text); } catch { return undefined; }
  }

  function messageUserText(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const calls = value.tool_calls;
    if (!Array.isArray(calls) || calls.length === 0) return null;
    let text = "";
    for (const call of calls) {
      if (!call || typeof call !== "object" || Array.isArray(call)) return null;
      const name = typeof call.name === "string" ? call.name.trim() : "";
      if (name !== "message_user") return null;
      let args = call.arguments;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { args = null; }
      }
      if (args && typeof args === "object" && !Array.isArray(args)
        && args.state === "final" && typeof args.text === "string" && args.text) text = args.text;
    }
    return text;
  }

  function finalSuffix(emitted, finalText) {
    if (!finalText) return "";
    if (!emitted) return finalText;
    if (finalText.startsWith(emitted)) return finalText.slice(emitted.length);
    return "";
  }

  // 与网关的 sanitizeMessageUserMessages 一样，仅清洗 assistant，保留普通工具和不完整 JSON。
  function stripMessageUserEnvelopes(text) {
    let pending = String(text ?? "");
    let output = "";
    let emittedText = "";
    let messageUserSeen = false;
    let buffering = false;
    for (;;) {
      if (!pending) break;
      if (buffering) {
        const end = objectEnd(pending);
        if (end < 0) {
          output += pending;
          emittedText += pending;
          pending = "";
          break;
        }
        const objectText = pending.slice(0, end);
        pending = pending.slice(end);
        buffering = false;
        const extracted = messageUserText(tryJson(objectText));
        if (extracted !== null) {
          if (!messageUserSeen && extracted) {
            messageUserSeen = true;
            const suffix = finalSuffix(emittedText, extracted);
            if (suffix) {
              output += suffix;
              emittedText += suffix;
            }
          }
        } else {
          output += objectText;
          emittedText += objectText;
        }
        continue;
      }
      const match = ENVELOPE_START.exec(pending);
      if (match) {
        if (match.index > 0) {
          const before = pending.slice(0, match.index);
          output += before;
          emittedText += before;
        }
        pending = pending.slice(match.index);
        buffering = true;
        continue;
      }
      output += pending;
      emittedText += pending;
      pending = "";
    }
    return output;
  }

  // 与网关同步去掉客户端回传的展示前缀，保持摘要和检查点逐字符一致。
  const historyPrefix = "（提示：对话历史较长，已省略较早的部分上下文；如需引用早期细节，请补充说明。）\n\n";
  function stripHistoryNotice(text) {
    if (text.startsWith(historyPrefix)) return text.slice(historyPrefix.length);
    return text === historyPrefix.trimEnd() ? "" : text;
  }

  function visibleContent(message) {
    const content = message.content ?? "";
    if (message.role !== "assistant") return content;
    if (typeof content === "string") return stripMessageUserEnvelopes(stripHistoryNotice(content));
    const parts = content.map((part, index) => isText(part) && typeof part.text === "string"
      ? { ...part, text: stripMessageUserEnvelopes(index === 0 ? stripHistoryNotice(part.text) : part.text) } : part);
    return parts.length > 1 && parts[0]?.text === "" && content[0]?.text && stripHistoryNotice(content[0].text) === ""
      ? parts.slice(1) : parts;
  }

  // 保持 conversation.mjs 的字段顺序、字符串与分段文本之别，以及原始 system 占位。
  function stableHashContent(content, role) {
    if (typeof content === "string")
      return content;
    if (!Array.isArray(content))
      return "";
    const parts = [];
    for (const part of content) {
      if (!part || typeof part !== "object")
        continue;
      if (part.type !== "text" && part.type !== "input_text" && part.type !== "output_text")
        continue;
      const text = typeof part.text === "string" ? part.text : "";
      if (role === "user" && !part.attachmentDigest && isImagePlaceholderText(text))
        continue;
      parts.push({ type: "text", text, ...part.attachmentDigest ? { attachmentDigest: part.attachmentDigest } : {} });
    }
    return parts;
  }
  function messageDigest(message) {
    if (!message || isSystemRole(message.role))
      return "system";
    const context = message.source && classifyContextMessage(message);
    const echoId = message.role === "user" && Array.isArray(message.content) && toolImageEchoCallId(message.content[0]?.text);
    return digest(JSON.stringify({
      role: message.role,
      ...context ? { context } : {},
      ...echoId ? { echoId } : {},
      ...message.toolCallId ? { toolCallId: message.toolCallId } : {},
      ...message.name ? { name: message.name } : {},
      ...Array.isArray(message.toolCalls) && message.toolCalls.length > 0
        ? { toolCalls: message.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })) }
        : {},
      ...message.role === "tool" && typeof message.isError === "boolean" ? { isError: message.isError } : {},
      ...message.role === "tool" && message.error && typeof message.error === "object"
        ? { error: { code: message.error.code, name: message.error.name } } : {},
      content: stableHashContent(message.content, message.role),
    }));
  }

  function messageDigestsOf(messages) {
    return (messages ?? []).map(message => messageDigest(message?.role === "assistant"
      ? { ...message, content: visibleContent(message) } : message));
  }

  function historyOf(messages) {
    const digests = messageDigestsOf(messages).filter(d => d !== "system");
    return { count: digests.length, hash: hashDigests(digests) };
  }

  function replyDigest(message) {
    if (message?.role !== "assistant") return "";
    const content = textOfContent(visibleContent(message));
    if (!content.trim() && !message.toolCalls?.length) return "";
    return messageDigest({ role: "assistant", content, toolCalls: message.toolCalls });
  }

  function textOfContent(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts = [];
    for (const part of content) {
      if (!part || typeof part.type !== "string") continue;
      if (isText(part)) {
        if (typeof part.text === "string") parts.push(part.text);
      } else if (["image_url", "input_image", "image"].includes(part.type)) {
        parts.push(`[图片: ${typeof part.name === "string" ? part.name : "image"}]`);
      } else {
        const name = "name" in part && typeof part.name === "string" ? part.name : "file";
        parts.push(`[附件: ${name}]`);
      }
    }
    return parts.join("\n");
  }

  const SESSION_INTRO = "The following information describes your current session:";
  const SESSION_REPLACEMENT = "The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.";
  const SESSION_CLEARED = "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";
  const INSTRUCTIONS_INTRO = "The following instructions are ACTIVE and MANDATORY for this session.";
  const WORKSPACE_INSTRUCTIONS_INTRO = "The following workspace instructions may be relevant to your work.";
  const WORKSPACE_INSTRUCTIONS_REPLACE = "This complete workspace instruction baseline replaces all earlier workspace instruction baselines.";
  const WORKSPACE_INSTRUCTIONS_COMPACT = "Workspace instructions were omitted or truncated to fit the configured byte budget.";
  const SKILLS_INITIAL = "A skill is a reusable set of task-specific instructions. The following skills are available in this session:";
  const SKILLS_INTRO = "The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:";
  const SKILLS_PARTIAL = "Skill discovery is incomplete. This catalog of currently available skills replaces every earlier available-skills list in this session:";
  const SKILLS_FOOTER = /(?:^|\n)A user may (?:also )?invoke a skill directly; its <skill_content> block then appears in this conversation\. Follow it, and do not call the `skill` tool (?:again for that skill|for it)\.$/u;
  const CONTEXT_FRAME_MAX_BYTES = 65_536;

  const SOURCE_KINDS = new Map([
    ["runtime", "runtime"], ["runtime-context", "runtime"], ["runtime-snapshot", "runtime"],
    ["snapshot", "snapshot"], ["environment", "environment"], ["environment-context", "environment"],
    ["memory", "memory"], ["memory-snapshot", "memory"],
    ["memory-snapshot-retired", "memory-snapshot-retired"],
    ["clock", "clock"], ["time", "clock"], ["clock-reminder", "clock"],
    ["instructions", "instructions"], ["workspace-instructions", "instructions"],
    ["skills", "skills"], ["skills-initial", "skills-initial"],
    ["compaction", "compaction"], ["compact", "compaction"], ["compaction-summary", "compaction"],
    ["compact-checkpoint", "compaction"], ["compacted-summary", "compaction"],
    ["background", "tool-jobs"], ["background-task", "tool-jobs"], ["tool-jobs", "tool-jobs"],
    ["ptc-mode", "ptc-mode"], ["mcp", "mcp"],
  ]);

  function plainUserTextMessage(message) {
    return message?.role === "user" && message.toolCallId == null && message.tool_call_id == null && !message.name
      && (message.toolCalls == null || (Array.isArray(message.toolCalls) && !message.toolCalls.length))
      && (typeof message.content === "string" || (Array.isArray(message.content) && message.content.length === 1
        && ["text", "input_text"].includes(message.content[0]?.type) && !message.content[0].attachmentDigest
        && typeof message.content[0].text === "string"));
  }

  function contextSource(source) {
    if (!source || typeof source.kind !== "string" || source.kind.length > 64) return;
    const kind = source.kind.trim().toLowerCase().replaceAll("_", "-");
    if (!SOURCE_KINDS.has(kind)) return;
    const { version, replaces, replaced } = source;
    if (version !== undefined && !(Number.isSafeInteger(version) && version >= 0 && version <= 65535)
      && !(typeof version === "string" && /^v?\d{1,5}(?:\.\d{1,5}){0,3}$/u.test(version))) return;
    if ([replaces, replaced].some(flag => flag !== undefined && typeof flag !== "boolean")) return;
    return { kind, ...version !== undefined ? { version } : {},
      ...replaces !== undefined ? { replaces } : {}, ...replaced !== undefined ? { replaced } : {} };
  }

  function boundedText(text) {
    return typeof text === "string" && text.length <= CONTEXT_FRAME_MAX_BYTES
      && Buffer.byteLength(text, "utf8") <= CONTEXT_FRAME_MAX_BYTES;
  }

  const MAGPIE_TOOL_IMAGE_ECHO = /^\[From the result of [^\r\n()]{1,256} \(tool call ([^\s\r\n()]{1,256})\):\]$/u;
  const TOOL_MEDIA_ECHO = "Attached media from tool result:";

  function toolImageEchoCallId(text) {
    if (typeof text !== "string") return "";
    const match = MAGPIE_TOOL_IMAGE_ECHO.exec(text.trim());
    return match ? match[1] : "";
  }

  function isImagePlaceholderText(text) {
    const value = typeof text === "string" ? text : "";
    return isToolImageEchoText(value)
      || /^\[image omitted to fit request image limits;[^\]\r\n]{1,512}\]$/u.test(value)
      || /^Image [^\r\n]{1,512}; request preview \d{1,6}x\d{1,6}px\.(?: normalized copy at (?:[a-zA-Z]:[\\/]|\/)[^\s\r\n]{1,1024})?$/u.test(value);
  }

  function isToolImageEchoText(text) {
    if (typeof text !== "string") return false;
    const trimmed = text.trim();
    return trimmed === "Attached image(s) from tool result:" || trimmed === TOOL_MEDIA_ECHO || MAGPIE_TOOL_IMAGE_ECHO.test(trimmed);
  }

  function isRuntimeMemoryMessage(message) {
    return classifyContextMessage(message) === "memory";
  }

  // 必须是完整单帧。工作区说明正文可引用开标签，提前闭合或帧外附言不能被忽略。
  function closedFrame(text) {
    const open = /^<([a-z][a-z_-]{0,63})(?: version="(v?\d{1,5}(?:\.\d{1,5}){0,3})")?>/iu.exec(text);
    if (!open) return;
    const closing = "</" + open[1] + ">";
    if (!text.endsWith(closing)) return;
    const body = text.slice(open[0].length, -closing.length).trim();
    if (!body || new RegExp("</" + open[1] + "\\s*>", "iu").test(body)) return;
    return { tag: open[1], body, version: open[2] };
  }

  function classifyReminder(raw) {
    if (!boundedText(raw)) return;
    const frame = raw.trim().replaceAll("\r\n", "\n");
    const parsed = closedFrame(frame);
    if (parsed?.tag !== "system-reminder") return;
    const { body } = parsed;
    if (body === SESSION_CLEARED) return "runtime";
    if (/^\d{4}-\d{2}-\d{2}[,，][^,，\r\n]{1,64}[,，][^,，\r\n]{0,64}[,，][^,，\r\n]{1,32}[,，][^,，\r\n]{1,64}$/u.test(body)) return "clock";
    if (/^This session has a fresh persistent PTC environment for `[^`\n]{1,256}`\. Recreate variables and object handles before using them\. Check files and completed external actions before repeating work\.(?: The parent session has its own environment\.)?$/u.test(body))
      return "ptc-mode";
    if (/^The earlier instructions supplied by MCP server "(?:[^"\\\r\n]|\\["\\/bfnrt]|\\u[\da-fA-F]{4}){1,256}" no longer apply\.$/u.test(body))
      return "mcp";
    if (body === `${WORKSPACE_INSTRUCTIONS_REPLACE} No workspace instructions are currently active.`) return "instructions";
    const split = body.indexOf("\n\n");
    if (split > 0) {
      const intro = body.slice(0, split);
      const rest = body.slice(split + 2);
      if ((intro === SESSION_INTRO || intro === SESSION_REPLACEMENT) && rest.trim()) return "runtime";
      const hasInstructionSource = rest.startsWith("Instructions from: ") || body.includes("\nInstructions from: ");
      if (hasInstructionSource && (intro.startsWith(INSTRUCTIONS_INTRO)
          || intro.startsWith(WORKSPACE_INSTRUCTIONS_INTRO)
          || intro.startsWith(WORKSPACE_INSTRUCTIONS_REPLACE)
          || intro.startsWith(WORKSPACE_INSTRUCTIONS_COMPACT))) return "instructions";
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
        return "clock";
    }
  }

  // 结构化来源是首选证据。固定文案只兼容已知客户端帧，无法证明来源的未知 user 文本保持核心属性。
  function classifyContextMessage(message) {
    // DSH 也会把摘要开标签、正文、闭标签拆成连续的三个文本块。
    const parts = message?.content;
    if (Array.isArray(parts) && parts.length === 3 && parts.every(p => ["text", "input_text"].includes(p?.type)
      && typeof p.text === "string" && !p.attachmentDigest && boundedText(p.text))
      && /^<(?:compaction[-_]summary|compacted-summary|summary|compaction|conversation_summary)>$/u.test(parts[0].text.trim())
      && parts[2].text.trim() === parts[0].text.trim().replace("<", "</")) {
      const joined = { ...message, content: textOfContent(parts) };
      return classifyContextMessage(joined) === "compaction" ? "compaction" : undefined;
    }
    if (!plainUserTextMessage(message)) return;
    const raw = textOfContent(message.content);
    if (!boundedText(raw)) return;
    const text = raw.trim();
    if (!text) return;
    // 旧 DSH 的截短时钟只保留这一行。严格锚定末尾，附加的用户文字仍属核心。
    if (!message.source && /^<system-reminder>(?:\r?\n)?Time sampled while preparing turn \d{1,10}, step \d{1,10}(?: …)?$/u.test(raw))
      return "snapshot";
    const frame = text.startsWith("<") ? closedFrame(text) : undefined;
    if (!frame && (text.startsWith("<") || /<\/?system-reminder\b/iu.test(text))) return;
    const source = contextSource(message.source);
    if (message.source && !source) return;
    const kind = SOURCE_KINDS.get(source?.kind);
    if (frame) {
      if (frame.version && source?.version != null && frame.version !== String(source.version)) return;
      if (frame.tag === "system-reminder") {
        const inner = closedFrame(frame.body);
        const inferred = inner && /^(task[-_]notification|background[-_]task)$/u.test(inner.tag) ? "tool-jobs"
          : isClientSnapshotText(text) || isClientSnapshotText(frame.body) ? "environment" : classifyReminder(raw);
        if (inferred !== "instructions" && /<system-reminder\b/iu.test(frame.body)) return;
        if (kind && inferred && kind !== inferred) return;
        return inferred ?? kind;
      }
      const inferred = frame.tag === "environment_context" ? (isClientSnapshotText(text) ? "environment" : undefined)
        : /^(task[-_]notification|background[-_]task)$/u.test(frame.tag) ? "tool-jobs"
        : /^(compaction[-_]summary|compacted-summary|summary|compaction|conversation_summary)$/u.test(frame.tag) ? "compaction"
        : frame.tag.replaceAll("_", "-") === source?.kind ? kind : undefined;
      return kind && kind !== inferred ? undefined : inferred;
    }
    if (kind) return kind;
    // 独立的客户端固定引导句和带同一行正文的显式摘要标题。
    if (/^(?:Another language model started to solve this problem and produced a summary|This session is being continued from a previous conversation that ran out of context|The conversation so far was compacted|The conversation is summarized below)[.:]?$/u.test(text)
      || /^\[(?:Compaction|Conversation) Summary\] [^\r\n]+$/u.test(text)) return "compaction";
    if (/^MNEMON RUNTIME MEMORY SNAPSHOT\r?\nEntry annotations default to importance=[^\r\n]{1,256}Current instructions win\. For old_text\/oldText, use entry content only\.\r?\n\r?\nUSER\.md \(user profile\)\r?\n/u.test(raw)) return "memory";
    if (/^(?:background (?:job|task)\b[^\r\n]{0,1024}\b(?:finished|completed|failed|cancelled|canceled)(?: successfully)?\.?(?: No new output\.)?|job_list)$/iu.test(text)) return "tool-jobs";
    if (/^(?:The conversation so far was compacted|Another language model started to solve this problem and produced a summary|This session is being continued from a previous conversation that ran out of context|The conversation is summarized below|\[(?:Compaction|Conversation) Summary\]|Conversation summary|Summary of (?:earlier|previous) conversation|Earlier conversation summary|前情摘要|以下是前情摘要)[.:：]?\r?\n/u.test(text)) return "compaction";
  }

  function isStandaloneClockText(text) {
    const value = typeof text === "string" ? text : "";
    return value.length <= 512
      && /^<system-reminder>\s*Time sampled while preparing turn \d+, step \d+(?:[.,:] ?[0-9][0-9T:+.Z /-]*)?\s*<\/system-reminder>$/u.test(value.trim());
  }

  function isClientSnapshotText(raw) {
    const value = typeof raw === "string" ? raw : "";
    if (value.length > 4096) return false;
    if (value.startsWith("<environment_context>"))
      return /^<environment_context>\s*<cwd>[^\r\n<>]+<\/cwd>(?:\s*<(shell|current_date|timezone)>[^\r\n<>]+<\/\1>)*\s*<\/environment_context>$/u.test(value);
    return /^<system-reminder>\r?\n# currentDate\r?\nToday's date is \d{4}-\d{2}-\d{2}\.\r?\n<\/system-reminder>$/u.test(value);
  }

  function isBackgroundNoticeMessage(message) {
    return classifyContextMessage(message) === "tool-jobs";
  }

  function markedImageEcho(message) {
    if (message?.role !== "user" || !Array.isArray(message.content))
      return false;
    const [marker, ...images] = message.content;
    return ["text", "input_text"].includes(marker?.type)
      && isToolImageEchoText(marker.text)
      && images.length > 0 && images.every(part => ["image_url", "input_image", "image"].includes(part?.type) && /^data:image\//iu.test(imageUrlOf(part)));
  }

  function isToolImageEcho(message) {
    return (message?.role === "user" && message.source?.kind === "tool-image-echo") || markedImageEcho(message);
  }
  function imageUrlOf(part) {
    const raw = part?.image_url;
    return typeof raw === "string" ? raw
      : raw && typeof raw.url === "string" ? raw.url
        : typeof part?.url === "string" ? part.url : "";
  }

  function plainUser({ role, toolCalls, toolCallId, tool_call_id, name }) {
    return role === "user" && toolCallId == null && tool_call_id == null && !name
      && (toolCalls == null || (Array.isArray(toolCalls) && !toolCalls.length));
  }

  function isSingleUserText(message) {
    if (!plainUser(message)) return false;
    const { content } = message;
    return typeof content === "string" || (Array.isArray(content) && content.length === 1
      && ["text", "input_text"].includes(content[0]?.type));
  }

  const attachmentLabel = text => typeof text === "string" && /^\[(?:图片|附件): .*?\]$/u.test(text);

  // 附件预处理产生的文字标签既不是指令，也不能随继承历史再次投递。
  function messageTextWithoutAttachments({ content }) {
    const raw = textOfContent(Array.isArray(content)
      ? content.filter(part => ["text", "input_text", "output_text"].includes(part?.type)) : content);
    return raw.split("\n").filter(line => {
      const value = line.trim();
      return !isImagePlaceholderText(value) && !attachmentLabel(value);
    }).join("\n");
  }

  const imagePart = part => ["image_url", "input_image", "image"].includes(part?.type);

  function imageEcho(message, previous) {
    if (!plainUser(message)) return false;
    if (isToolImageEcho(message)) return true;
    const { content } = message;
    if (!Array.isArray(content) || !content.length) return false;
    // 与附件收集一致，纯图片只有紧邻工具结果才作为回声，单独的用户图片仍是输入。
    if (previous?.role === "tool" && content.every(imagePart)) return true;
    // DSH 可能在标记和内联图片之间插入预览说明，或将图片全部换成占位。
    const marker = content[0];
    if (content.length < 2 || !["text", "input_text"].includes(marker?.type)
      || marker.attachmentDigest || !isToolImageEchoText(marker.text)) return false;
    const images = [];
    for (const part of content.slice(1)) {
      if (part?.attachmentDigest) return false;
      if (imagePart(part)) images.push(part);
      else if (!["text", "input_text"].includes(part?.type) || isToolImageEchoText(part.text)
        || !isImagePlaceholderText(part.text)) return false;
    }
    return !images.length || isToolImageEcho({ ...message, content: [marker, ...images] });
  }

  function hasUserAttachment(content) {
    if (!Array.isArray(content) || content.some(part => isToolImageEchoText(part?.text))) return false;
    return content.some(part => {
      if (part?.attachmentDigest) return true;
      if (!imagePart(part) && !["file", "input_file"].includes(part?.type)) return false;
      const source = part.url ?? part.data ?? part.image_url?.url ?? part.image_url;
      return typeof source === "string" && source.trim().length > 0;
    });
  }

  function inspectMessage(message, previous) {
    const core = { kind: isSystemRole(message.role) ? "system" : "core", memory: false, snapshotOnly: false, turnUpdate: false };
    if (!plainUser(message)) return core;
    if (imageEcho(message, previous))
      return { kind: "tool_image_echo", memory: false, snapshotOnly: true, turnUpdate: true };
    const reminder = classifyContextMessage(message);
    if (reminder) {
      const snapshot = ["memory", "snapshot", "environment", "compaction"].includes(reminder);
      const clock = reminder === "clock";
      return { kind: clock ? "clock_reminder" : snapshot ? "snapshot" : "turn_update",
        memory: reminder === "memory", reminder,
        snapshotOnly: clock || ["memory", "snapshot", "tool-jobs", "ptc-mode", "memory-snapshot-retired"].includes(reminder),
        turnUpdate: reminder !== "environment" };
    }
    const raw = textOfContent(message.content ?? "");
    const single = isSingleUserText(message);
    const empty = message.content == null || (Array.isArray(message.content) && !message.content.length)
      || (single && raw.length <= 512 && !raw.trim());
    const placeholder = single && !message.source && !message.content?.[0]?.attachmentDigest
      && isImagePlaceholderText(raw) && !isToolImageEchoText(raw);
    if (empty || placeholder || (!message.source && single && /^MNEMON RUNTIME MEMORY SNAPSHOT\r?\nUSER\.md \(user profile\) …$/u.test(raw)))
      return { kind: "snapshot", memory: false, snapshotOnly: true, turnUpdate: true };
    return core;
  }

  function classifyMessage(message, previous) {
    if (isSystemRole(message.role)) return "system";
    if (message.role !== "user") return "core";
    return inspectMessage(message, previous).kind;
  }

  function isUserPrompt(message, index, messages) {
    if (!plainUser(message) || classifyMessage(message, messages[index - 1]) !== "core"
      || isToolImageEchoText(textOfContent(message.content))) return false;
    return Boolean(messageTextWithoutAttachments(message).trim() || hasUserAttachment(message.content));
  }

  function withToolChoice(digests, choice) {
    if (choice == null || choice === "auto") return digests;
    const copy = digests.slice();
    Object.defineProperty(copy, "toolChoiceHash", { value: digest(JSON.stringify(choice)) });
    return copy;
  }

  function bounded(value, limit = 256) {
    return typeof value === "string" && value.length > 0 && value.length <= limit ? value : undefined;
  }

  function mediaPartsOf(message, index) {
    const media = [];
    if (isToolImageEcho(message)) media.push({ index, role: message.role, kind: "tool_image_echo" });
    if (!Array.isArray(message?.content)) return media;
    for (const [partIndex, part] of message.content.entries()) {
      if (!part || typeof part !== "object") continue;
      const type = typeof part.type === "string" ? part.type : "";
      if (!["image_url", "input_image", "image", "file", "input_file"].includes(type)) continue;
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url ?? part.url;
      const file = type === "file" || type === "input_file";
      const source = file ? url ?? part.file_data ?? part.data : url;
      const sourceKind = typeof source === "string" ? (source.startsWith("data:") ? "data" : "url") : undefined;
      media.push({
        index, partIndex, role: message.role, type,
        ...bounded(message.toolCallId) ? { callId: message.toolCallId } : {},
        ...bounded(part.mediaType ?? part.media_type) ? { mediaType: part.mediaType ?? part.media_type } : {},
        ...bounded(part.name ?? part.filename) ? { name: part.name ?? part.filename } : {},
        ...bounded(part.attachmentDigest, 128) ? { attachmentDigest: part.attachmentDigest } : {},
        ...sourceKind ? { sourceKind } : {},
        ...sourceKind && (file || sourceKind === "url") ? { sourceHash: digest(source) } : {},
      });
    }
    return media;
  }

  function contextSourceOf(message) {
    const source = message?.source;
    if (!source || typeof source !== "object") return {};
    const version = bounded(source.version, 64)
      ?? (Number.isSafeInteger(source.version) ? String(source.version) : undefined);
    return {
      ...bounded(source.kind, 128) ? { sourceKind: source.kind } : {},
      ...version ? { version } : {},
      ...typeof source.replaces === "boolean" ? { replaces: source.replaces } : {},
      ...typeof source.replaced === "boolean" ? { replaced: source.replaced } : {},
    };
  }

  // 核心投影保留真实用户内容、助手调用和工具结果。上下文投影只保留可核对的结构元数据，
  // 媒体投影保留原始下标和归属，但不把图片或文件载荷写入摘要。
  function historyProjectionOf(messages, digests = messageDigestsOf(messages)) {
    const core = [];
    const context = [];
    const media = [];
    let previous;
    for (let index = 0; index < digests.length; index += 1) {
      const message = messages[index] ?? {};
      const view = classifyMessage(message, previous);
      const parts = mediaPartsOf(message, index);
      for (const part of parts) media.push(part);
      const source = contextSourceOf(message);
      const echoId = view === "tool_image_echo" && toolImageEchoCallId(message.content?.[0]?.text);
      if (view !== "core" && !echoId) {
        const signature = { index, role: typeof message.role === "string" ? message.role : "", kind: view, ...source };
        context.push({ ...signature, digest: digest(JSON.stringify(signature)) });
      } else {
        // 内联图片与预算占位可互换。文件、远程来源和显式调用编号仍须逐项核对。
        const mediaSignature = parts.filter(part => part.attachmentDigest || part.sourceKind === "url"
          || part.type === "file" || part.type === "input_file").map(({ index: _index, ...part }) => part);
        const value = mediaSignature.length
          ? digest(JSON.stringify({ message: digests[index], media: mediaSignature }))
          : digests[index];
        core.push({ index, digest: value });
      }
      previous = message;
    }
    return { version: 1, core, context, media };
  }

  function isRuntimeMemory(message) {
    return isRuntimeMemoryMessage(message);
  }

  function memoryPrefix(messages, digests, end, skip) {
    const prefix = [];
    for (let i = 0; i < end; i++) {
      if (i === skip || digests[i] === "system") continue;
      const failed = messages[i].role === "tool" && messages[i].isError === true;
      prefix.push(failed ? "error-" + digests[i] : digests[i]);
    }
    return hashDigests(prefix);
  }

  // 声明会话也需要在重启后区分系统消息移位与非系统历史变化。复用已算出的摘要，
  // 只保留固定大小的前缀信息，不把逐条摘要列表写入快照。
  function sentHistoryOf(messages, digests, clientRoot, verifiedMemory) {
    const history = [];
    let turnStart = -1;
    let memoryIndex = -1;
    let memoryCount = 0;
    let canRemoveMemory = false;
    const openingPrompts = [];
    let inOpening = true;
    let previousRole;
    for (let i = 0; i < digests.length; i++) {
      if (digests[i] === "system") continue;
      const role = messages[i].role;
      if (role !== "user") inOpening = false;
      else if (inOpening && isUserPrompt(messages[i], i, messages)) openingPrompts.push(digests[i]);
      if (isRuntimeMemory(messages[i])) {
        memoryCount++;
        memoryIndex = memoryCount === 1 ? i : -1;
        canRemoveMemory = memoryCount === 1 && (previousRole === "user" || i === verifiedMemory);
      }
      if (role === "user" && previousRole !== "user") turnStart = history.length;
      history.push(digests[i]);
      previousRole = role;
    }
    if (!history.length) return undefined;
    const projection = historyProjectionOf(messages, digests);
    const core = projection.core.map(item => item.digest);
    const context = projection.context.map(item => item.digest);
    const memoryCoreOffset = memoryIndex >= 0
      ? projection.core.filter(item => item.index < memoryIndex).length : undefined;
    const media = projection.media;
    const promptDigest = openingPrompts.length === 1 ? openingPrompts[0]
      : openingPrompts.length > 1 ? hashDigests(openingPrompts) : undefined;
    return {
      count: history.length, hash: hashDigests(history), first: history[0],
      ...promptDigest ? { firstPrompt: promptDigest } : {},
      coreCount: core.length, coreHash: hashDigests(core), ...core[0] ? { coreFirst: core[0] } : {},
      contextCount: context.length, contextHash: hashDigests(context),
      mediaCount: media.length, mediaHash: hashDigests(media.map(item => JSON.stringify(item))),
      ...digests.toolChoiceHash ? { toolChoiceHash: digests.toolChoiceHash } : {},
      ...memoryCount ? { memoryCount } : {},
      ...memoryCoreOffset !== undefined ? { memoryCoreOffset } : {},
      ...canRemoveMemory ? { withoutMemory: memoryPrefix(messages, digests, digests.length, memoryIndex) } : {},
      ...clientRoot !== undefined ? { rootHash: hashDigests([clientRoot]) } : {},
      ...turnStart > 0 ? { tailHash: hashDigests(history.slice(turnStart)) } : {},
    };
  }

  function toolArguments(raw) {
    if (typeof raw === "string") {
      try { raw = JSON.parse(raw); } catch { return raw; }
    }
    return JSON.stringify(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {});
  }

  // pi-ai Chat Completions 保留 user 文本块，拼接 assistant，换行连接 tool。
  // null 表示 SDK 不发出的节点。计算快照时保留原位置，沿用 messageDigest 的空节点占位。
  function projectMessages(messages, keepSlots = false) {
    const projected = [];
    for (const original of messages) {
      if (!original) return;
      // DSH 内部检查点来源仅供核对替换范围，pi-ai 出口不发送这段元数据。
      const message = original.role === "user" && original.source?.kind === "compact-checkpoint"
        && original.source.compactionId ? { ...original, source: undefined } : original;
      const { role, content } = message;
      if (system(role) || !Array.isArray(content)) {
        if (role === "assistant" && !content && !message.toolCalls?.length) {
          if (keepSlots) projected.push(null);
        } else projected.push(message);
        continue;
      }
      const texts = content.filter(isText).map(p => p.text).filter(Boolean);
      if (role === "assistant") {
        const calls = content.filter(p => p.type === "tool-call").map(block => ({
          id: block.id, name: block.name, arguments: toolArguments(block.arguments),
        }));
        const toolCalls = calls.length ? calls : message.toolCalls;
        const text = texts.filter(t => t.trim()).join("");
        if (text || toolCalls?.length) projected.push({ ...message, content: text, ...toolCalls ? { toolCalls } : {} });
        else if (keepSlots) projected.push(null);
      } else if (role === "tool") {
        // 工具图片可能附加独立 user，甚至插入 assistant，不能在这里猜测模型的图片预算。
        if (content.some(p => ["image", "image_url", "input_image"].includes(p.type))) return;
        const text = texts.length ? texts.join("\n") : "(no output)";
        projected.push({ ...message, content: text.trim() ? text : "(no tool output)" });
      } else {
        const parts = content.filter(p => isText(p) ? p.text : ["image", "image_url", "input_image"].includes(p.type));
        if (parts.length) projected.push({ ...message, content: parts });
        else if (keepSlots) projected.push(null);
      }
    }
    return projected;
  }

  function stateDir() {
    const override = process.env.MAGPIE_CAPY_STATE_DIR?.trim();
    if (override) return path.resolve(override);
    const base = process.platform === "win32" ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support")
      : process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
    return path.join(base, "magpie-capy-desktop");
  }

  function discover() {
    const dir = stateDir();
    const file = path.join(dir, "compaction-bridge.json");
    const folder = fs.lstatSync(dir);
    const stat = fs.lstatSync(file);
    if (!folder.isDirectory() || !stat.isFile() || stat.size > 1024) return;
    if (process.platform !== "win32" && [folder, stat].some(s => s.uid !== process.getuid() || (s.mode & 0o077))) return;
    const { version, port, token } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (version === 1 && Number.isInteger(port) && port > 0 && port <= 65535
      && typeof token === "string" && /^[0-9a-f]{64}$/u.test(token)) return { port, token };
  }

  // 每次压缩固定到发现时的实例。只向 IPv4 环回发送白名单字段，不跟随重定向。
  function post(endpoint, route, payload) {
    return new Promise(resolve => {
      let req, timer;
      function finish(value) {
        clearTimeout(timer);
        resolve(value);
      }
      try {
        const body = JSON.stringify(payload);
        req = http.request({
          hostname: "127.0.0.1", port: endpoint.port, path: "/v1/compaction/" + route,
          method: "POST", agent: false, headers: {
            Authorization: "Bearer " + endpoint.token, "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        }, res => {
          res.on("error", () => finish());
          if (res.statusCode !== 200) {
            res.destroy();
            return finish();
          }
          let data = "";
          res.setEncoding("utf8");
          res.on("data", chunk => {
            data += chunk;
            if (data.length > 4096) {
              res.destroy();
              finish();
            }
          });
          res.on("end", () => {
            try {
              const result = JSON.parse(data);
              finish(result?.ok === true ? result : undefined);
            } catch { finish(); }
          });
        });
        req.on("error", () => finish());
        timer = setTimeout(() => { req.destroy(); finish(); }, 1000);
        req.end(body);
      } catch {
        req?.destroy();
        finish();
      }
    });
  }

  const modelId = value => typeof value === "string" ? value.trim().replace(/^capy\//iu, "") : "";
  function snapshot(session) {
    const nodes = session.surface?.nodes?.slice();
    const messages = session.deriveMessages?.() ?? nodes?.map(seq => session.deriveEventMessage(session.eventAt(seq)));
    if (!Array.isArray(messages) || (nodes && messages.length !== nodes.length)) return;
    const projected = projectMessages(messages, true);
    if (!projected) return;
    const digests = messageDigestsOf(projected);
    return { nodes, messages, projected, digests };
  }

  function begin(agent, trigger, signal) {
    if (signal?.aborted || !["manual", "pressure", "context-overflow"].includes(trigger)) return;
    const endpoint = discover();
    if (!endpoint) return;
    const session = agent.session;
    const sessionId = session.id;
    const mainModel = modelId(session.requestHeader?.()?.config?.model ?? agent.model?.current?.()?.model ?? agent.options?.model);
    if (!sessionId || !mainModel) return;
    const before = snapshot(session);
    if (!before) return;
    const { nodes, projected, digests } = before;
    // 压力检查时本轮问题可能已经入队。上次投递前缀不含上一次回复，也不含其后的待发输入。
    const last = projected.findLastIndex(m => m?.role === "assistant");
    if (last < 0) return;
    const prefix = digests.slice(0, last).filter(d => d !== "system");
    const originalReplyHash = replyDigest(projected[last]);
    return {
      endpoint, session, sessionId, trigger, signal, mainModel, seq: session.seq, nodes, digests,
      originalCount: prefix.length, originalPrefixHash: hashDigests(prefix), originalReplyHash,
    };
  }

  function summaryFields(tx, options) {
    const { session, sessionId, mainModel } = tx;
    const summaryModel = modelId(options.model) || mainModel;
    const projected = projectMessages(options.messages);
    if (!projected) {
      tx.ambiguous = true;
      return;
    }
    const { count, hash } = historyOf(projected);
    if (!count || options.signal?.aborted || tx.signal?.aborted) return;
    // BasicCompactionEngine 在调模型之前写入 start。没有事件接口时仅为摘要分配临时关联号。
    let compactionId = options.compactionId;
    if (session.eventAt && Number.isSafeInteger(tx.seq)) {
      for (let seq = session.seq - 1; seq >= tx.seq; seq--) {
        const event = session.eventAt(seq);
        if (event?.type !== "compaction/start") continue;
        compactionId = event.data.compactionId;
        break;
      }
    }
    if (compactionId) tx.summaryId = compactionId;
    return { sessionId, mainModel, summaryModel, compactionId: compactionId || randomUUID(),
      messageCount: count, messagesHash: hash };
  }

  function commitFields(tx, result) {
    const { session, sessionId, trigger, mainModel, originalCount, originalPrefixHash, originalReplyHash } = tx;
    if (!result || tx.signal?.aborted || tx.ambiguous || !originalCount || !originalReplyHash || session.id !== sessionId) return;
    const { compactionId, shadowedSeqs, shadowedRange } = result;
    if (!compactionId || (tx.summaryId && tx.summaryId !== compactionId)
      || !Array.isArray(shadowedSeqs) || shadowedSeqs.length < 2
      || !shadowedSeqs.every(n => Number.isSafeInteger(n) && n >= 0)
      || new Set(shadowedSeqs).size !== shadowedSeqs.length) return;
    const after = snapshot(session);
    if (!after) return;
    const { nodes, messages, digests } = after;
    const at = messages.findIndex(m => m?.role === "user" && m.source?.kind === "compact-checkpoint"
      && m.source.compactionId === compactionId);
    const removed = shadowedSeqs.length;
    if (at < 0 || digests.length !== tx.digests.length - removed + 1) return;
    if (shadowedRange && (shadowedRange.start !== shadowedSeqs[0] || shadowedRange.end !== shadowedSeqs.at(-1))) return;
    if (tx.nodes && (!nodes || tx.nodes.includes(nodes[at])
      || !shadowedSeqs.every((seq, i) => tx.nodes[at + i] === seq))) return;
    // 不能只凭条数减少提交。替换范围之外的节点和每条消息的摘要都必须保持原样。
    for (let i = 0; i < digests.length; i++) {
      if (i === at) continue;
      const before = i < at ? i : i + removed - 1;
      if (digests[i] !== tx.digests[before] || (tx.nodes && nodes[i] !== tx.nodes[before])) return;
    }
    const checkpoint = digests.filter(d => d !== "system");
    if (checkpoint.length >= tx.digests.filter(d => d !== "system").length) return;
    return { sessionId, compactionId, trigger, mainModel, originalCount, originalPrefixHash, originalReplyHash,
      checkpointCount: checkpoint.length, checkpointHash: hashDigests(checkpoint),
      shadowedCount: removed, retainedCount: checkpoint.length - 1 };
  }

  function exclusive(slot, tx) {
    return Boolean(tx && slot.count === 1 && !slot.ambiguous && slot.tx === tx && !tx.ambiguous && !tx.signal?.aborted);
  }

  function disqualify(slot) {
    slot.ambiguous = true;
    if (slot.tx) slot.tx.ambiguous = true;
  }

  async function* summaryStream(slot, tx, original, receiver, args) {
    let ticketId;
    async function close() {
      if (!ticketId) return;
      const id = ticketId;
      ticketId = undefined;
      try { await post(tx.endpoint, "summary/close", { ticketId: id }); } catch {}
    }
    try {
      // 创建迭代器、开始迭代和收到开票回执之间都可能出现交叠或取消。
      const fields = exclusive(slot, tx) && summaryFields(tx, args[0]);
      if (fields) ticketId = (await post(tx.endpoint, "summary/open", fields))?.ticketId;
      if (!exclusive(slot, tx) || args[0].signal?.aborted) await close();
    } catch {}
    try {
      yield* original.apply(receiver, args);
    } finally {
      await close();
    }
  }

  // Cordis 读取服务方法时可能返回新代理。按属性描述符安装和还原，保留继承关系和调用者 this。
  function wrap(service, key, decorate, undo) {
    if (!service) return;
    const own = Object.getOwnPropertyDescriptor(service, key);
    const original = service[key];
    if (typeof original !== "function") return;
    const value = decorate(original);
    Object.defineProperty(service, key, { configurable: true, writable: true, enumerable: own?.enumerable, value });
    undo.push(() => {
      if (Object.getOwnPropertyDescriptor(service, key)?.value !== value) return;
      if (own) Object.defineProperty(service, key, own);
      else delete service[key];
    });
  }

  function restoreAll(undo) {
    for (const restore of undo.splice(0).reverse()) {
      try { restore(); } catch {}
    }
  }

  function apply(ctx, config) {
    const active = new Map();
    function compact(method) {
      return original => async function (...args) {
        let sessionId;
        try { sessionId = args[0]?.session?.id; } catch {}
        if (!sessionId) return original.apply(this, args);

        // 即使未发现接收端或快照不可用，也要跟踪原方法的整个生命周期。
        // 发生交叠后，直到最后一笔退出前都无法从 sessionId 判断流的归属。
        let slot = active.get(sessionId);
        if (!slot) {
          slot = { count: 0, tx: undefined, ambiguous: false };
          active.set(sessionId, slot);
        }
        if (++slot.count > 1) disqualify(slot);
        try {
          let tx;
          if (!slot.ambiguous) {
            try {
              const manual = method === "compactNow";
              tx = begin(args[0], manual ? "manual" : args[1], args[manual ? 1 : 2]);
              slot.tx = tx;
            } catch {}
          }
          // 只吞掉桥接错误。引擎原有的失败、取消和返回值全部交还原调用方。
          const result = await original.apply(this, args);
          try {
            const fields = exclusive(slot, tx) && commitFields(tx, result);
            if (fields && exclusive(slot, tx)) {
              const response = await post(tx.endpoint, "commit", fields);
              if (!exclusive(slot, tx) && response?.committed !== false) {
                await post(tx.endpoint, "abort", { sessionId, compactionId: fields.compactionId });
              }
            }
          } catch {}
          return result;
        } finally {
          if (--slot.count === 0) active.delete(sessionId);
        }
      };
    }

    function bindLlm(child) {
      const undo = [];
      try {
        wrap(child.get?.("llm") ?? child.llm, "stream", original => function (...args) {
          const options = args[0];
          const slot = options?.purpose === "compaction" && active.get(options.sessionId);
          const tx = slot?.tx;
          if (!exclusive(slot, tx)) return original.apply(this, args);
          return summaryStream(slot, tx, original, this, args);
        }, undo);
      } catch {}
      return () => restoreAll(undo);
    }

    ctx.effect(() => {
      const undo = [];
      for (const method of ["compactNow", "compactIfNeeded"]) {
        try { wrap(ctx.compaction, method, compact(method), undo); } catch {}
      }
      if (typeof ctx.inject !== "function") undo.push(bindLlm(ctx));
      return () => {
        for (const slot of active.values()) disqualify(slot);
        restoreAll(undo);
      };
    });
    // llm 为可选的动态服务。每次重载由对应子上下文负责解绑，主服务无需重启。
    if (typeof ctx.inject === "function") {
      try {
        ctx.inject(["llm"], child => { child.effect(() => bindLlm(child)); });
      } catch {}
    }
  }

  return { name: "capybridge-compaction-bridge", inject: ["compaction"], apply,
    messageDigestsOf, hashDigests, historyOf, replyDigest, sentHistoryOf, historyProjectionOf, withToolChoice, stripMessageUserEnvelopes, projectMessages };
}
