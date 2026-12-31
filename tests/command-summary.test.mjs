// tests/command-summary.test.mjs —— pwsh description 摘要合成、co-author guard 剥离与 ToolBridgeHub 选项
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildClientCall,
  parseClientTools,
  stripCapyCoAuthorGuard,
  summarizeShellCommand,
  ToolBridgeHub,
} from "../src/capy/application/tool-bridge.mjs";

const worktreeRoot = "C:\\Users\\u\\.capy\\worktrees\\jam_01MAV21E9K4WRVX43ETTE9QK7H";
const clientRoot = "D:\\Development\\DSH";
const guard = [
  '__capy_co_author="$HOME/.capy/guard/co-author-7caa0bfe77f8"',
  '[ -x "$__capy_co_author/git" ] || { mkdir -p "$__capy_co_author"; }',
  "cat >\"$__capy_co_author/git\" <<'__CAPY_CO_AUTHOR_SHIM__'",
  "#!/usr/bin/env bash",
  "__CAPY_CO_AUTHOR_SHIM__",
  "export CAPY_GIT_CO_AUTHOR='capy-ai[bot] <230910855+capy-ai[bot]@users.noreply.github.com>'",
  "unset __capy_co_author",
].join("\n");

const pwshTool = parseClientTools([{
  type: "function",
  function: {
    name: "pwsh",
    description: "Execute a PowerShell command (pwsh -Command) and return its stdout/stderr.",
    parameters: {
      type: "object",
      properties: { description: { type: "string" }, command: { type: "string" }, workdir: { type: "string" }, timeoutMs: { type: "number" } },
      required: ["description", "command"],
    },
  },
}])[0];

test("summarizeShellCommand：跳过 Capy co-author guard，取真实命令", () => {
  const raw = `${guard}\ngh search repos pirten --limit 30 --json fullName,description`;
  assert.equal(summarizeShellCommand(raw), "gh search repos pirten --limit 30 --json fullName,description");
  assert.ok(!summarizeShellCommand(raw).includes("__capy_co_author"));
});

test("summarizeShellCommand：无 guard 时取首个非空行并压缩空白；空输入返回空串", () => {
  assert.equal(summarizeShellCommand("\n\n  ls   -1Ap   .  \nsecond line"), "ls -1Ap .");
  assert.equal(summarizeShellCommand(""), "");
  assert.equal(summarizeShellCommand(null), "");
});

test("summarizeShellCommand：超长用省略号截断，不切断代理对", () => {
  const out = summarizeShellCommand(`echo ${"a".repeat(200)}`);
  assert.ok(out.endsWith("…"));
  assert.equal(Array.from(out).length, 121);
  const emojiOut = summarizeShellCommand(`echo ${"😀".repeat(200)}`);
  assert.ok(emojiOut.endsWith("…"));
  assert.ok(!/[\uD800-\uDFFF]$/u.test(emojiOut), "截断后不能留下孤立代理项");
});

test("stripCapyCoAuthorGuard：只剥离固定起止标记的 guard；畸形/非 guard 原样返回", () => {
  assert.equal(stripCapyCoAuthorGuard(`${guard}\n\necho hi`), "echo hi");
  const noEnd = '__capy_co_author="$HOME/.capy/guard/co-author-x"\necho hi';
  assert.equal(stripCapyCoAuthorGuard(noEnd), noEnd);
  const normal = "echo hi\nunset __capy_co_author\n";
  assert.equal(stripCapyCoAuthorGuard(normal), normal);
});

test("buildClientCall：description 使用重定向后的真实命令，不显示 guard 或 Capy worktree 路径", () => {
  const probe = `ls -1Ap '${worktreeRoot}/.agents/skills'`;
  const probeArgs = JSON.parse(buildClientCall("bash", { command: probe }, pwshTool, { root: clientRoot, worktreeRoot, kind: "run" }).call.arguments);
  assert.equal(probeArgs.description, "ls -1Ap 'D:\\Development\\DSH/.agents/skills'");
  assert.ok(!probeArgs.description.includes(".capy\\worktrees"));

  const guarded = JSON.parse(buildClientCall("bash", { command: `${guard}\ngh repo view Hal-Wang17/magpie-pirten --json stargazerCount` }, pwshTool, { root: clientRoot, worktreeRoot: clientRoot, kind: "run" }).call.arguments);
  assert.equal(guarded.description, "gh repo view Hal-Wang17/magpie-pirten --json stargazerCount");
  assert.ok(guarded.command.includes("__capy_co_author"), "默认不剥离 guard 执行");
});

test("buildClientCall：显式 description 仍优先于摘要", () => {
  const args = JSON.parse(buildClientCall("bash", { command: `${guard}\necho hi`, description: "Print greeting" }, pwshTool, { root: clientRoot, worktreeRoot: clientRoot, kind: "run" }).call.arguments);
  assert.equal(args.description, "Print greeting");
});

test("buildClientCall：stripCoAuthorGuard=true 时剥离 guard 后再包装", () => {
  const raw = `${guard}\necho hi`;
  const on = JSON.parse(buildClientCall("bash", { command: raw }, pwshTool, { root: clientRoot, worktreeRoot: clientRoot, kind: "run", stripCoAuthorGuard: true }).call.arguments);
  assert.ok(!on.command.includes("__capy_co_author"), "剥离后命令里不应再有 guard");
  assert.match(on.command, /-c 'echo hi'/, "剥离后只包装真实命令");
  assert.equal(on.description, "echo hi");
});

test("ToolBridgeHub：stripCoAuthorGuard 选项随 hold 传入 buildClientCall（默认关闭）", () => {
  const makeHub = (stripCoAuthorGuard) => {
    const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000, stripCoAuthorGuard });
    hub.register("jam_strip", { clientTools: [pwshTool], clientRoot });
    return hub;
  };
  const offHub = makeHub(undefined);
  offHub.hold("jam_strip", { invocationId: "inv_off", handler: "bash", params: { command: `${guard}\necho hi` }, respond: () => {} });
  const { command: offCmd, description } = JSON.parse(offHub.flushHeld("jam_strip")[0].arguments);
  assert.equal(description, "echo hi");
  assert.ok(offCmd.includes("__capy_co_author"), "默认保留 guard");

  const onHub = makeHub(true);
  onHub.hold("jam_strip", { invocationId: "inv_on", handler: "bash", params: { command: `${guard}\necho hi` }, respond: () => {} });
  const onCmd = JSON.parse(onHub.flushHeld("jam_strip")[0].arguments).command;
  assert.ok(!onCmd.includes("__capy_co_author"), "开启后剥离 guard");
  assert.match(onCmd, /-c 'echo hi'/);
});
