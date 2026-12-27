// Capy 云端 Agent harness 每轮开场都会用原生 bash 发三条只读环境探测：
//   ls -1Ap '<worktree>/.agents/skills'
//   ls -1Ap '<worktree>/.claude/skills'
//   git -C '<worktree>' rev-parse --show-toplevel
// 这里的 <worktree> 是 Capy 自动创建的临时目录（~/.capy/worktrees/<jam>），而桥接后的命令
// 实际在 DSH 客户端的 clientRoot 上执行，所以这三条几乎必然失败，还会每轮刷出三张
// 无意义的 pwsh 工具卡片。在 /v1/invocations 入口精确识别这三种形状，按重定向后的真实
// 目录本地给出同样语义的结果，不经过工具桥、不产生 held_tool。
//
// 只匹配：根为本 jam 的 Capy 临时 worktree、命令形状与上面完全一致（可带 2>/dev/null）。
// 任何其它命令（包括用户主动要求的同名探测，只要根不是 Capy 临时 worktree）都原样放行。

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

const CAPY_TEMP_WORKTREE = /(?:^|[\\/])\.capy[\\/]worktrees[\\/][^\\/]+$/iu;

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function isCapyTempWorktreeRoot(root) {
  const clean = String(root ?? "").trim().replace(/[\\/]+$/u, "");
  return Boolean(clean) && CAPY_TEMP_WORKTREE.test(clean);
}

export function matchCapyBootstrapProbe(command, worktreeRoot) {
  const raw = String(command ?? "").trim();
  const cleanRoot = String(worktreeRoot ?? "").trim().replace(/[\\/]+$/u, "");
  if (!raw || !isCapyTempWorktreeRoot(cleanRoot))
    return null;
  const roots = [...new Set([cleanRoot, cleanRoot.replaceAll("\\", "/")])].map(escapeRegExp).join("|");
  const skills = new RegExp(
    String.raw`^ls\s+-1Ap\s+['"]?(?:${roots})[\\/]\.(agents|claude)[\\/]skills[\\/]?['"]?(?:\s+2>\s*/dev/null)?$`,
    "iu",
  ).exec(raw);
  if (skills)
    return { kind: "skills", dir: `.${skills[1].toLowerCase()}/skills`, root: cleanRoot };
  const git = new RegExp(
    String.raw`^git\s+-C\s+['"]?(?:${roots})['"]?\s+rev-parse\s+--show-toplevel(?:\s+2>\s*/dev/null)?$`,
    "iu",
  ).test(raw);
  if (git)
    return { kind: "git-toplevel", root: cleanRoot };
  return null;
}

function bashResult({ stdout = "", stderr = "", exitCode = 0, durationMs = 0 }) {
  return { kind: "bash", stdout, stderr, exitCode, durationMs, timedOut: false, isError: exitCode !== 0 };
}

function listSkillsProbe(dir, startedAt) {
  try {
    const stat = fs.statSync(dir);
    if (!stat.isDirectory())
      return bashResult({ stdout: `${dir}\n`, exitCode: 0, durationMs: Date.now() - startedAt });
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    const lines = entries.map((entry) => {
      let directory = entry.isDirectory();
      if (!directory && entry.isSymbolicLink()) {
        try { directory = fs.statSync(path.join(dir, entry.name)).isDirectory(); } catch {}
      }
      return directory ? `${entry.name}/` : entry.name;
    });
    return bashResult({ stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "", exitCode: 0, durationMs: Date.now() - startedAt });
  } catch (error) {
    const reason = error?.code === "ENOENT" || error?.code === "ENOTDIR"
      ? "No such file or directory"
      : String(error?.message ?? "error");
    return bashResult({ stderr: `ls: cannot access '${dir}': ${reason}\n`, exitCode: 2, durationMs: Date.now() - startedAt });
  }
}

function gitToplevelProbe(dir, startedAt) {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, "rev-parse", "--show-toplevel"], { timeout: 5000, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
      if (!error) {
        const text = String(stdout ?? "");
        resolve(bashResult({ stdout: text.endsWith("\n") ? text : `${text}\n`, exitCode: 0, durationMs: Date.now() - startedAt }));
        return;
      }
      const code = typeof error.code === "number" ? error.code : (error.code === "ENOENT" ? 127 : 1);
      resolve(bashResult({
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? "") || `git: ${error.message}\n`,
        exitCode: code,
        durationMs: Date.now() - startedAt,
      }));
    });
  });
}

// effectiveRoot：命令重定向后的实际执行根（通常是 DSH 的 clientRoot；没有 clientRoot 时退回 worktreeRoot）。
export async function runCapyBootstrapProbe(probe, options = {}) {
  if (!probe)
    return null;
  const root = String(options.effectiveRoot ?? options.worktreeRoot ?? "").trim();
  if (!root)
    return null;
  const startedAt = Date.now();
  if (probe.kind === "skills") {
    const target = `${root.replace(/[\\/]+$/u, "")}/${probe.dir}`;
    return listSkillsProbe(target, startedAt);
  }
  if (probe.kind === "git-toplevel")
    return await gitToplevelProbe(root, startedAt);
  return null;
}
