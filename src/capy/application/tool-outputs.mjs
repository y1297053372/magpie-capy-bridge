import { createHash } from "node:crypto";
import os from "node:os";
import { isCapyTempWorktreeRoot } from "./bootstrap-probes.mjs";

export const MAX_READ_BYTES = 8 * 1024 * 1024;
const IDLE_MS = 30 * 60_000;
const MAX_FILES = 64;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_MISSING = 256;
const FILE_HANDLERS = new Set(["write", "file_write", "read", "file_read", "edit"]);
const sha = text => createHash("sha256").update(text).digest("hex");
const ok = result => ({ status: "succeeded", result });
const fileError = message => ({ status: "failed", error: { code: "MachineServer.FileError", message, isError: true } });
const tooLarge = () => fileError("file too large: 内部工具输出超过内存上限");

function truncateLine(line, maxChars) {
  if (line.length <= maxChars) return line;
  // 只遍历需要的 Unicode 码点，避免为单行大输出分配完整的字符数组。
  let count = 0;
  let end = 0;
  for (const point of line) {
    if (++count > maxChars)
      return line.slice(0, end) + "... (line truncated to " + maxChars + " chars)";
    end += point.length;
  }
  return line;
}

// 与设备文件读取共用行号、换行、Unicode 截断和分页规则。file_read 保留原文。
export function readTextResult(path, text, params) {
  const options = params && typeof params === "object" ? params : {};
  const integerOf = (value, fallback) => Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
  const offset = Math.max(1, integerOf(options.offset, 1));
  const limit = Math.max(1, Math.min(1e4, integerOf(options.limit, 2000)));
  const maxChars = Math.max(200, Math.min(1e5, integerOf(options.maxChars, 20000)));
  const all = String(text ?? "").split(/\r?\n/u);
  const content = all.slice(offset - 1, offset - 1 + limit).map(line => truncateLine(line, maxChars)).join("\n");
  return { kind: "read", path, content, offset, totalLines: all.length, isError: false };
}

function normalizeHomePrefix(homeDir) {
  const raw = typeof homeDir === "function" ? homeDir() : homeDir;
  if (typeof raw !== "string" || !raw.trim()) return "";
  const slash = raw.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (!slash || /(?:^|\/)\.{1,2}(?:\/|$)/u.test(slash)) return "";
  return slash;
}

// 接受原始相对形式（~/.capy/tool-outputs/...）、本次设备临时根下的展开形式，
// 以及本机用户主目录（os.homedir()）下的 .capy/tool-outputs/... 展开形式
// （真机实测 Windows 下模型回读转存日志时会把 ~ 展开为用户主目录绝对路径）。
function outputPath(raw, root, jamId, homeDir) {
  if (typeof raw !== "string" || !/^jam_[a-zA-Z0-9_-]+$/u.test(jamId)) return null;
  let relative = raw.replaceAll("\\", "/");
  let form = "relative";
  const prefix = "~/.capy/tool-outputs/" + jamId;
  if (!relative.startsWith(prefix)) {
    const home = normalizeHomePrefix(homeDir);
    const homeSuffix = "/.capy/tool-outputs/" + jamId;
    const homePrefix = home ? home + homeSuffix : "";
    const homeMatched = Boolean(homePrefix) && (process.platform === "win32"
      ? relative.slice(0, home.length).toLowerCase() === home.toLowerCase() && relative.slice(home.length).startsWith(homeSuffix)
      : relative.startsWith(homePrefix));
    if (homeMatched) {
      relative = prefix + relative.slice(homePrefix.length);
      form = "home";
    } else {
      if (!isCapyTempWorktreeRoot(root)) return null;
      const parent = root.replaceAll("\\", "/").replace(/\/+$/u, "") + "/";
      if (!relative.startsWith(parent) || /(?:^|\/)\.{1,2}\//u.test(parent)) return null;
      relative = relative.slice(parent.length);
      if (!relative.startsWith(prefix)) return null;
      form = "worktree";
    }
  }
  const suffix = relative.slice(prefix.length);
  const match = /^[:_](call_[a-zA-Z0-9_-]{1,200})\.log$/u.exec(suffix);
  if (match) return { call: match[1], form };
  // 序号是编号的一部分。不能去掉它，也不能把合法的 call_x_1 猜成 call_x:1。
  const indexed = /^:(call_[a-zA-Z0-9_-]{1,200}:(?:0|[1-9]\d{0,8}))\.log$/u.exec(suffix);
  return indexed ? { call: indexed[1], form, indexed: true } : null;
}

function sourceText(envelope) {
  const result = envelope?.result;
  if (envelope?.status !== "succeeded" || result?.isError !== false) return;
  if (result.kind === "bash") return result.stdout;
  if (result.kind === "read") return typeof result.content === "string" ? result.content : result.content?.text;
  if (result.kind === "result" && result.content?.length === 1 && result.content[0].type === "text")
    return result.content[0].text;
}

const ULID_INVOCATION_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
const MIN_ULID_CONTENT_MATCH_BYTES = 4096;

function ambiguousSource(sourceShape) {
  return {
    reason: "ambiguous", sourceShape,
    blocked: fileError("未写入内部转存文件。匹配到多个原调用，无法唯一确定输出来源。请核对原调用编号。"),
  };
}

function classifySourceId(invocationId, jamId) {
  const id = typeof invocationId === "string" ? invocationId.trim() : "";
  if (!id) return "empty";
  if (jamId && id.startsWith(jamId + ":")) {
    const rest = id.slice(jamId.length + 1);
    return /^call_[a-zA-Z0-9_-]+:\d+$/u.test(rest) ? "scoped_indexed"
      : /^call_[a-zA-Z0-9_-]+$/u.test(rest) ? "scoped_plain" : "scoped_other";
  }
  if (/^call_[a-zA-Z0-9_-]+:\d+$/u.test(id)) return "id_indexed";
  if (/^call_[a-zA-Z0-9_-]+$/u.test(id)) return "id_plain";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)) return "uuid";
  if (ULID_INVOCATION_RE.test(id)) return "ulid";
  if (/^[a-z]+_[0-9A-Za-z-]+$/u.test(id)) return "prefixed_token";
  return "other";
}

