import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  READ_SHELL_FALLBACK_KIND,
  ToolBridgeHub,
  buildClientCall,
  matchClientTool,
  parseClientTools,
  shapeClientResult,
} from "../src/capy/application/tool-bridge.mjs";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { contextUsageSample } from "../src/capy/domain/context-usage.mjs";
import {
  ADS_NOT_LOADED_MESSAGE,
  CapyError,
  accountSuspendedError,
  createAdsNotLoadedError,
  mapUpstream,
  publicErrorMessage,
} from "../src/capy/domain/errors.mjs";

function objectTool(name, properties, required = Object.keys(properties)) {
  return {
    type: "function",
    function: {
      name,
      parameters: { type: "object", properties, required, additionalProperties: false },
    },
  };
}

function commandTool(name = "exec_command") {
  return objectTool(name, {
    cmd: { type: "string" },
    workdir: { type: "string" },
    description: { type: "string" },
  }, ["cmd"]);
}

function temporaryDirectory(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    directory,
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

test("纯 shell 客户端读文件回退支持范围、clientRoot、特殊路径和独立 read 优先", () => {
  const fixture = temporaryDirectory("capy-ux-read-");
  try {
    const clientRoot = path.join(fixture.directory, "client root");
    const worktreeRoot = path.join(fixture.directory, ".capy", "worktrees", "jam-one");
    const dangerousPath = path.join(worktreeRoot, "odd name", "a'b;printf PWN.txt");
    const shell = parseClientTools([commandTool()]);
    const match = matchClientTool("read", { path: dangerousPath }, shell);
    assert.deepEqual(match, { tool: shell[0], kind: READ_SHELL_FALLBACK_KIND });

    const built = buildClientCall("read", {
      path: dangerousPath,
      offset: 4,
      limit: 7,
    }, match.tool, {
      root: clientRoot,
      worktreeRoot,
      kind: match.kind,
    });
    assert.equal(built.call.name, "exec_command");
    const args = JSON.parse(built.call.arguments);
    assert.match(args.cmd, /node -e/u);
    assert.match(args.cmd, / 4 7(?:'|$)/u);
    assert.match(args.cmd, /a.*b;printf PWN\.txt/u);
    assert.doesNotMatch(args.cmd, /\\"/u);
    assert.match(args.cmd, new RegExp(clientRoot.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
    assert.doesNotMatch(args.cmd, new RegExp(worktreeRoot.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
    assert.equal(args.workdir, clientRoot);

    const actualFile = path.join(clientRoot, "odd name", "a'b;printf PWN.txt");
    fs.mkdirSync(path.dirname(actualFile), { recursive: true });
    fs.writeFileSync(actualFile, ["L1", "L2", "L3", "L4", "L5", "L6"].join("\n"), "utf8");
    const execBuilt = buildClientCall("read", {
      path: dangerousPath,
      offset: 2,
      limit: 3,
    }, match.tool, {
      root: clientRoot,
      worktreeRoot,
      kind: match.kind,
    });
    const execCmd = JSON.parse(execBuilt.call.arguments).cmd;
    const shellBin = process.platform === "win32" ? "pwsh" : "bash";
    const shellArgs = process.platform === "win32" ? ["-NoProfile", "-Command", execCmd] : ["-c", execCmd];
    const output = execFileSync(shellBin, shellArgs, { cwd: clientRoot, encoding: "utf8", windowsHide: true });
    assert.equal(output, "L2\nL3\nL4");

    const shellAlias = parseClientTools([commandTool("shell_command")]);
    assert.equal(matchClientTool("file_read", { path: "notes.md" }, shellAlias).kind, READ_SHELL_FALLBACK_KIND);

    const independent = parseClientTools([
      objectTool("read_file", { path: { type: "string" } }),
      commandTool(),
    ]);
    const independentMatch = matchClientTool("read", { path: "notes.md" }, independent);
    assert.equal(independentMatch.tool.name, "read_file");
    assert.equal(independentMatch.kind, "read");
    assert.deepEqual(JSON.parse(buildClientCall("read", { path: "notes.md" }, independentMatch.tool).call.arguments), {
      path: "notes.md",
    });
  } finally {
    fixture.cleanup();
  }
});

test("Shell 回退识别 filePath，file_read 无法确认完整内容时不附全文件摘要", t => {
  const hub = new ToolBridgeHub();
  const jam = "shell-page";
  t.after(() => hub.cancel(jam));
  hub.register(jam, { clientTools: parseClientTools([commandTool()]), clientRoot: path.resolve("demo") });
  for (const page of [{}, { offset: 20, limit: 2 }]) {
    const replies = [];
    const held = hub.hold(jam, { handler: "file_read", params: { filePath: "note.txt", ...page },
      respond: envelope => replies.push(envelope.result) });
    const [call] = hub.callsForDelivery(jam, hub.flushHeld(jam));
    assert.equal(call.id, held.callId);
    const { cmd } = JSON.parse(call.arguments);
    assert.ok(cmd.includes(path.resolve("demo", "note.txt")));
    assert.equal(hub.settle(jam, call.id, { content: "one\ntwo\n[exit code: 0]" }), true);
    assert.equal(replies[0].kind, "read");
    assert.equal(replies[0].path, "note.txt");
    assert.deepEqual(replies[0].content, { text: "one\ntwo" });
    assert.equal(Object.hasOwn(replies[0], "sha"), false);
  }
  assert.match(shapeClientResult("file_read", { path: "note.txt" }, "one\ntwo").sha, /^[a-f0-9]{64}$/u);
});

test("shell 读回退的成功、缺失和其他失败结果不会把 stderr 当文件内容", () => {
  const params = { path: "missing file.txt", offset: 2, limit: 3 };
  assert.deepEqual(shapeClientResult("read", params, "line two\nline three\n[exit code: 0]", false, undefined, {
    shellFallback: true,
  }), {
    kind: "read",
    content: "line two\nline three",
    offset: 2,
    totalLines: 2,
    isError: false,
  });
  assert.deepEqual(shapeClientResult("file_read", params, "Error: ENOENT: no such file or directory", true, undefined, {
    shellFallback: true,
  }), { kind: "missing", isError: false });
  const denied = shapeClientResult("read", params, "permission denied\n[exit code: 1]", true, undefined, {
    shellFallback: true,
  });
  assert.equal(denied.kind, "failure");
  assert.equal(denied.isError, true);
  assert.match(denied.message, /permission denied/u);
});

test("ToolBridgeHub 读回退端到端闭环保留范围、工作目录并规范化结果", () => {
  const fixture = temporaryDirectory("capy-ux-hub-read-");
  const hub = new ToolBridgeHub();
  const jam = "jam-read-e2e";
  const replies = [];
  try {
    const clientRoot = path.join(fixture.directory, "client root");
    const worktreeRoot = path.join(fixture.directory, ".capy", "worktrees", "jam-read");
    const dangerousPath = path.join(worktreeRoot, "folder with spaces", "quote' ; printf PWN.txt");
    const tools = parseClientTools([commandTool()]);
    hub.register(jam, { clientRoot, clientTools: tools });

    const held = hub.hold(jam, {
      handler: "read",
      params: { path: dangerousPath, offset: 3, limit: 2 },
      root: worktreeRoot,
      invocationId: "read-e2e-1",
      respond: envelope => replies.push(envelope.result),
    });
    assert.equal(held.held, true);
    const [call] = hub.flushHeld(jam);
    assert.equal(call.id, held.callId);
    assert.equal(call.name, "exec_command");
    const args = JSON.parse(call.arguments);
    assert.equal(args.workdir, clientRoot);
    assert.match(args.cmd, /node -e/u);
    assert.match(args.cmd, / 3 2(?:'|$)/u);
    assert.match(args.cmd, /quote.*printf PWN\.txt/u);
    assert.match(args.cmd, new RegExp(clientRoot.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
    assert.doesNotMatch(args.cmd, new RegExp(worktreeRoot.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
    assert.equal(hub.settle(jam, call.id, { content: "line three\nline four", exitCode: 0 }), true);
    assert.deepEqual(replies[0], {
      kind: "read",
      content: "line three\nline four",
      offset: 3,
      totalLines: 2,
      isError: false,
    });

    const missing = hub.hold(jam, {
      handler: "file_read",
      params: { path: "missing.txt" },
      root: worktreeRoot,
      invocationId: "read-e2e-2",
      respond: envelope => replies.push(envelope.result),
    });
    const [missingCall] = hub.flushHeld(jam);
    assert.equal(hub.settle(jam, missingCall.id, {
      stderr: "Error: ENOENT: no such file or directory",
      exitCode: 1,
    }), true);
    assert.deepEqual(replies[1], { kind: "missing", isError: false });

    const failed = hub.hold(jam, {
      handler: "read",
      params: { path: "denied.txt" },
      root: worktreeRoot,
      invocationId: "read-e2e-3",
      respond: envelope => replies.push(envelope.result),
    });
    const [failedCall] = hub.flushHeld(jam);
    assert.equal(hub.settle(jam, failedCall.id, {
      stderr: "permission denied",
      exitCode: 2,
    }), true);
    assert.deepEqual(replies[2], { kind: "failure", message: "permission denied", isError: true });
  } finally {
    hub.unregister(jam);
    fixture.cleanup();
  }
});

test("ToolBridgeHub file_write 端到端闭环按 Schema 透传或省略 baseSha", () => {
  const fixture = temporaryDirectory("capy-ux-hub-write-");
  const hub = new ToolBridgeHub();
  const supportedJam = "jam-write-supported";
  const strictJam = "jam-write-strict";
  try {
    const clientRoot = path.join(fixture.directory, "client root");
    const baseSha = "c".repeat(64);
    const supported = parseClientTools([objectTool("file_write", {
      path: { type: "string" }, content: { type: "string" }, baseSha: { type: "string" },
    })]);
    hub.register(supportedJam, { clientRoot, clientTools: supported });
    const supportedReply = [];
    const supportedHeld = hub.hold(supportedJam, {
      handler: "file_write",
      params: { path: "notes.md", content: "next", baseSha },
      invocationId: "write-e2e-1",
      respond: envelope => supportedReply.push(envelope.result),
    });
    const [supportedCall] = hub.flushHeld(supportedJam);
    assert.equal(supportedHeld.held, true);
    assert.deepEqual(JSON.parse(supportedCall.arguments), {
      path: path.join(clientRoot, "notes.md"),
      content: "next",
      baseSha,
    });
    assert.equal(hub.settle(supportedJam, supportedCall.id, { content: "ok" }), true);
    assert.equal(supportedReply[0].kind, "written");

    const strict = parseClientTools([objectTool("file_write", {
      path: { type: "string" }, content: { type: "string" },
    })]);
    hub.register(strictJam, { clientRoot, clientTools: strict });
    const strictReply = [];
    const strictHeld = hub.hold(strictJam, {
      handler: "file_write",
      params: { path: "notes.md", content: "next", baseSha },
      invocationId: "write-e2e-2",
      respond: envelope => strictReply.push(envelope.result),
    });
    const [strictCall] = hub.flushHeld(strictJam);
    assert.equal(strictHeld.held, true);
    assert.deepEqual(JSON.parse(strictCall.arguments), {
      path: path.join(clientRoot, "notes.md"),
      content: "next",
    });
    assert.equal(Object.hasOwn(JSON.parse(strictCall.arguments), "baseSha"), false);
    assert.equal(hub.settle(strictJam, strictCall.id, { content: "ok" }), true);
    assert.equal(strictReply[0].kind, "written");
  } finally {
    hub.unregister(supportedJam);
    hub.unregister(strictJam);
    fixture.cleanup();
  }
});

test("条件写入字段只在目标 Schema 声明时透传，并支持别名", () => {
  const expected = { kind: "present", sha256: "a".repeat(64) };
  const write = parseClientTools([objectTool("write", {
    path: { type: "string" }, content: { type: "string" }, expected: { type: "object" },
  })])[0];
  assert.deepEqual(JSON.parse(buildClientCall("write", { path: "a", content: "b", expected }, write).call.arguments), {
    path: "a", content: "b", expected,
  });

  const edit = parseClientTools([objectTool("edit", {
    path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, expected_sha: { type: "object" },
  })])[0];
  assert.deepEqual(JSON.parse(buildClientCall("edit", {
    path: "a", oldString: "x", newString: "y", expected,
  }, edit).call.arguments), {
    path: "a", old_string: "x", new_string: "y", expected_sha: expected,
  });

  const fileWrite = parseClientTools([objectTool("file_write", {
    path: { type: "string" }, content: { type: "string" }, base_sha: { type: "string" },
  })])[0];
  assert.deepEqual(JSON.parse(buildClientCall("file_write", {
    path: "a", content: "b", baseSha: "b".repeat(64),
  }, fileWrite).call.arguments), {
    path: "a", content: "b", base_sha: "b".repeat(64),
  });

  const strict = parseClientTools([objectTool("write", {
    path: { type: "string" }, content: { type: "string" },
  })])[0];
  assert.deepEqual(JSON.parse(buildClientCall("write", { path: "a", content: "b", expected }, strict).call.arguments), {
    path: "a", content: "b",
  });
});

test("createJam 缺少 primaryMachine 时只补查一次，详情仍缺失时安全失败", async () => {
  async function runFixture(detailRecord) {
    const calls = [];
    const client = new CapyAppClient(async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method ?? "GET" });
      if (init.method === "POST" && String(url).endsWith("/jams"))
        return Response.json({ id: "jam-created" });
      return new Response(JSON.stringify({ shape: "detail", records: [detailRecord] }), {
        headers: { "content-type": "application/x-ndjson" },
      });
    }, undefined, { currentVersion: async () => "0.14.1" });
    return { client, calls };
  }

  const success = await runFixture({ id: "jam-created", primaryMachine: { kind: "device", name: "dev" } });
  const created = await success.client.createJam("jwt", "org", { jamId: "jam-created", requestId: "request", message: "hi" }, undefined, "client", { retry: false });
  assert.deepEqual(created.primaryMachine, { kind: "device", name: "dev" });
  assert.equal(success.calls.filter(call => call.url.endsWith("/jams")).length, 1);
  assert.equal(success.calls.filter(call => call.url.endsWith("/jams/by-id")).length, 1);

  const missing = await runFixture({ id: "jam-created", status: "idle" });
  await assert.rejects(
    missing.client.createJam("jwt", "org", { jamId: "jam-created", requestId: "request", message: "hi" }, undefined, "client", { retry: false }),
    error => error.kind === "upstream_error" && /primaryMachine/u.test(error.message),
  );
  assert.equal(missing.calls.filter(call => call.url.endsWith("/jams")).length, 1);
  assert.equal(missing.calls.filter(call => call.url.endsWith("/jams/by-id")).length, 1);
});

test("context-usage 保留既有计数，并只读投影合法扩展元数据", async () => {
  const sample = contextUsageSample({
    estimatedInput: 5,
    realtime: { promptTokens: 8 },
    after: { status: "ok", usage: {
      usedTokens: 20,
      windowTokens: 100,
      compactAtTokens: 80,
      defaultCompactAtTokens: "70",
      threadCompactAtTokens: 60,
      compactMode: "auto",
    } },
  });
  assert.deepEqual({
    windowTokens: sample.windowTokens,
    compactAtTokens: sample.compactAtTokens,
    defaultCompactAtTokens: sample.defaultCompactAtTokens,
    threadCompactAtTokens: sample.threadCompactAtTokens,
    compactMode: sample.compactMode,
  }, {
    windowTokens: 100,
    compactAtTokens: 80,
    defaultCompactAtTokens: 70,
    threadCompactAtTokens: 60,
    compactMode: "auto",
  });

  const client = new CapyAppClient(async () => Response.json({
    usedTokens: 20,
    windowTokens: 100,
    compactAtTokens: 80,
    defaultCompactAtTokens: 70,
    threadCompactAtTokens: "bad",
    compactMode: { unexpected: true },
  }), undefined, { currentVersion: async () => "0.14.1" });
  assert.deepEqual(await client.getContextUsage("jwt", "org", "jam"), {
    usedTokens: 20,
    windowTokens: 100,
    compactAtTokens: 80,
    defaultCompactAtTokens: 70,
  });
});

test("错误提示包含排障动作，广告线程 URL 去掉查询材料", () => {
  const plain = createAdsNotLoadedError();
  assert.equal(plain.message, ADS_NOT_LOADED_MESSAGE);
  assert.equal(adsNotLoadedErrorEquivalent(plain), true);
  assert.equal((publicErrorMessage(plain).match(/请用官方/gu) ?? []).length, 1);
  assert.equal((publicErrorMessage(plain).match(/广告卡片后再试/gu) ?? []).length, 1);

  const detailed = createAdsNotLoadedError({
    threadUrl: "https://app.capy.ai/threads/jam-1?token=[REDACTED_TOKEN]#private",
    waitedSec: 12.5,
  });
  assert.match(detailed.message, /已等待 12\.5 秒/u);
  assert.match(detailed.message, /https:\/\/app\.capy\.ai\/threads\/jam-1/u);
  assert.equal(detailed.message.includes("?token=[REDACTED_TOKEN]"), false);
  assert.equal(publicErrorMessage(detailed), detailed.message);
  assert.equal((detailed.message.match(/打开线程/gu) ?? []).length, 1);
  assert.equal((detailed.message.match(/广告卡片后再试/gu) ?? []).length, 1);
  const threadOnly = publicErrorMessage(createAdsNotLoadedError({ threadUrl: "https://capy.ai/threads/jam-2" }));
  assert.equal((threadOnly.match(/请用官方/gu) ?? []).length, 1);
  assert.equal((threadOnly.match(/打开线程/gu) ?? []).length, 1);
  assert.equal((threadOnly.match(/广告卡片后再试/gu) ?? []).length, 1);
  const raw = publicErrorMessage(new CapyError("ads_not_loaded", "ads_not_loaded"));
  assert.match(raw, /官方 Capy 网页或桌面端打开原会话.*广告卡片/u);
  assert.equal((raw.match(/广告卡片/gu) ?? []).length, 1);
  const omitted = createAdsNotLoadedError({ threadUrl: "https://example.invalid/thread", waitedSec: -1 }).message;
  assert.doesNotMatch(omitted, /example\.invalid/u);
  assert.doesNotMatch(omitted, /已等待/u);

  const region = mapUpstream(403, { code: "region_unsupported", message: "region_unsupported" });
  assert.match(publicErrorMessage(region), /当前地区|可用地区/u);
  assert.match(accountSuspendedError().message, /账号已被暂停.*请到 capy\.ai/u);
  const update = new CapyError("upstream_unavailable", "Capy 设备隧道要求升级客户端", { code: "device_update_required" });
  assert.match(publicErrorMessage(update), /更新.*客户端/u);
});

test("ToolBridgeHub 同步观测从 unknown 到 missing 再到 synced", () => {
  const hub = new ToolBridgeHub();
  try {
    assert.equal(hub.mcpSyncOverview(), "unknown");
    hub.register("jam-sync-status", { clientTools: parseClientTools([{ name: "lookup", parameters: { type: "object", properties: {} } }]) });
    assert.equal(hub.mcpSyncOverview(), "missing");
    hub.markToolsReported("jam-sync-status", ["lookup"]);
    assert.equal(hub.mcpSyncOverview(), "synced");
  } finally {
    hub.unregister("jam-sync-status");
  }
});

function adsNotLoadedErrorEquivalent(error) {
  return error.kind === "ads_not_loaded" && error.status === 403 && error.retryable === false;
}

test("未映射原生工具只在有扩展工具时记录 MCP 同步观测状态", () => {
  const events = [];
  const hub = new ToolBridgeHub({ logger: { event: (...args) => events.push(args) } });
  try {
    hub.register("jam-log", { clientTools: parseClientTools([{ name: "lookup", parameters: { type: "object", properties: {} } }]) });
    const result = hub.hold("jam-log", { handler: "read", params: { path: "notes.md" } });
    assert.equal(result.held, false);
    const event = events.find(([name]) => name === "tool_bridge_unmapped");
    assert.deepEqual(event?.[1]?.mcpSyncObserved, false);

    events.length = 0;
    hub.markToolsReported("jam-log", ["lookup"]);
    hub.hold("jam-log", { handler: "read", params: { path: "notes.md" } });
    const observed = events.find(([name]) => name === "tool_bridge_unmapped");
    assert.deepEqual(observed?.[1]?.mcpSyncObserved, true);

    events.length = 0;
    hub.register("jam-no-extension", {
      clientTools: parseClientTools([objectTool("read", { path: { type: "string" } })]),
    });
    hub.hold("jam-no-extension", { handler: "write", params: { path: "notes.md" } });
    assert.equal(events.some(([name]) => name === "tool_bridge_unmapped"), false);
    hub.unregister("jam-no-extension");
  } finally {
    hub.unregister("jam-log");
  }
});
