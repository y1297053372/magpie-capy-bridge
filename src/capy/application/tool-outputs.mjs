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
  const prefix = "~/.capy/tool-outputs/";
  if (!relative.startsWith(prefix)) {
    const home = normalizeHomePrefix(homeDir);
    const homeSuffix = "/.capy/tool-outputs/";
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
  const name = relative.slice(prefix.length);
  if (!name.endsWith(".log")) return null;
  const stem = name.slice(0, -4);
  if (ULID_INVOCATION_RE.test(stem)) return { call: stem, form, bareUlid: true };
  if (!stem.startsWith(jamId) || !/[:_]/u.test(stem[jamId.length])) return null;
  const call = stem.slice(jamId.length + 1);
  if (ULID_INVOCATION_RE.test(call) || /^call_[a-zA-Z0-9_-]{1,200}$/u.test(call)) return { call, form };
  // 序号是编号的一部分。不能去掉它，也不能把合法的 call_x_1 猜成 call_x:1。
  return /^call_[a-zA-Z0-9_-]{1,200}:(?:0|[1-9]\d{0,8})$/u.test(call) ? { call, form, indexed: true } : null;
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
const MAX_SPOOL_PREFIX_BYTES = 65_536;
const SHELL_SUCCESS_FOOTER = "\nCommand exited with code 0 in 0.0s.";

// JSON 来自工具或转存请求，深层嵌套也不使用 JS 调用栈，且不把键名当作输出。
function* stringLeaves(text) {
  if (!/^\s*[\[{]/u.test(text)) return;
  let root;
  try { root = JSON.parse(text); } catch { return; }
  const stack = [root];
  while (stack.length) {
    const value = stack.pop();
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      if (typeof child === "string") yield child;
      else if (child && typeof child === "object") stack.push(child);
    }
  }
}

function parseStructuredSpool(text) {
  const marker = "\n<text 1> at ";
  const start = text.slice(0, MAX_SPOOL_PREFIX_BYTES + marker.length).indexOf(marker);
  if (start < 0) return null;
  const prefix = text.slice(0, start);
  if (Buffer.byteLength(prefix) > MAX_SPOOL_PREFIX_BYTES) return null;
  const numbers = new Set();
  for (const leaf of stringLeaves(prefix)) {
    const match = /^<text (\d+)>$/u.exec(leaf);
    if (!match) continue;
    if (numbers.has(match[1])) return null;
    numbers.add(match[1]);
  }
  if (!numbers.size) return null;
  const sections = [];
  let offset = start;
  let bytes = 0;
  for (let k = 1; k <= numbers.size; k++) {
    if (!numbers.has(String(k)) || text[offset] !== "\n") return null;
    const end = text.indexOf("\n", offset + 1);
    if (end < 0) return null;
    const header = /^<text (\d+)> at ([^\r\n]{1,512}): (\d+) lines, (\d+) chars$/u.exec(text.slice(offset + 1, end));
    if (!header || header[1] !== String(k)) return null;
    // chars 按 UTF-16 码元计。正文内也可能含有形似下一段的标题。
    const chars = Number(header[4]);
    offset = end + 1 + chars;
    if (!chars || offset > text.length) return null;
    const body = text.slice(end + 1, offset);
    bytes += Buffer.byteLength(body);
    sections.push({ body });
  }
  return offset === text.length && bytes >= MIN_ULID_CONTENT_MATCH_BYTES ? sections : null;
}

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

function repeatedSource() {
  return {
    reason: "unverified_repeat",
    blocked: fileError("未写入内部转存文件。无法核对原调用编号，重复转发同一段长输出可能中止回复。请使用已有结果，必要时分段只读核对，不要重跑原命令。"),
  };
}

function originOf(item) {
  return {
    key: JSON.stringify([item.scope, item.jamId, item.invocationId]), generation: item.generation,
    ledgerKey: item.ledgerKey?.key, nonce: item.ledgerKey?.nonce, deliveryId: item.deliveryId,
  };
}

// 先核对完整原文。设备 ULID 和模型 call_* 分属不同编号空间，异号裸正文仍只认唯一的大输出 ULID。
function checkSource(cache, registry, entry, target, text, guardRepeat) {
  if (typeof text !== "string" || !text) return { reason: "empty" };
  const { scope, jamId } = entry;
  const { call } = target;
  const ids = new Set([call, jamId + ":" + call, jamId + "_" + call]);
  const exact = item => target.bareUlid ? item.invocationId === call : ids.has(item.invocationId) || item.callId === call;
  let exactMiss;
  for (const pending of registry.pending.values()) {
    if (pending.scope === scope && pending.jamId === jamId && exact(pending)) {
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
    if (!exact(item)) {
      if (target.bareUlid) continue;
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
    if (exactMiss && exactMiss !== "different_text") return { reason: exactMiss };
    if (target.bareUlid && !source) return { reason: "no_source" };
    // 异号重复循环保护优先于一切认领。
    if (!exactMiss && otherTranscript && repeatsInTail(otherTranscript.envelope.result.stdout)
        && registry.lookup(otherTranscript.invocationId, { scope, jamId }).entry === otherTranscript)
      return repeatedSource();
    if (!source && ulidMatch && registry.lookup(ulidMatch.invocationId, { scope, jamId }).entry === ulidMatch) {
      source = ulidMatch;
    } else {
      const sections = parseStructuredSpool(text);
      if (sections) {
        const checked = checkSections(cache, registry, entry, sections, source, target.bareUlid, guardRepeat);
        if (checked) return checked;
      }
      if (exactMiss) return { reason: exactMiss };
      return { reason, ...(diffItem ? { sourceShape: classifySourceId(diffItem.invocationId, jamId) } : {}) };
    }
  }
  const origin = originOf(source);
  const inherited = cache.readOrigins.get(source.envelope) ?? [];
  if (superseded(registry, inherited)) return { reason: "superseded" };
  return { origin, origins: [origin, ...inherited] };
}

// 一个正文只核对一次，同一原调用的多个 JSON 字段、缓存文件和回读不能算作多个独立来源。
function checkSections(cache, registry, { scope, jamId }, sections, exact, bareUlid, guardRepeat) {
  const bodies = new Map(sections.map(({ body }) => [body, {}]));
  const transcripts = new Map();
  for (const body of bodies.keys()) {
    if (body.endsWith(SHELL_SUCCESS_FOOTER)) transcripts.set(body.slice(0, -SHELL_SUCCESS_FOOTER.length), body);
  }
  function match(body, origins, preferred = false, repeat = false) {
    const candidate = bodies.get(body);
    if (candidate.preferred) return;
    if (preferred || !candidate.origins) {
      Object.assign(candidate, { origins, preferred, ambiguous: false, repeat });
    } else if (candidate.origins.length !== origins.length
        || origins.some((origin, index) => candidate.origins[index].key !== origin.key
          || candidate.origins[index].generation !== origin.generation)) {
      candidate.ambiguous = true;
    }
  }

  for (const item of registry.results.values()) {
    if (item.scope !== scope || item.jamId !== jamId || (bareUlid && item !== exact)) continue;
    const other = sourceText(item.envelope);
    if (typeof other !== "string" || !other) continue;
    const hits = new Set();
    if (bodies.has(other)) hits.add(other);
    const transcript = transcripts.get(other);
    if (transcript && matchesShellTranscript(item, other, transcript)) hits.add(transcript);
    // 只解析一次，无须在缓存中长期保留大 JSON 的副本。
    for (const leaf of stringLeaves(other))
      if (leaf.length >= 256 && bodies.has(leaf)) hits.add(leaf);
    if (!hits.size || registry.lookup(item.invocationId, { scope, jamId }).entry !== item) continue;
    const inherited = cache.readOrigins.get(item.envelope);
    if (inherited && superseded(registry, inherited)) continue;
    const origins = inherited && item !== exact ? inherited : [originOf(item), ...(inherited ?? [])];
    for (const body of hits)
      match(body, origins, item === exact, guardRepeat && item !== exact && body === transcript && repeatsInTail(other));
  }
  // 裸 ULID 的所有段都必须来自该编号自身。带 jam 的文件若已有同号调用，也须至少核实其中一段。
  const candidates = [...bodies.values()];
  if (exact && !candidates.some(candidate => candidate.preferred)) return null;
  if (!bareUlid) {
    const now = cache.now();
    for (const [key, file] of cache.files) {
      if (file.scope !== scope || file.jamId !== jamId || !bodies.has(file.text) || now - file.at >= cache.idleMs) continue;
      const marker = latestMarker(registry.ledger, key, now);
      if (!superseded(registry, file.origins) && (!marker || marker.nonce === file.nonce)) match(file.text, file.origins);
    }
  }
  if (candidates.some(candidate => candidate.ambiguous)) return ambiguousSource();
  if (candidates.some(candidate => candidate.repeat)) return repeatedSource();
  if (candidates.some(candidate => !candidate.origins)) return null;
  const verified = new Map();
  for (const candidate of candidates) {
    for (const origin of candidate.origins) verified.set(origin.key, origin);
  }
  const origins = [...verified.values()];
  if (superseded(registry, origins)) return { reason: "superseded" };
  return { origin: origins[0], origins };
}

// shapeClientResult 的桥接命令只在这些字段全部吻合时，才可能产生现场的固定尾注。
// 不裁剪、归一化或改写任一侧正文，实际缓存和读回的仍是完整转存文本。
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

function superseded(registry, origins) {
  return origins.some(origin => {
    const current = registry.pending.get(origin.key) ?? registry.results.get(origin.key);
    if (current && current.generation !== origin.generation) return true;
    const disk = registry.ledger?.records.get(origin.ledgerKey);
    return disk && disk.nonce !== origin.nonce;
  });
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
  readOrigins = new WeakMap();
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
    // 带 jam 的 ULID 可以按正文核验，不能借同名缓存绕过裸 ULID 的精确编号要求。
    const key = sha(JSON.stringify([target.bareUlid ? "tool-output-bare" : "tool-output", entry.scope, entry.jamId, target.call]));
    const writing = handler === "write" || handler === "file_write";
    const content = params.content;
    const now = this.now();
    const marker = latestMarker(registry.ledger, key, now);
    let file = this.files.get(key);
    if (file && (superseded(registry, file.origins) || (marker && marker.nonce !== file.nonce))) {
      this.drop(key, now);
      file = undefined;
    }
    const known = file || marker || this.missing.has(key);
    const baseSha = handler === "file_write" && typeof params.baseSha === "string" ? params.baseSha : null;
    const guardRepeat = !known && bridged && handler === "write" && target.indexed && !params.append;
    const check = !file && writing ? checkSource(this, registry, entry, target, content, guardRepeat) : {};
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
      const envelope = ok(handler === "read" ? readTextResult(path, file.text, params)
        : { kind: "read", path, content: { text: file.text }, sha: file.sha, isError: false });
      this.readOrigins.set(envelope, file.origins);
      return envelope;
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
    this.files.set(key, { text: next, bytes, sha: hash, at: now, nonce: entry.ledgerKey?.nonce,
      scope: entry.scope, jamId: entry.jamId, origin, origins: file?.origins ?? check.origins });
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