// 文件名由上游提供，不能只凭名称、大小或落盘防重摘要认领。首次必须与当前
// 设备和 jam 的唯一、已成功结算的原调用及其实际回包文本同时相符。
// 真机实测表明 Capy 设备隧道的 invocationId 为 26 位 ULID，而 ~/.capy/tool-outputs
// 文件名使用 LLM 层 call_<hex> 编号；两者分属不同编号空间。仅当原调用为同 scope+jam
// 已成功结算的 ULID 调用、正文逐字节吻合（或仅带固定 SHELL_SUCCESS_FOOTER）且达到大输出
// 阈值（>= 4 KiB）时，才允许按唯一内容源认领；同命名空间 call_* 异号仍严格拒绝。
function checkSource(registry, entry, target, text, guardRepeat) {
  if (typeof text !== "string" || !text) return { reason: "empty" };
  const { scope, jamId } = entry;
  const { call } = target;
  const ids = new Set([call, jamId + ":" + call]);
  if (!target.indexed) ids.add(jamId + "_" + call);
  let exactMiss;
  for (const pending of registry.pending.values()) {
    if (pending.scope === scope && pending.jamId === jamId
        && (ids.has(pending.invocationId) || pending.callId === call)) {
      exactMiss = "pending";
      break;
    }
  }
  let source;
  let otherTranscript;
  let diffItem;
  let ulidMatch;
  let ulidMatches = 0;
  let reason = "no_source";
  const textBytes = Buffer.byteLength(text);
  for (const item of registry.results.values()) {
    if (item.scope !== scope || item.jamId !== jamId) continue;
    if (!ids.has(item.invocationId) && item.callId !== call) {
      const other = sourceText(item.envelope);
      const matchedShell = matchesShellTranscript(item, other, text);
      if (guardRepeat && matchedShell) otherTranscript = item;
      if (other === text || matchedShell) {
        if (ULID_INVOCATION_RE.test(String(item.invocationId ?? "").trim()) && textBytes >= MIN_ULID_CONTENT_MATCH_BYTES) {
          ulidMatch ??= item;
          ulidMatches += 1;
        }
        reason = "different_id";
        diffItem = item;
      } else if (other !== undefined && reason === "no_source") reason = "unrelated";
      continue;
    }
    if (source) return ambiguousSource();
    source = item;
  }
  if (source && !exactMiss) {
    const actual = sourceText(source.envelope);
    if (actual === undefined) exactMiss = "unavailable";
    else if (actual !== text && !matchesShellTranscript(source, actual, text)) exactMiss = "different_text";
    else if (registry.lookup(source.invocationId, { scope, jamId }).entry !== source) exactMiss = "superseded";
  }
  if (!source || exactMiss) {
    // 精确编号未能核实时，不能让多来源歧义回落到普通写入。已有同号调用也禁止按正文另认来源。
    if (ulidMatches > 1) return ambiguousSource("ulid");
    if (exactMiss) return { reason: exactMiss };
    // 异号重复循环保护优先于一切认领。
    if (otherTranscript && repeatsInTail(otherTranscript.envelope.result.stdout)
        && registry.lookup(otherTranscript.invocationId, { scope, jamId }).entry === otherTranscript)
      return {
        reason: "unverified_repeat",
        blocked: fileError("未写入内部转存文件。无法核对原调用编号，重复转发同一段长输出可能中止回复。请使用已有结果，必要时分段只读核对，不要重跑原命令。"),
      };
    if (!ulidMatch || registry.lookup(ulidMatch.invocationId, { scope, jamId }).entry !== ulidMatch)
      return { reason, ...(diffItem ? { sourceShape: classifySourceId(diffItem.invocationId, jamId) } : {}) };
    source = ulidMatch;
  }
  return { origin: {
    key: JSON.stringify([scope, jamId, source.invocationId]), generation: source.generation,
    ledgerKey: source.ledgerKey?.key, nonce: source.ledgerKey?.nonce, deliveryId: source.deliveryId,
  } };
}

