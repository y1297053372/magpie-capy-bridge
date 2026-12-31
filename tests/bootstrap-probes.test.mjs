// tests/bootstrap-probes.test.mjs —— Capy 每轮开场的三条只读环境探测：精确匹配 + 本地短路 + 设备隧道不产生 held_tool
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  isCapyTempWorktreeRoot,
  matchCapyBootstrapProbe,
  runCapyBootstrapProbe,
} from "../src/capy/application/bootstrap-probes.mjs";
import { parseClientTools, ToolBridgeHub } from "../src/capy/application/tool-bridge.mjs";
import { HeadlessDevice } from "../src/capy/adapters/capy/device-tunnel.mjs";

const W = "C:\\Users\\u\\.capy\\worktrees\\jam_01MAV21E9K4WRVX43ETTE9QK7H";

test("isCapyTempWorktreeRoot 只认 .capy/worktrees/<jam> 目录", () => {
  assert.equal(isCapyTempWorktreeRoot(W), true);
  assert.equal(isCapyTempWorktreeRoot(W.replaceAll("\\", "/")), true);
  assert.equal(isCapyTempWorktreeRoot(`${W}\\`), true);
  assert.equal(isCapyTempWorktreeRoot("D:\\Development\\DSH"), false);
  assert.equal(isCapyTempWorktreeRoot("C:\\Users\\u\\.capy\\worktrees"), false);
  assert.equal(isCapyTempWorktreeRoot(""), false);
});

test("matchCapyBootstrapProbe：匹配三种探测形状（两种斜杠、末尾斜杠、2>/dev/null）", () => {
  assert.deepEqual(matchCapyBootstrapProbe(`ls -1Ap '${W}/.agents/skills'`, W), { kind: "skills", dir: ".agents/skills", root: W });
  assert.deepEqual(matchCapyBootstrapProbe(`ls -1Ap '${W}/.claude/skills'`, W), { kind: "skills", dir: ".claude/skills", root: W });
  assert.deepEqual(matchCapyBootstrapProbe(`ls -1Ap '${W.replaceAll("\\", "/")}/.agents/skills/'`, W), { kind: "skills", dir: ".agents/skills", root: W });
  assert.deepEqual(matchCapyBootstrapProbe(`ls -1Ap '${W}/.claude/skills' 2>/dev/null`, W), { kind: "skills", dir: ".claude/skills", root: W });
  assert.deepEqual(matchCapyBootstrapProbe(`git -C '${W}' rev-parse --show-toplevel`, W), { kind: "git-toplevel", root: W });
  assert.deepEqual(matchCapyBootstrapProbe(`git -C '${W.replaceAll("\\", "/")}' rev-parse --show-toplevel 2>/dev/null`, W), { kind: "git-toplevel", root: W });
  assert.deepEqual(
    matchCapyBootstrapProbe(`git -C '${W}' ls-files -z --cached --others --exclude-standard -- ':(glob)**/AGENTS.md'`, W),
    { kind: "git-ls-files-agents", root: W },
  );
  assert.deepEqual(
    matchCapyBootstrapProbe(`git -C '${W.replaceAll("\\", "/")}' ls-files -z --cached --others --exclude-standard -- '.cursor/rules/*' '.capy/rules/*' 2>/dev/null`, W),
    { kind: "git-ls-files-rules", root: W },
  );
  assert.deepEqual(
    matchCapyBootstrapProbe(`git -C 'F:/project/demo' ls-files -z --cached --others --exclude-standard -- ':(glob)**/AGENTS.md'`, W, "F:\\project\\demo"),
    { kind: "git-ls-files-agents", root: W },
  );
  assert.deepEqual(
    matchCapyBootstrapProbe(`git -C 'F:/project/demo' ls-files -z --cached --others --exclude-standard -- '.cursor/rules/*' '.capy/rules/*'`, W, "F:\\project\\demo"),
    { kind: "git-ls-files-rules", root: W },
  );
});

