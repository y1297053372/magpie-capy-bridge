import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPathInside, normalizePathForMatch } from "../../domain/workspace.mjs";
import { redact } from "../../observability/redact.mjs";
import { MAX_READ_BYTES, readTextResult } from "../../application/tool-outputs.mjs";
import { refusalFor } from "./machine-capability.mjs";
import { confine } from "./machine-path.mjs";

const BASH_OUTPUT_LIMIT = 4 * 1024 * 1024;
const AUDIT_COMMAND_LIMIT = 200;

export function ok(result) {
  return { status: "succeeded", result };
}
export function fail(code, message) {
  return { status: "failed", error: { code, message } };
}
function fileFailure(error) {
  const code = error?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ENOENT")
    return fail("MachineServer.FileError", `not-found: ${message}`);
  if (code === "EISDIR")
    return fail("MachineServer.FileError", `is-directory: ${message}`);
  if (code === "EACCES" || code === "EPERM")
    return fail("MachineServer.FileError", `permission-denied: ${message}`);
  return fail("MachineServer.FileError", `other: ${message}`);
}
export function contextOf(value) {
  if (typeof value === "string") {
    const base = path.resolve(value);
    return { base, root: base };
  }
  const base = path.resolve(value.base);
  const root = path.resolve(value.root || value.base);
  return { ...value, base, root };
}
export function sha256OfText(text) {
  return createHash("sha256").update(text).digest("hex");
}
function sha256OfFile(file) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    for (;; ) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0)
        break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}
