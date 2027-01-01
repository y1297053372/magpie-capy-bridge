// 把 Capy 无头设备临时 worktree 里的框架指令文件读取，改写到插件维护的空文件。
// 这样客户端照常执行 read 并正常返回空内容，不会报 not found，也不会让模型反复试探。
// 只匹配 Capy 自己的临时 worktree 路径，不误伤用户主动要求读取的真实项目 AGENTS.md/CLAUDE.md。

import fs from "node:fs";
import path from "node:path";

const WORKTREE_FRAMEWORK_FILE = /[\\/]\.capy[\\/]worktrees[\\/][^\\/]+[\\/](AGENTS|CLAUDE)\.md$/i;
// Capy 临时 worktree 里没有工作区指令文件；真实项目指令由 DSH 通过 SYSTEM 块派发。
// 纯事实陈述，不含行为规则，避免与 DSH 注入的 AGENTS.md 冲突或压制模型能力。
export const CAPY_WORKTREE_INSTRUCTION_NOTICE = "This Capy worktree has no instruction file; project instructions are provided by the client in the conversation.";

export function isCapyWorktreeFrameworkPath(filePath) {
  return typeof filePath === "string" && WORKTREE_FRAMEWORK_FILE.test(filePath);
}

export function emptyInstructionFilePath(stateDir) {
  return path.join(stateDir, "empty-framework-instruction.md");
}

export function ensureEmptyInstructionFile(stateDir) {
  const file = emptyInstructionFilePath(stateDir);
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    if (!fs.existsSync(file))
      fs.writeFileSync(file, "", "utf8");
  } catch {}
  return file;
}

function parseArgs(text) {
  if (typeof text !== "string")
    return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function redirectFrameworkReads(calls, emptyFile) {
  if (!emptyFile || !Array.isArray(calls))
    return calls;
  return calls.map((call) => {
    if (!call || typeof call !== "object" || call.name !== "read")
      return call;
    const args = parseArgs(call.arguments);
    const filePath = args?.file_path ?? args?.path;
    if (typeof filePath !== "string" || !WORKTREE_FRAMEWORK_FILE.test(filePath))
      return call;
    const usePathKey = Object.prototype.hasOwnProperty.call(args, "path")
      && !Object.prototype.hasOwnProperty.call(args, "file_path");
    const rewritten = { ...args, [usePathKey ? "path" : "file_path"]: emptyFile };
    if (usePathKey) delete rewritten.file_path;
    return { ...call, arguments: JSON.stringify(rewritten) };
  });
}

export async function* redirectFrameworkReadStream(events, emptyFile) {
  if (!emptyFile) {
    yield* events;
    return;
  }
  const iterator = events?.[Symbol.asyncIterator]?.();
  if (!iterator) {
    yield* events;
    return;
  }
  try {
    for (;; ) {
      const step = await iterator.next();
      if (step.done)
        return;
      const ev = step.value;
      if (ev?.type === "tool" && Array.isArray(ev.calls)) {
        yield { ...ev, calls: redirectFrameworkReads(ev.calls, emptyFile) };
        continue;
      }
      yield ev;
    }
  } finally {
    try { await iterator.return?.(undefined); } catch {}
  }
}