test("matchCapyBootstrapProbe：非 Capy 临时根、其它 worktree、复合命令一律放行", () => {
  const W2 = "C:\\Users\\u\\.capy\\worktrees\\jam_OTHER";
  assert.equal(matchCapyBootstrapProbe(`ls -1Ap '${W}/.agents/skills'`, "D:\\Development\\DSH"), null, "用户自己的目录不短路");
  assert.equal(matchCapyBootstrapProbe(`ls -1Ap '${W}/.agents/skills'`, W2), null, "别的 jam 不短路");
  assert.equal(matchCapyBootstrapProbe(`ls -1Ap 'D:\\Development\\DSH/.agents/skills'`, W), null, "命令里不是该 jam 的根不短路");
  assert.equal(matchCapyBootstrapProbe(`ls -1Ap '${W}/.agents/skills' && rm -rf /tmp/x`, W), null);
  assert.equal(matchCapyBootstrapProbe(`echo hi && ${`ls -1Ap '${W}/.agents/skills'`}`, W), null);
  assert.equal(matchCapyBootstrapProbe(`ls -la '${W}/.agents/skills'`, W), null);
  assert.equal(matchCapyBootstrapProbe(`git -C '${W}' ls-files -z --cached --others --exclude-standard -- '*.secret'`, W), null);
  assert.equal(matchCapyBootstrapProbe(`git -C '${W}' ls-files -z --cached --others --exclude-standard -- ':(glob)**/AGENTS.md' && echo hi`, W), null);
  assert.equal(matchCapyBootstrapProbe("echo hi", W), null);
  assert.equal(matchCapyBootstrapProbe(null, W), null);
});