const BASH_ENV_ALLOW = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "USERNAME",
  "USERPROFILE",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SystemRoot",
  "SystemDrive",
  "WINDIR",
  "ComSpec",
  "PATHEXT",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS"
];
const BASH_ENV_DENY = /(?:key|token|secret|password|passwd|credential|auth|cookie|capy|magpie|proxy|api)/iu;
export function bashEnv(source) {
  const env = {};
  for (const name of BASH_ENV_ALLOW) {
    const value = source[name];
    if (typeof value === "string" && value && !BASH_ENV_DENY.test(name))
      env[name] = value;
  }
  return {
    ...env,
    PS1: "",
    NO_COLOR: "1",
    TERM: "dumb",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PAGER: "cat",
    GIT_PAGER: "cat",
    GH_PAGER: "cat",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0"
  };
}
function summarizeCommand(command) {
  const text = redact(command.replace(/\s+/gu, " ").trim());
  return text.length > AUDIT_COMMAND_LIMIT ? `${text.slice(0, AUDIT_COMMAND_LIMIT)}…` : text;
}
function killProcessGroup(child, detached) {
  const pid = child.pid;
  if (detached && typeof pid === "number") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
  if (process.platform === "win32" && pid) {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).unref();
    } catch {}
  }
}
async function runBash(params, ctx) {
  const command = String(params.command ?? "");
  if (!command.trim())
    return fail("MachineServer.Bash", "bash command is empty");
  const timeoutSeconds = Math.max(1, Math.min(600, Number(params.timeoutSeconds) || 120));
  const runCwd = path.resolve(ctx.root || ctx.base);
  try {
    fs.mkdirSync(runCwd, { recursive: true, mode: 448 });
  } catch {}
  const shell = String(ctx.shell ?? process.env.MAGPIE_CAPY_BASH ?? "").trim() || "bash";
  const env = bashEnv(ctx.env ?? process.env);
  const startedAt = (ctx.now ?? Date.now)();
  const detached = process.platform !== "win32";
  return await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let child;
    try {
      child = spawn(shell, ["-c", command], { cwd: runCwd, env, windowsHide: true, detached });
    } catch (error) {
      resolve(fail("MachineServer.Bash", `Failed to start bash: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const append = (current, chunk) => {
      if (current.length >= BASH_OUTPUT_LIMIT)
        return current;
      return current + chunk.toString("utf8").slice(0, BASH_OUTPUT_LIMIT - current.length);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, detached);
    }, timeoutSeconds * 1000);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (error) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      resolve(fail("MachineServer.Bash", `Failed to start bash: ${error.message}`));
    });
    child.on("close", (code) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      const exitCode = typeof code === "number" ? code : -1;
      const durationMs = (ctx.now ?? Date.now)() - startedAt;
      try {
        ctx.audit?.({
          handler: "bash",
          command: summarizeCommand(command),
          durationMs,
          exitCode
        });
      } catch {}
      resolve(ok({
        kind: "bash",
        stdout,
        stderr,
        exitCode,
        durationMs,
        timedOut,
        isError: timedOut || exitCode !== 0,
        ...timedOut ? { landingNote: "Command timed out and was stopped." } : {}
      }));
    });
  });
}
function confineOrRefuse(root, raw, options = {}) {
  const confined = confine(root, raw, {
    ...options.mustExist ? { mustExist: true } : {},
    ...options.denySymlinkTarget ? { denySymlinkTarget: true } : {}
  });
  if (confined.ok)
    return { ok: true, real: confined.real };
  const code = confined.reason === "not found" ? "MachineServer.FileError" : "MachineServer.Refused";
  return fail(code, confined.reason);
}
export function writeFileSafely(file, content) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.capy-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 384 });
  try {
    try {
      if (fs.lstatSync(file).isSymbolicLink()) {
        throw Object.assign(new Error("refusing to write through symlink"), { code: "ELOOP" });
      }
    } catch (error) {
      if (error?.code === "ENOENT") {} else {
        throw error;
      }
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw error;
  }
}
function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}
export function machineRefusal(handler, ctx) {
  if (handler !== "worktree_ensure" && handler !== "worktree_list") {
    const blocked = ctx.nativeToolGuard?.reasonOf?.(ctx.jamId);
    if (blocked)
      return fail("MachineServer.Unavailable", blocked);
  }
  const capability = ctx.capability ?? "files";
  const refusal = refusalFor(handler, capability);
  return refusal ? fail("MachineServer.Unavailable", refusal) : null;
}
export async function machineResult(handler, params, context) {
  const ctx = contextOf(context);
  return machineRefusal(handler, ctx) ?? runMachineTool(handler, params, ctx);
}
// 隧道在权限检查和内存输出处理之后调用此函数。独立调用请用 machineResult。
export async function runMachineTool(handler, params, ctx) {
  if (handler === "worktree_ensure") {
    const linkedRoots = (ctx.linkedRoots ?? (ctx.linkedRoot ? [ctx.linkedRoot] : []))
      .filter((root) => typeof root === "string" && root.trim())
      .map((root) => path.resolve(root));
    if (linkedRoots.length > 0) {
      const requested = String(params.root ?? "").trim();
      let chosen = "";
      if (requested) {
        const abs = path.resolve(requested);
        const absKey = normalizePathForMatch(abs);
        chosen = linkedRoots.find((root) => normalizePathForMatch(root) === absKey) ?? "";
        if (!chosen && !isPathInside(ctx.base, abs))
          chosen = linkedRoots.find((root) => isPathInside(root, abs)) ?? "";
      }
      if (!chosen && !requested) {
        const boundKey = ctx.root ? normalizePathForMatch(ctx.root) : "";
        chosen = linkedRoots.find((root) => normalizePathForMatch(root) === boundKey) ?? "";
        if (!chosen && linkedRoots.length === 1)
          chosen = linkedRoots[0];
      }
      if (chosen) {
        let created = false;
        if (!fs.existsSync(chosen)) {
          try {
            fs.mkdirSync(chosen, { recursive: true, mode: 448 });
            created = true;
          } catch (error) {
            return fileFailure(error);
          }
        }
        return ok({ root: chosen, created, checkouts: [] });
      }
    }
    const requested = String(params.root ?? "");
    let root = "";
    let created = false;
    if (requested) {
      const confined = confineOrRefuse(ctx.base, requested);
      if ("status" in confined)
        return confined;
      root = confined.real;
      created = !fs.existsSync(root);
      try {
        fs.mkdirSync(root, { recursive: true, mode: 448 });
      } catch (error) {
        return fileFailure(error);
      }
    }
    return ok({ root, created, checkouts: [] });
  }
  if (handler === "worktree_list") {
    const entries = [];
    try {
      for (const item of fs.readdirSync(ctx.base, { withFileTypes: true })) {
        if (!item.isDirectory())
          continue;
        entries.push({ name: item.name, path: path.join(ctx.base, item.name) });
      }
    } catch (error) {
      return fileFailure(error);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return ok({ kind: "worktree_list", entries });
  }
  if (handler === "bash")
    return await runBash(params, ctx);
  if (handler === "read") {
    const confined = confineOrRefuse(ctx.root, params.path);
    if ("status" in confined)
      return confined;
    try {
      const stat = fs.statSync(confined.real);
      if (stat.isDirectory())
        return fail("MachineServer.FileError", `is-directory: ${confined.real}`);
      if (stat.size > MAX_READ_BYTES) {
        return ok({ kind: "too-large", sizeBytes: stat.size, bytes: stat.size, isError: true });
      }
      const text = fs.readFileSync(confined.real, "utf8");
      return ok(readTextResult(confined.real, text, params));
    } catch (error) {
      return fileFailure(error);
    }
  }
  if (handler === "write") {
    const confined = confineOrRefuse(ctx.root, params.path, { denySymlinkTarget: true });
    if ("status" in confined)
      return confined;
    try {
      const content = String(params.content ?? "");
      fs.mkdirSync(path.dirname(confined.real), { recursive: true, mode: 448 });
      writeFileSafely(confined.real, content);
      return ok({ kind: "write", path: confined.real, bytes: Buffer.byteLength(content), isError: false });
    } catch (error) {
      return fileFailure(error);
    }
  }
  if (handler === "edit") {
    const confined = confineOrRefuse(ctx.root, params.path, { mustExist: true, denySymlinkTarget: true });
    if ("status" in confined)
      return confined;
    try {
      const oldString = String(params.oldString ?? "");
      const newString = String(params.newString ?? "");
      if (!oldString || oldString === newString) {
        return fail("MachineServer.FileError", "oldString must be non-empty and differ from newString");
      }
      const size = sizeOf(confined.real) ?? 0;
      if (size > MAX_READ_BYTES)
        return fail("MachineServer.FileError", `file too large: ${size} bytes`);
      const text = fs.readFileSync(confined.real, "utf8");
      const count = text.split(oldString).length - 1;
      if (count === 0)
        return fail("MachineServer.FileError", `The text was not found in ${String(params.path)}`);
      if (count > 1 && params.replaceAll !== true) {
        return fail("MachineServer.FileError", `Found ${count} occurrences; provide more context or replaceAll`);
      }
      const next = text.split(oldString).join(newString);
      writeFileSafely(confined.real, next);
      return ok({ kind: "edit", path: confined.real, replacements: count, isError: false });
    } catch (error) {
      return fileFailure(error);
    }
  }
  if (handler === "file_read") {
    const confined = confineOrRefuse(ctx.root, params.path);
    if ("status" in confined)
      return confined;
    if (!fs.existsSync(confined.real))
      return ok({ kind: "missing", isError: false });
    try {
      const stat = fs.statSync(confined.real);
      if (stat.isDirectory())
        return fail("MachineServer.FileError", `is-directory: ${confined.real}`);
      if (stat.size > MAX_READ_BYTES) {
        return ok({ kind: "too-large", sizeBytes: stat.size, bytes: stat.size, isError: true });
      }
      const text = fs.readFileSync(confined.real, "utf8");
      return ok({ kind: "read", path: confined.real, content: { text }, sha: sha256OfText(text), isError: false });
    } catch (error) {
      return fileFailure(error);
    }
  }
  if (handler === "file_write") {
    const confined = confineOrRefuse(ctx.root, params.path, { denySymlinkTarget: true });
    if ("status" in confined)
      return confined;
    try {
      const content = String(params.content ?? "");
      const size = sizeOf(confined.real) ?? 0;
      if (size > MAX_READ_BYTES)
        return fail("MachineServer.FileError", `file too large: ${size} bytes`);
      const currentSha = fs.existsSync(confined.real) ? sha256OfFile(confined.real) : null;
      const baseSha = typeof params.baseSha === "string" ? params.baseSha : null;
      if (baseSha !== null && currentSha !== baseSha) {
        return ok({ kind: "conflict", currentSha, isError: false });
      }
      fs.mkdirSync(path.dirname(confined.real), { recursive: true, mode: 448 });
      writeFileSafely(confined.real, content);
      return ok({ kind: "written", sha: sha256OfText(content), bytes: Buffer.byteLength(content), isError: false });
    } catch (error) {
      return fileFailure(error);
    }
  }
  return fail("MachineServer.Unavailable", `无头设备未实现 ${handler || "unknown"}；浏览器/computer 等工具不会执行。`);
}
