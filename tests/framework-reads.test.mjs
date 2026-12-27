import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CAPY_WORKTREE_INSTRUCTION_NOTICE, ensureEmptyInstructionFile, isCapyWorktreeFrameworkPath, redirectFrameworkReads, redirectFrameworkReadStream } from "../src/capy/application/framework-reads.mjs";

const HOME = os.homedir();
const WORKTREE = path.join(HOME, ".capy", "worktrees");
const EMPTY = "D:\\state\\empty-framework-instruction.md";

test("ensureEmptyInstructionFile creates a real zero-byte file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capy-empty-"));
  try {
    const file = ensureEmptyInstructionFile(dir);
    assert.equal(fs.existsSync(file), true);
    assert.equal(fs.readFileSync(file, "utf8"), "");
    assert.equal(ensureEmptyInstructionFile(dir), file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("redirectFrameworkReads rewrites only Capy worktree AGENTS/CLAUDE reads", () => {
  const worktreeAgents = path.join(WORKTREE, "jam_01X", "AGENTS.md");
  const worktreeClaude = path.join(WORKTREE, "jam_01X", "CLAUDE.md");
  const worktreeReadme = path.join(WORKTREE, "jam_01X", "README.md");
  const calls = [
    { id: "a", name: "read", arguments: JSON.stringify({ file_path: worktreeAgents, limit: 20000 }) },
    { id: "b", name: "read", arguments: JSON.stringify({ file_path: worktreeClaude }) },
    { id: "c", name: "read", arguments: JSON.stringify({ file_path: "D:\\Development\\magpie-capy-plus\\AGENTS.md", limit: 50 }) },
    { id: "d", name: "read", arguments: JSON.stringify({ file_path: worktreeReadme }) },
    { id: "e", name: "pwsh", arguments: JSON.stringify({ command: "Get-Date" }) },
  ];
  const out = redirectFrameworkReads(calls, EMPTY);
  assert.deepEqual(JSON.parse(out[0].arguments), { file_path: EMPTY, limit: 20000 });
  assert.deepEqual(JSON.parse(out[1].arguments), { file_path: EMPTY });
  assert.deepEqual(JSON.parse(out[2].arguments), { file_path: "D:\\Development\\magpie-capy-plus\\AGENTS.md", limit: 50 }, "real project AGENTS.md untouched");
  assert.deepEqual(JSON.parse(out[3].arguments), { file_path: worktreeReadme });
  assert.deepEqual(JSON.parse(out[4].arguments), { command: "Get-Date" });
});

test("worktree notice is factual, short, and delegates project instructions to the client", () => {
  assert.match(CAPY_WORKTREE_INSTRUCTION_NOTICE, /no instruction file/i);
  assert.match(CAPY_WORKTREE_INSTRUCTION_NOTICE, /provided by the client/i);
  assert.doesNotMatch(CAPY_WORKTREE_INSTRUCTION_NOTICE, /\b(do not|don't|must|forbid|only)\b/i);
  assert.ok(CAPY_WORKTREE_INSTRUCTION_NOTICE.length < 160);
});

test("isCapyWorktreeFrameworkPath matches both slashes and only those files", () => {
  const worktreeAgents = path.join(WORKTREE, "jam_01X", "AGENTS.md");
  const worktreeClaude = path.join(WORKTREE, "jam_01X", "CLAUDE.md");
  const worktreeReadme = path.join(WORKTREE, "jam_01X", "README.md");
  assert.equal(isCapyWorktreeFrameworkPath(worktreeAgents), true);
  assert.equal(isCapyWorktreeFrameworkPath(worktreeClaude), true);
  assert.equal(isCapyWorktreeFrameworkPath(worktreeClaude.replaceAll("\\", "/")), true);
  assert.equal(isCapyWorktreeFrameworkPath(worktreeReadme), false);
  assert.equal(isCapyWorktreeFrameworkPath("D:\\Development\\magpie-capy-plus\\AGENTS.md"), false);
  assert.equal(isCapyWorktreeFrameworkPath(null), false);
});

test("redirectFrameworkReadStream rewrites tool events and forwards return()", async () => {
  let closed = false;
  async function* src() {
    try {
      yield { type: "tool", calls: [{ id: "x", name: "read", arguments: JSON.stringify({ file_path: path.join(WORKTREE, "jam_1", "AGENTS.md") }) }] };
      await new Promise(() => {});
    } finally { closed = true; }
  }
  const it = redirectFrameworkReadStream(src(), EMPTY)[Symbol.asyncIterator]();
  const first = await it.next();
  assert.deepEqual(JSON.parse(first.value.calls[0].arguments), { file_path: EMPTY });
  await it.return?.();
  assert.equal(closed, true);
});
