import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  messageDigestsOf, replyDigest, sentHistoryOf,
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