// shapeClientResult 的桥接命令只在这些字段全部吻合时，才可能产生现场的固定尾注。
// 不裁剪、归一化或改写任一侧正文，实际缓存和读回的仍是完整转存文本。
const SHELL_SUCCESS_FOOTER = "\nCommand exited with code 0 in 0.0s.";
function matchesShellTranscript(item, stdout, text) {
  const result = item.envelope?.result;
  return Boolean(item.callId && result?.kind === "bash" && result.exitCode === 0
    && result.durationMs === 0 && result.timedOut === false && result.stderr === ""
    && typeof stdout === "string" && stdout.length > 0
    && text.length === stdout.length + SHELL_SUCCESS_FOOTER.length
    && text.endsWith(SHELL_SUCCESS_FOOTER) && text.startsWith(stdout));
}

// 仅覆盖已观察到的循环告警形态，倒序检查最后 512 个非空行，最多保留一组。
function repeatsInTail(stdout) {
  const block = [];
  let count = 0;
  for (let end = stdout.length; end > 0;) {
    const start = stdout.lastIndexOf("\n", end - 1) + 1;
    const line = stdout.slice(start, end).trim();
    end = start - 1;
    if (!line) continue;
    if (count < 8) block.push(line);
    else if (block[count % 8] !== line) return false;
    if (++count === 512) return true;
  }
  return false;
}

function superseded(registry, origin) {
  const current = registry.pending.get(origin.key) ?? registry.results.get(origin.key);
  if (current && current.generation !== origin.generation) return true;
  const disk = registry.ledger?.records.get(origin.ledgerKey);
  return disk && disk.nonce !== origin.nonce;
}

// begin 在本次占位时已刷新防重表。摘要仅能证明曾经转存，不能据此恢复正文。
function latestMarker(ledger, key, now) {
  if (!ledger) return;
  let marker;
  for (const item of ledger.records.values()) {
    if (item.outputKey === key && item.at > now - ledger.ttl) marker = item;
  }
  return marker;
}

function editOutput(file, params, budget) {
  const oldText = params.oldString ?? params.old_string ?? params.old_text ?? params.oldText;
  const newText = params.newString ?? params.new_string ?? params.new_text ?? params.newText ?? "";
  if (typeof oldText !== "string" || typeof newText !== "string" || !oldText || oldText === newText)
    return fileError("oldString must be non-empty and differ from newString");
  let replacements = 0;
  for (let at = file.text.indexOf(oldText); at >= 0; at = file.text.indexOf(oldText, at + oldText.length))
    ++replacements;
  if (!replacements) return fileError("The text was not found in the tool output");
  if (replacements > 1 && params.replaceAll !== true && params.replace_all !== true)
    return fileError("Found " + replacements + " occurrences; provide more context or replaceAll");
  if (file.bytes + replacements * (Buffer.byteLength(newText) - Buffer.byteLength(oldText)) > budget)
    return tooLarge();
  return { next: file.text.replaceAll(oldText, () => newText), replacements };
}

// 归属核对、读写与淘汰在同一同步段完成。只存不可变字符串，结算回调看到的已是新状态。
export class ToolOutputCache {
  files = new Map();
  missing = new Map();
  bytes = 0;

  constructor({ logger, outputHost, now = Date.now, outputMaxBytes = MAX_BYTES, outputMaxFiles = MAX_FILES, outputIdleMs = IDLE_MS, homeDir = os.homedir } = {}) {
    this.host = outputHost;
    this.logger = logger;
    this.now = now;
    this.maxBytes = outputMaxBytes;
    this.maxFiles = outputMaxFiles;
    this.idleMs = outputIdleMs;
    this.homeDir = homeDir;
  }

