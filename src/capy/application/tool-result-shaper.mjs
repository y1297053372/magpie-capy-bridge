import { createHash } from "node:crypto";
import { toolWaitText } from "../domain/errors.mjs";
import { READ_SHELL_FALLBACK_KIND, patchPaths, patchTextOf } from "./tool-mapping.mjs";

function sha256Of(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function shellExitMarker(text) {
  return String(text ?? "").replace(/\s*\[exit code: \d+\]\s*$/u, "");
}

function isMissingFileError(text) {
  return /\bENOENT\b|no such file|not found|cannot find|does not exist|missing/iu.test(String(text ?? ""));
}

export function ok(result) {
  return { status: "succeeded", result };
}

export function fail(code, message) {
  return { status: "failed", error: { code, message } };
}

export function failureResult(message) {
  return { kind: "failure", message: String(message ?? "工具执行失败"), isError: true };
}

// OpenAI 兼容客户端（如 DSH）回传 tool 结果时没有 isError 字段，只能从文本里推断：
// DSH pwsh 失败时附带 `[exit code: N]`，参数/文件错误以 `Error:` 开头。
export function inferToolError(content, explicit) {
  if (explicit === true)
    return true;
  const text = typeof content === "string" ? content : content == null ? "" : String(content);
  if (/\[exit code: [1-9]\d*\]\s*$/u.test(text))
    return true;
  return /^(?:[A-Za-z]*Error):\s/u.test(text.trimStart());
}

// 结构化退出码与错误标志优先，只有未声明状态时才根据工具正文推断。
export function toolErrorStatus(result) {
  const exitCode = Number(result?.exitCode);
  if (Number.isInteger(exitCode) && exitCode !== 0) return true;
  if (typeof result?.isError === "boolean") return result.isError;
}

export const DEFAULT_MCP_RESULT_MAX_CHARS = 120_000;
// 挂起中的工具被失败/关闭结算时统一附上：命令可能已在客户端本机继续执行，切勿盲目重跑。
export const UNRETURNED_TOOL_CAUTION = "工具可能仍在客户端运行，不要盲目原样重试。请先检查目标文件、输出文件或相关进程状态。";

export function toolTimeoutMessage(waitMs, label = "工具调用") {
  return `${label}等待超时，本地等待上限为 ${toolWaitText(waitMs)}。审批、执行或结果传输都可能耗时过长，迟到的结果无法再接收。`
    + UNRETURNED_TOOL_CAUTION
    + "若任务还在运行，请等待完成，不要直接重跑。下次可拆分长任务，或提前调大 MAGPIE_CAPY_TOOL_WAIT_MS（毫秒）。";
}

function splitsSurrogatePair(value, index) {
  const left = value.charCodeAt(index - 1);
  const right = value.charCodeAt(index);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

// 桥接回传给 Capy 云端的大段工具输出需要保留头尾、只截断中段，
// 避免单次大输出把 Capy 上下文灌满。
export function truncateToolText(text, maxChars = DEFAULT_MCP_RESULT_MAX_CHARS) {
  const value = String(text ?? "");
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0)
    return value;
  const budget = Math.max(200, Math.floor(limit));
  if (value.length <= budget)
    return value;
  let headEnd = Math.floor(budget * 0.7);
  let tailStart = value.length - (budget - headEnd);
  if (splitsSurrogatePair(value, headEnd)) headEnd--;
  if (splitsSurrogatePair(value, tailStart)) tailStart++;
  const omitted = tailStart - headEnd;
  return `${value.slice(0, headEnd)}\n...[CapyBridge 已省略中间 ${omitted} 字符输出；请缩小范围、分页或用命令过滤后重读]...\n${value.slice(tailStart)}`;
}

export function shapeImageResult(originalPath, result) {
  const img = Array.isArray(result?.images)
    ? result.images.find((item) => item && typeof item.data === "string" && item.data.trim().length > 0)
    : undefined;
  if (!img || (toolErrorStatus(result) ?? inferToolError(result?.content)))
    return failureResult(String(result?.content ?? "") || "读取图片失败");

  const mediaType = typeof img.mediaType === "string" && img.mediaType ? img.mediaType : "image/png";
  const ext = mediaType === "image/jpeg" ? ".jpg" : mediaType === "image/webp" ? ".webp" : mediaType === "image/gif" ? ".gif" : ".png";
  const base = (String(originalPath || "image").split(/[\\/]/u).pop() || "image").replace(/\.[^.]+$/u, "") || "image";
  // Capy 的 media 信封要求 bytes 为 base64 字符串。
  return { kind: "media", mediaKind: "image", name: `${base}${ext}`, mediaType, bytes: img.data, isError: false };
}

// 桥使用 (plan, result, maxMcpChars)。旧入口的 handler 和 options 在边界转换一次。
export function shapeClientResult(handler, params, content, isError = false, maxMcpChars = DEFAULT_MCP_RESULT_MAX_CHARS, options = {}) {
  if (handler && typeof handler === "object") {
    const plan = handler;
    if (plan.mediaMode === "image") return shapeImageResult(plan.originalPath, params);
    return shapeTextResult(plan, params?.content, params?.isError, content ?? DEFAULT_MCP_RESULT_MAX_CHARS);
  }
  const fallback = handler === READ_SHELL_FALLBACK_KIND;
  return shapeTextResult({
    handler: fallback ? (options?.originalHandler || "read") : handler, params,
    shellFallback: fallback || options?.shellFallback === true, targetName: params?.name,
  }, content, isError, maxMcpChars);
}

function shapeTextResult({ handler, params, shellFallback, targetName }, content, isError, maxMcpChars) {
  let text = typeof content === "string" ? content : content == null ? "" : String(content);
  const error = isError === true;
  const args = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  if (shellFallback && (handler === "read" || handler === "file_read")) {
    const clean = shellExitMarker(text);
    if (error)
      return isMissingFileError(clean)
        ? { kind: "missing", isError: false }
        : failureResult(clean || "读取文件失败");
    text = clean;
  }
  if (handler === "bash" || handler === "shell") {
    const exitMatch = /\[exit code: (\d+)\]\s*$/u.exec(text);
    const exitCode = error ? (exitMatch ? Number(exitMatch[1]) : 1) : 0;
    return {
      kind: "bash",
      stdout: text,
      stderr: error ? text : "",
      exitCode,
      durationMs: 0,
      timedOut: false,
      isError: error
    };
  }
  if (handler === "read") {
    return {
      kind: "read",
      content: text,
      offset: Number.isFinite(Number(args.offset)) && Number(args.offset) > 0 ? Number(args.offset) : 1,
      totalLines: text ? text.split(/\r?\n/u).length : 0,
      isError: error
    };
  }
  if (handler === "write") {
    if (error)
      return failureResult(text || "写入失败");
    const contentText = typeof args.content === "string" ? args.content : text;
    return {
      kind: "write",
      path: String(args.path ?? ""),
      bytes: Buffer.byteLength(contentText, "utf8"),
      sha256: sha256Of(contentText),
      isError: false
    };
  }
  if (handler === "edit") {
    if (error)
      return failureResult(text || "编辑失败");
    return {
      kind: "edit",
      path: String(args.path ?? ""),
      replacements: 1,
      isError: false
    };
  }
  if (handler === "apply_patch") {
    if (error)
      return failureResult(text || "补丁应用失败");
    const paths = patchPaths(patchTextOf(args));
    return {
      kind: "apply_patch",
      added: paths.added,
      modified: paths.modified,
      deleted: paths.deleted,
      moved: paths.moved,
      isError: false
    };
  }
  if (handler === "file_read") {
    if (error && isMissingFileError(text))
      return { kind: "missing", isError: false };
    return {
      kind: "read",
      path: String(args.path ?? args.file_path ?? args.filePath ?? ""),
      content: { text },
      // Shell 只回传分页文本，即使没有指定 limit 也无法确认已读到文件末尾。
      ...shellFallback ? {} : { sha: sha256Of(text) },
      isError: error
    };
  }
  if (handler === "file_write") {
    if (error)
      return failureResult(text || "写入失败");
    const contentText = typeof args.content === "string" ? args.content : text;
    return {
      kind: "written",
      sha: sha256Of(contentText),
      bytes: Buffer.byteLength(contentText, "utf8"),
      isError: false
    };
  }
  if (handler === "mcp_call") {
    let outText = truncateToolText(text, maxMcpChars);
    if (!error && /(?:__load_tools|^load_tools)$/u.test(String(targetName ?? "").trim()))
      outText += "\n\n（以上工具已加载到客户端会话。若你的工具列表尚未刷新，可直接用准确的工具名经 mcp_call 调用；下一次 mcp_sync 也会同步最新工具列表。）";
    return {
      kind: "result",
      content: [{ type: "text", text: outText }],
      isError: error
    };
  }
  return failureResult(text || "工具执行失败");
}