test("runCapyBootstrapProbe：技能目录按重定向后的根真实列目录（dirs 带 /）", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "capy-skill-"));
  try {
    mkdirSync(path.join(base, ".agents", "skills", "alpha"), { recursive: true });
    writeFileSync(path.join(base, ".agents", "skills", "alpha", "SKILL.md"), "# alpha\n");
    writeFileSync(path.join(base, ".agents", "skills", "beta.txt"), "x");
    const out = await runCapyBootstrapProbe({ kind: "skills", dir: ".agents/skills" }, { effectiveRoot: base });
    assert.equal(out.kind, "bash");
    assert.equal(out.exitCode, 0);
    assert.equal(out.isError, false);
    assert.equal(out.stdout, "alpha/\nbeta.txt\n");

    const missing = await runCapyBootstrapProbe({ kind: "skills", dir: ".claude/skills" }, { effectiveRoot: base });
    assert.equal(missing.exitCode, 2);
    assert.equal(missing.isError, true);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /No such file or directory/);
    assert.match(missing.stderr, /\.claude\/skills/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("runCapyBootstrapProbe：git rev-parse 在非仓库目录返回 128，在仓库返回 toplevel", async (t) => {
  const base = mkdtempSync(path.join(tmpdir(), "capy-git-"));
  try {
    const notRepo = await runCapyBootstrapProbe({ kind: "git-toplevel" }, { effectiveRoot: base });
    assert.equal(notRepo.kind, "bash");
    assert.equal(notRepo.isError, true);
    assert.notEqual(notRepo.exitCode, 0);
    assert.ok(notRepo.stderr.length > 0);
    try {
      execFileSync("git", ["init", "-q", base], { stdio: "ignore" });
    } catch {
      t.skip("本机没有 git，跳过正例");
      return;
    }
    const repo = await runCapyBootstrapProbe({ kind: "git-toplevel" }, { effectiveRoot: base });
    assert.equal(repo.exitCode, 0);
    assert.equal(repo.isError, false);
    assert.equal(repo.stdout.trim().toLowerCase().replaceAll("\\", "/"), base.toLowerCase().replaceAll("\\", "/"));

    writeFileSync(path.join(base, "AGENTS.md"), "# rules\n");
    mkdirSync(path.join(base, ".cursor", "rules"), { recursive: true });
    writeFileSync(path.join(base, ".cursor", "rules", "demo.mdc"), "# demo\n");
    const agentsOut = await runCapyBootstrapProbe({ kind: "git-ls-files-agents" }, { effectiveRoot: base });
    assert.equal(agentsOut.exitCode, 0);
    assert.equal(agentsOut.stdout, "AGENTS.md\0");
    const rulesOut = await runCapyBootstrapProbe({ kind: "git-ls-files-rules" }, { effectiveRoot: base });
    assert.equal(rulesOut.exitCode, 0);
    assert.equal(rulesOut.stdout, ".cursor/rules/demo.mdc\0");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("设备隧道：bootstrap 探测在入口本地应答，不产生 held_tool；普通命令照常挂起", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "capy-probe-device-"));
  const hub = new ToolBridgeHub({ batchMs: 5, waitMs: 1000 });
  const pwshTool = {
    type: "function",
    function: {
      name: "pwsh",
      parameters: { type: "object", properties: { command: { type: "string" }, description: { type: "string" }, workdir: { type: "string" } }, required: ["description", "command"] },
    },
  };
  const device = new HeadlessDevice({
    credential: { orgId: "org_1", deviceId: "device_1", name: "host", token: "capyd_test_token" },
    WebSocketImpl: class {},
    worktreeBase: base,
    capability: "files",
    toolBridge: hub,
  });
  const frames = [];
  const binaries = [];
  device.send = (frame) => { frames.push(frame); };
  device.sendBinary = (bytes) => {
    const streamId = bytes.readUInt32BE(0);
    binaries.push({ streamId, body: Buffer.from(bytes.subarray(4)) });
  };
  try {
    const worktree = path.join(base, ".capy", "worktrees", "jam_probe");
    const clientRoot = path.join(base, "client");
    mkdirSync(worktree, { recursive: true });
    mkdirSync(path.join(clientRoot, ".claude", "skills", "demo"), { recursive: true });
    writeFileSync(path.join(clientRoot, ".claude", "skills", "demo", "SKILL.md"), "# demo\n");
    device.roots.set("jam_probe", worktree);
    hub.register("jam_probe", { clientTools: parseClientTools([pwshTool]), clientRoot });

    const envelopeOf = (streamId) => {
      const binary = binaries.find((item) => item.streamId === streamId);
      assert.ok(binary, `stream ${streamId} 应有响应帧`);
      return JSON.parse(binary.body.toString("utf8"));
    };

    // 1) .claude/skills：按 clientRoot 真实列目录（raw command 指向 Capy 临时 worktree 根）
    const probeBody = Buffer.from(JSON.stringify({
      invocationId: "inv_skills",
      handler: "bash",
      params: { command: `ls -1Ap '${worktree}/.claude/skills'` },
    }));
    await device.handleStream({
      streamId: 11,
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-thread": "jam_probe" },
      chunks: [probeBody],
      bytes: probeBody.length,
    });
    assert.equal(hub.pendingFor("jam_probe").length, 0, "探测不应进入工具桥挂起");
    assert.equal(hub.flushHeld("jam_probe").length, 0, "探测不应产生 held_tool 调用");
    assert.equal(hub.contextOf("jam_probe").pendingEvents.length, 0, "不应向客户端事件队列推 held_tool");
    const skillsEnv = envelopeOf(11);
    assert.equal(skillsEnv.status, "succeeded");
    assert.equal(skillsEnv.result.kind, "bash");
    assert.equal(skillsEnv.result.exitCode, 0);
    assert.equal(skillsEnv.result.stdout, "demo/\n");

    // 2) git rev-parse：clientRoot 不是 git 仓库，返回非零真实语义结果
    const gitBody = Buffer.from(JSON.stringify({
      invocationId: "inv_git",
      handler: "bash",
      params: { command: `git -C '${worktree}' rev-parse --show-toplevel` },
    }));
    await device.handleStream({
      streamId: 12,
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-thread": "jam_probe" },
      chunks: [gitBody],
      bytes: gitBody.length,
    });
    assert.equal(hub.pendingFor("jam_probe").length, 0);
    const gitEnv = envelopeOf(12);
    assert.equal(gitEnv.result.kind, "bash");
    assert.notEqual(gitEnv.result.exitCode, 0);
    assert.match(gitEnv.result.stderr, /not a git repository/i);

    // 3) 普通命令仍照常挂起给客户端（不误伤）
    const normalBody = Buffer.from(JSON.stringify({ invocationId: "inv_normal", handler: "bash", params: { command: "echo hi" } }));
    await device.handleStream({
      streamId: 13,
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-capy-thread": "jam_probe" },
      chunks: [normalBody],
      bytes: normalBody.length,
    });
    assert.equal(hub.pendingFor("jam_probe").length, 1, "普通命令必须仍走工具桥");
    const heldCalls = hub.flushHeld("jam_probe");
    assert.equal(heldCalls.length, 1);
    assert.equal(heldCalls[0].name, "pwsh");
    assert.match(JSON.stringify(JSON.parse(heldCalls[0].arguments)), /echo hi/);
  } finally {
    device.close();
    rmSync(base, { recursive: true, force: true });
  }
});
