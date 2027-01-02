import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  historyProjectionOf, messageDigestsOf, replyDigest, sentHistoryOf, withToolChoice,
} from "../src/capy/application/history-digest.mjs";
import { sanitizeMessageUserMessages, stripMessageUserEnvelopes } from "../src/capy/application/tool-sniff.mjs";

const workspace = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const scriptsDir = path.join(workspace, "scripts");
const mcpScript = path.join(scriptsDir, "setup-dsh-mcp-on-demand.mjs");
const bridgeScript = path.join(scriptsDir, "setup-dsh-compaction-bridge.mjs");
const archiveDir = path.join(scriptsDir, "experiments", "dsh-compaction");
const require = createRequire(import.meta.url);

function runNode(script, args, env) {
  const result = spawnSync(process.execPath, ["--no-warnings", script, ...args], {
    cwd: workspace,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

function temporaryEnvironment(root, home) {
  const env = { ...process.env,
    DSH_HOME: home,
    HOME: root,
    USERPROFILE: root,
    LOCALAPPDATA: path.join(root, "local-app-data"),
    APPDATA: path.join(root, "app-data"),
    TEMP: root,
    TMP: root,
    TMPDIR: root,
  };
  delete env.DSH_APP_DIR;
  return env;
}

test("M5 脚本卫生：on-demand 安装器无本机路径且可幂等往返恢复", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-capy-m5-mcp-"));
  const home = path.join(root, "dsh-home");
  const profile = path.join(home, "profiles", "desktop");
  const dshDir = path.join(root, "dsh-app", "resources", "app", "dsh");
  const patch = path.join(home, "cordis.patch.yml");
  const helper = path.join(home, "mcp-on-demand-patch.cjs");
  const initial = Buffer.from("\uFEFF# local user content\r\n- insert: []\r\n", "utf8");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, "cordis.patch.yml"), [
    "- id: magpie-mcp-example",
    '  name: "@deepseek-ai/dsh-mcp-client"',
    '  config: { url: "https://example.test/mcp", headers: { x-test: fixture } }',
    "",
  ].join("\n"), "utf8");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(patch, initial);
  const env = temporaryEnvironment(root, home);
  try {
    const source = fs.readFileSync(mcpScript, "utf8");
    assert.doesNotMatch(source, /[A-Za-z]:[\\/]Users[\\/]/iu);
    assert.doesNotMatch(source, /D:[\\/]Software[\\/]DSH/iu);
    assert.match(source, /process\.env\.DSH_APP_DIR/u);
    assert.match(source, /process\.resourcesPath/u);
    assert.match(source, /Programs', 'DSH', 'resources', 'app', 'dsh'/u);
    assert.match(source, /Applications', 'DSH\.app', 'Contents', 'Resources', 'app', 'dsh'/u);
    assert.match(source, /--dsh-dir/u);

    runNode(mcpScript, ["--dsh-dir", dshDir], env);
    const installedPatch = fs.readFileSync(patch);
    const installedHelper = fs.readFileSync(helper);
    assert.match(installedPatch.toString("utf8"), /magpie-mcp-example/u);
    assert.match(installedPatch.toString("utf8"), new RegExp(dshDir.replaceAll("\\", "/").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
    assert.doesNotMatch(installedHelper.toString("utf8"), /[A-Za-z]:[\\/]Users[\\/]/iu);
    assert.doesNotMatch(installedHelper.toString("utf8"), /D:[\\/]Software[\\/]DSH/iu);

    runNode(mcpScript, ["--dsh-dir", dshDir], env);
    assert.deepEqual(fs.readFileSync(patch), installedPatch);
    assert.deepEqual(fs.readFileSync(helper), installedHelper);

    runNode(mcpScript, ["--uninstall"], env);
    assert.deepEqual(fs.readFileSync(patch), initial);
    assert.equal(fs.existsSync(helper), false);
    runNode(mcpScript, ["--uninstall"], env);
    assert.deepEqual(fs.readFileSync(patch), initial);
    assert.equal(fs.existsSync(helper), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("M5 脚本卫生：压缩桥安装器不再维护主桥算法副本", () => {
  const installer = fs.readFileSync(bridgeScript, "utf8");
  const copy = /\b(?:function\s+|(?:const|let|var)\s+)(classifyContextMessage|inspectMessage|isUserPrompt|sentHistoryOf|memoryPrefix|stripMessageUserEnvelopes)\b/u;
  assert.equal(installer.match(copy)?.[1], undefined);
});

test("M5 脚本卫生：生成的 CJS 无本机路径，移出安装目录后仅凭自身与内置模块即可运行", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-capy-m5-portable-"));
  const home = path.join(root, "dsh-home");
  const env = temporaryEnvironment(root, home);
  try {
    runNode(bridgeScript, [], env);
    const source = fs.readFileSync(path.join(home, "capybridge-compaction-bridge.cjs"), "utf8");
    const normalized = source.replaceAll("\\", "/").toLowerCase();
    for (const dir of [workspace, root, os.homedir()])
      assert.ok(!normalized.includes(dir.replaceAll("\\", "/").toLowerCase()));
    assert.ok(!/(?:\b[a-z]:[\\/]|file:\/\/\/|\/(?:Users|home)\/[^/]+)/iu.test(source));

    const file = path.join(root, "standalone.cjs");
    fs.writeFileSync(file, source);
    runNode(bridgeScript, ["--uninstall"], env);
    const probe = spawnSync(process.execPath, ["--permission", "--allow-fs-read=" + file, "-e", [
      'const assert = require("node:assert/strict");',
      'globalThis.fetch = require("node:http").request = () => assert.fail("unexpected request");',
      'const plugin = require("./standalone.cjs");',
      'const messages = [{role: "user", content: "hello"}];',
      'const digests = plugin.messageDigestsOf(messages);',
      'assert.equal(plugin.sentHistoryOf(messages, digests).firstPrompt, digests[0]);',
      'assert.equal(plugin.stripMessageUserEnvelopes("ok"), "ok");',
      'assert.equal(typeof plugin.apply, "function");',
    ].join("\n")], { cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 10000 });
    assert.equal(probe.status, 0, probe.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("M5 脚本卫生：生成压缩桥与生产摘要及 message_user 清洗算法等价", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-capy-m5-bridge-"));
  const home = path.join(root, "dsh-home");
  const helper = path.join(home, "capybridge-compaction-bridge.cjs");
  const env = temporaryEnvironment(root, home);
  let loaded;
  try {
    runNode(bridgeScript, [], env);
    loaded = require(helper);
    const envelope = args => JSON.stringify({ tool_calls: [{ name: "message_user", arguments: args }] });
    const finalEnvelope = envelope(JSON.stringify({ state: "final", text: 'visible } " text' }));
    const stripCases = [
      `before ${finalEnvelope} after`,
      `visible${finalEnvelope}`,
      JSON.stringify({ tool_calls: [{ name: "read", arguments: "{}" }] }),
      '{"tool_calls":[',
      `${finalEnvelope} ${envelope({ state: "progress", text: "hidden" })}`,
    ];
    for (const value of stripCases)
      assert.equal(loaded.stripMessageUserEnvelopes(value), stripMessageUserEnvelopes(value), value);

    const messages = [
      { role: "system", content: "rules" },
      { role: "developer", content: [{ type: "text", text: "developer update" }] },
      { role: "user", content: "plain text" },
      { role: "user", content: [
        { type: "text", text: "before" },
        { type: "text", text: "[image omitted to fit request image limits; normalized]" },
        { type: "text", text: "Image img; request preview 20x30px." },
        { type: "text", text: "Attached image(s) from tool result:" },
        { type: "text", text: "Attached media from tool result:" },
        { type: "text", text: "after" },
      ] },
      { role: "assistant", content: [{ type: "text", text: "answer" }],
        toolCalls: [{ id: "call-1", name: "read", arguments: '{"path":"demo"}' }] },
      { role: "tool", toolCallId: "call-1", name: "read", content: "result" },
      { role: "assistant", content: `prefix ${finalEnvelope}` },
      { role: "user", content: "next" },
    ];
    const canonical = sanitizeMessageUserMessages(messages);
    const productionDigests = messageDigestsOf(canonical);
    assert.deepEqual(loaded.messageDigestsOf(canonical), productionDigests);
    assert.equal(productionDigests[0], "system");
    assert.equal(productionDigests[1], "system");
    assert.deepEqual(loaded.sentHistoryOf(canonical, productionDigests, "F:/project/demo"),
      sentHistoryOf(canonical, productionDigests, "F:/project/demo"));
    for (const message of canonical.filter(item => item.role === "assistant"))
      assert.equal(loaded.replyDigest(message), replyDigest(message));
    const user = (content, source) => ({ role: "user", content, source });
    const clock = "<system-reminder>\r\n2027-01-01，周五，，Web，中文\r\n</system-reminder>";
    const variants = [
      user(clock), user("<system-reminder>Time sampled while preparing turn 3, step 1</system-reminder>"),
      user(clock + "\n请解释时间"), user("<task_notification>完成</task_notification>"),
      user("<environment_context><cwd>F:/project/demo</cwd></environment_context>"),
      user("<compacted-summary>旧摘要</compacted-summary>"),
      user("状态", { kind: "runtime_snapshot", version: "2.1", replaces: true }),
      user("失效", { kind: "memory-snapshot-retired" }),
      user("记忆", { kind: "memory", version: 2 }),
      user("内容", { kind: "runtime", version: -1 }),
      user("超".repeat(22000), { kind: "runtime" }),
      user("<system-reminder>未闭合", { kind: "clock" }),
      { ...user("状态", { kind: "runtime" }), toolCallId: "a" },
      { role: "assistant", content: clock },
      { role: "tool", content: clock, toolCallId: "a", isError: true, error: { code: "TOOL_OUTCOME_UNKNOWN" } },
      user([{ type: "text", text: "[image omitted to fit request image limits; old]\n保留" }]),
      user([{ type: "text", text: "Attached media from tool result:" }, { type: "image_url", url: "data:image/png;base64,AA==" }]),
      user([{ type: "text", text: "[From the result of read (tool call a):]" }, { type: "image", url: "data:image/png;base64,AA==" }]),
    ];
    for (const variant of variants) {
      const batch = [user("首问"), variant, { role: "assistant", content: "回答" }, user("追问")];
      const expected = withToolChoice(messageDigestsOf(batch), "none");
      const actual = loaded.withToolChoice(loaded.messageDigestsOf(batch), "none");
      assert.deepEqual(actual, expected);
      assert.deepEqual(loaded.historyProjectionOf(batch, actual), historyProjectionOf(batch, expected));
      assert.deepEqual(loaded.sentHistoryOf(batch, actual, "F:/project/demo"), sentHistoryOf(batch, expected, "F:/project/demo"));
    }
  } finally {
    if (loaded) delete require.cache[helper];
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("M5 脚本卫生：压缩实验模块全部归档并可静态导入", async () => {
  const expected = ["evidence", "history", "inbox", "loop", "relay", "resume", "trial", "turns"];
  assert.deepEqual(fs.readdirSync(archiveDir).filter(name => name.endsWith(".mjs")).sort(), expected.map(name => `${name}.mjs`).sort());
  assert.deepEqual(fs.readdirSync(scriptsDir).filter(name => /^dsh-compaction-.*\.mjs$/u.test(name)), []);
  for (const name of expected)
    await import(pathToFileURL(path.join(archiveDir, `${name}.mjs`)).href);
});