  drop(key, now) {
    const file = this.files.get(key);
    if (file) {
      this.bytes -= file.bytes;
      this.files.delete(key);
    }
    this.missing.set(key, now);
    if (this.missing.size > MAX_MISSING) this.missing.delete(this.missing.keys().next().value);
  }

  prune() {
    const now = this.now();
    for (const [key, at] of this.missing)
      if (now - at >= IDLE_MS) this.missing.delete(key);
    for (const [key, file] of this.files) {
      if (now - file.at < this.idleMs && this.files.size <= this.maxFiles && this.bytes <= this.maxBytes) break;
      this.drop(key, now);
    }
  }

  handle(registry, entry, handler, params, root, bridged) {
    if (!FILE_HANDLERS.has(handler)) return null;
    this.prune();
    params = params && typeof params === "object" ? params : {};
    const path = params.path ?? (bridged ? params.file_path : undefined);
    const target = outputPath(path, root, entry.jamId, this.homeDir);
    if (!target) return null;
    if (params.file_path !== undefined && params.file_path !== path)
      return fileError("内部转存文件的 path 与 file_path 不一致，本次操作未执行。");
    const key = sha(JSON.stringify(["tool-output", entry.scope, entry.jamId, target.call]));
    const writing = handler === "write" || handler === "file_write";
    const content = params.content;
    const now = this.now();
    const marker = latestMarker(registry.ledger, key, now);
    let file = this.files.get(key);
    if (file && (superseded(registry, file.origin) || (marker && marker.nonce !== file.nonce))) {
      this.drop(key, now);
      file = undefined;
    }
    const known = file || marker || this.missing.has(key);
    const baseSha = handler === "file_write" && typeof params.baseSha === "string" ? params.baseSha : null;
    const guardRepeat = !known && bridged && handler === "write" && target.indexed && !params.append;
    const check = !file && writing ? checkSource(registry, entry, target, content, guardRepeat) : {};
    const origin = file?.origin ?? check.origin;
    const matched = !check.blocked && Boolean(known || origin);
    this.trace(target, handler, content, bridged, matched, origin, check.reason, check.sourceShape);
    if (check.blocked) return check.blocked;
    if (!matched) return null;
    if (!origin) {
      if (handler === "file_read") return ok({ kind: "missing", isError: false });
      return fileError("not-found: 内部工具输出已过期或当前宿主不可用。请检查原调用状态，不要盲目原样重试。");
    }
    if (baseSha !== null && baseSha !== (file?.sha ?? null))
      return ok({ kind: "conflict", currentSha: file?.sha ?? null, isError: false });
    if (handler === "read" || handler === "file_read") {
      file.at = now;
      this.files.delete(key);
      this.files.set(key, file);
      return ok(handler === "read" ? readTextResult(path, file.text, params)
        : { kind: "read", path, content: { text: file.text }, sha: file.sha, isError: false });
    }

    const budget = Math.min(this.maxBytes, MAX_READ_BYTES);
    const change = handler === "edit" ? editOutput(file, params, budget) : { next: content };
    if (change.error) return change;
    const { next, replacements } = change;
    if (typeof next !== "string" || !next.isWellFormed() || params.append) {
      if (!file) this.drop(key, now);
      return fileError("内部工具输出需要完整的 UTF-8 文本");
    }
    const bytes = Buffer.byteLength(next);
    if (bytes > budget || this.maxFiles < 1 || this.idleMs <= 0) {
      if (!file) this.drop(key, now);
      return tooLarge();
    }
    const hash = sha(next);
    this.bytes += bytes - (file?.bytes ?? 0);
    this.files.delete(key);
    this.missing.delete(key);
    this.files.set(key, { text: next, bytes, sha: hash, at: now, nonce: entry.ledgerKey?.nonce, origin });
    this.prune();
    entry.outputKey = key;
    if (handler === "edit") return ok({ kind: "edit", path, replacements, isError: false });
    return ok(handler === "file_write" ? { kind: "written", sha: hash, bytes, isError: false }
      : { kind: "write", path, bytes, ...(bridged ? { sha256: hash } : {}), isError: false });
  }

  trace(target, handler, content, bridged, matched, origin, reason, sourceShape) {
    try {
      this.logger?.event?.("tool_output", {
        host: this.host, route: bridged ? "bridge" : "device", form: target.form, handler, matched,
        ...(target.indexed ? { indexed: true } : {}),
        bytes: typeof content === "string" ? Buffer.byteLength(content) : 0,
        ...(origin ? {} : { reason: reason ?? (matched ? "missing" : "unknown") }),
        ...(!origin && sourceShape ? { sourceShape } : {}),
        ...(Number.isSafeInteger(origin?.deliveryId) ? { call: origin.deliveryId } : {}),
      });
    } catch {} // 诊断失败不影响读写。
  }
}
