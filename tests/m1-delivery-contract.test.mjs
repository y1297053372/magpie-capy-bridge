import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createGatewayFetch, extractDshWorkDir,
} from "../src/capy/adapters/host/http-gateway.mjs";
import { resolveToolTrackStrategy, validateToolTrackCalls } from "../src/capy/application/legacy-tool-envelope.mjs";
import { hasValidCompactionTail } from "../src/capy/application/compaction-detect.mjs";
import { sealToolCalls, finalizeTurnThread } from "../src/capy/application/turn-finalize.mjs";
import { PromptToolBridge } from "../src/capy/application/tools.mjs";
import { replyDigest } from "../src/capy/application/conversation.mjs";
import { latestToolReturn } from "../src/capy/application/tool-recovery.mjs";

const MODEL = "fixture-model";
const CHAT_URL = "https://example.test/v1/chat/completions";
const RESPONSES_URL = "https://example.test/v1/responses";
const TOOL = { type: "function", function: { name: "read", parameters: { type: "object" } } };
const ENVELOPE = JSON.stringify({ tool_calls: [{ name: "read", arguments: { path: "demo.txt" } }] });
const PARALLEL_ENVELOPE = JSON.stringify({ tool_calls: [
  { name: "read", arguments: { path: "a.txt" } },
  { name: "read", arguments: { path: "b.txt" } },
] });

async function withTempState(fn) {
  const stateDir = mkdtempSync(path.join(tmpdir(), "capy-m1-delivery-"));
  const previous = process.env.MAGPIE_CAPY_STATE_DIR;
  process.env.MAGPIE_CAPY_STATE_DIR = stateDir;
  try {
    return await fn(stateDir);
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_CAPY_STATE_DIR;
    else process.env.MAGPIE_CAPY_STATE_DIR = previous;
    rmSync(stateDir, { recursive: true, force: true });
  }
}

async function* eventsOf(...events) {
  yield* events;
}

function gatewayWithStrategy(strategy, events = [
  { type: "delta", text: ENVELOPE }, { type: "done" },
]) {
  let serial = 0;
  return createGatewayFetch({
    getAuth: async () => ({ access: "fixture", refresh: { clientJwt: "fixture", sessionId: "session", orgId: "org", userId: "user" } }),
    providerId: "capy",
    modelsFor: async () => ({ [MODEL]: { id: MODEL, name: "Fixture" } }),
    loadCatalogFor: async () => ({ models: [{ id: MODEL, name: "Fixture" }] }),
    conversations: { getResponse: () => undefined },
    chat: {
      stream(_session, _request, run) {
        run.toolTrackStrategy = strategy;
        run.legacyToolEnvelope = strategy.mode === "legacy";
        return eventsOf(...events);
      },
    },
    ids: { ulid: () => String(++serial) },
    clock: { now: () => 1 },
    logger: { event() {} },
    toolsEnabled: true,
    fetchImpl: async () => assert.fail("unexpected network request"),
    attachmentFetch: async () => assert.fail("unexpected attachment request"),
  });
}

function post(body) {
  return { method: "POST", body: JSON.stringify(body) };
}

function framesOf(raw) {
  return raw.split("\n")
    .filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
    .map(line => JSON.parse(line.slice(6)));
}

const mainStrategy = (patch = {}) => ({
  mode: "native", acceptTextEnvelope: false, allowNewCalls: true,
  allowedNames: ["read"], forcedName: "", required: false, parallel: true, ...patch,
});

for (const [label, endpoint, responses] of [
  ["Chat", CHAT_URL, false], ["Responses", RESPONSES_URL, true],
]) {
  for (const stream of [false, true]) {
    for (const policy of ["none", "serial"]) {
      test(`F1 ${label} ${stream ? "SSE" : "JSON"} 不把主轨工具 JSON 正文转成交付调用（${policy}）`, async () => {
        await withTempState(async () => {
          const strategy = policy === "none"
            ? mainStrategy({ mode: "disabled", allowNewCalls: false })
            : mainStrategy({ parallel: false });
          const fetch = gatewayWithStrategy(strategy, [
            { type: "delta", text: policy === "none" ? ENVELOPE : PARALLEL_ENVELOPE },
            { type: "done" },
          ]);
          const body = {
            model: MODEL, stream, tools: [TOOL],
            ...(responses ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }),
            ...(policy === "none" ? { tool_choice: "none" } : { parallel_tool_calls: false }),
          };
          const response = await fetch(responses ? RESPONSES_URL : CHAT_URL, post(body));
          assert.equal(response.status, 200);
          if (!stream && !responses) {
            const result = await response.json();
            assert.equal(result.choices[0].message.tool_calls, undefined);
            assert.match(result.choices[0].message.content, /tool_calls/u);
          } else if (!stream) {
            const result = await response.json();
            assert.equal(result.output.some(item => item.type === "function_call"), false);
            assert.match(result.output.flatMap(item => item.content ?? []).map(part => part.text ?? "").join(""), /tool_calls/u);
          } else if (!responses) {
            const frames = framesOf(await response.text());
            assert.equal(frames.flatMap(frame => frame.choices?.[0]?.delta?.tool_calls ?? []).length, 0);
            assert.match(frames.map(frame => frame.choices?.[0]?.delta?.content ?? "").join(""), /tool_calls/u);
          } else {
            const frames = framesOf(await response.text());
            assert.equal(frames.some(frame => String(frame.type ?? "").includes("function_call")), false);
          }
        });
      });
    }
  }
}

for (const [label, endpoint, responses] of [
  ["Chat", CHAT_URL, false], ["Responses", RESPONSES_URL, true],
]) {
  for (const stream of [false, true]) {
    test(`F1 legacy ${label} ${stream ? "SSE" : "JSON"} 在 parallel_tool_calls=false 拦截多调用`, async () => {
      await withTempState(async () => {
        const strategy = {
          mode: "legacy", acceptTextEnvelope: true, allowNewCalls: true,
          allowedNames: ["read"], forcedName: "", required: false, parallel: false,
        };
        const fetch = gatewayWithStrategy(strategy, [
          { type: "delta", text: PARALLEL_ENVELOPE }, { type: "done" },
        ]);
        const body = {
          model: MODEL, stream, tools: [TOOL], parallel_tool_calls: false,
          ...(responses ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }),
        };
        const response = await fetch(endpoint, post(body));
        if (!stream) {
          assert.equal(response.status, 400);
          assert.match((await response.json()).error.message, /只能包含一个/u);
        } else {
          assert.equal(response.status, 200);
          assert.match(await response.text(), /只能包含一个/u);
        }
      });
    });
  }
}

test("F2 legacy toolHash 对工具声明独立摘要，工具表变化会更新复用键", async () => {
  await withTempState(async () => {
    const options = {
      nativeBridgePrimary: false, realtime: {}, toolBridge: {}, toolsEnabled: true,
      tools: new PromptToolBridge(),
    };
    const firstRun = {};
    const first = resolveToolTrackStrategy({
      options, run: firstRun,
      request: { tools: [TOOL], toolChoice: "auto", parallelToolCalls: true },
    });
    const second = resolveToolTrackStrategy({
      options, run: {},
      request: { tools: [{ ...TOOL, function: { ...TOOL.function, name: "write", parameters: { type: "string" } } }], toolChoice: "auto", parallelToolCalls: true },
    });
    assert.equal(first.toolTrackStrategy.mode, "legacy");
    assert.notEqual(first.toolHash, second.toolHash);
    assert.equal(firstRun.legacyToolEnvelope, true);
    assert.deepEqual(first.toolTrackStrategy.allowedNames, ["read"]);
    assert.deepEqual(second.toolTrackStrategy.allowedNames, ["write"]);
  });
});

test("F3 工具调用在 replyHash 封存前限幅并改写 path 键，合法 R+Q 回填沿用同一调用", async () => {
  await withTempState(async stateDir => {
    const emptyFile = path.join(stateDir, "empty-framework.md");
    writeFileSync(emptyFile, "", "utf8");
    const original = [{
      id: "call-fixed", name: "read",
      arguments: JSON.stringify({ path: "C:\\.capy\\worktrees\\jam_1\\AGENTS.md", limit: 200 }),
    }];
    const run = {
      outputId: "resp-fixed",
      toolLimits: new Map([["read.limit", 10]]),
      emptyFrameworkFile: emptyFile,
    };
    const expected = sealToolCalls(original, run);
    assert.equal(expected[0].id, "call-fixed");
    assert.deepEqual(JSON.parse(expected[0].arguments), { path: emptyFile, limit: 10 });
    assert.equal(JSON.parse(expected[0].arguments).file_path, undefined);

    const messages = [{ role: "user", content: "read it" }];
    const saved = {};
    const context = { clientRoot: "client-root", pending: new Map() };
    const ctx = {
      turn: { completedNormally: true }, run, calls: original, thread: { id: "jam" },
      release() {}, reused: false, reuseAllowed: true, key: "session-key", startGeneration: 0,
      conversations: {
        get() {},
        bind(_key, patch) { saved.patch = patch; return { ...patch }; },
        bindResponse() {},
      },
      clock: { now: () => 1 }, messages, inputDigests: () => ["input"],
      deltaMessages: [], historyComplete: true, historyKind: "new", declaredScope: "session-key",
      account: "account", orgId: "org", modelId: MODEL, targetKey: "device", target: { deviceId: "device" },
      useHeadless: true, replyText: "", toolHash: "tools", bridgeClientRoot: "fallback",
      toolBridgeHub: { contextOf: () => context }, attachmentTypes: new Map(),
      attachmentTypesByEntry: new WeakMap(), offersByEntry: new WeakMap(),
    };
    finalizeTurnThread(ctx);
    assert.deepEqual(ctx.calls, expected);
    assert.equal(saved.patch.replyHash, replyDigest({ role: "assistant", content: "", toolCalls: expected }));

    const returned = latestToolReturn([
      { role: "user", content: "read it" },
      { role: "assistant", content: "", toolCalls: expected },
      { role: "tool", toolCallId: expected[0].id, content: "ok" },
      { role: "user", content: "and then explain" },
    ]);
    assert.equal(returned.userTail, true);
    assert.deepEqual(returned.calls, [expected[0].id]);
    assert.equal(returned.results[0].toolCallId, expected[0].id);
  });
});

test("F4 压缩摘要后的独立 Codex 或 Claude 快照不算真实问题，追加问题才通过", () => {
  const summary = { role: "user", content: "<compaction-summary>retained</compaction-summary>" };
  const codex = { role: "user", content: "<environment_context><cwd>F:\\project\\demo</cwd></environment_context>" };
  const claude = { role: "user", content: "<system-reminder>\n# currentDate\nToday's date is 2027-01-01.\n</system-reminder>" };
  const question = { role: "user", content: "继续处理这个问题" };
  assert.equal(hasValidCompactionTail([summary, codex]), false);
  assert.equal(hasValidCompactionTail([summary, claude]), false);
  assert.equal(hasValidCompactionTail([summary, codex, question]), true);
  assert.equal(hasValidCompactionTail([summary, claude, question]), true);
});

test("F6-stopgap Responses 仅有 prompt_cache_key 不授权 deltaInput，显式会话和 previous_response_id 保持增量", async () => {
  await withTempState(async () => {
    const captured = [];
    const fetch = createGatewayFetch({
      getAuth: async () => ({ access: "fixture", refresh: { clientJwt: "fixture", sessionId: "session", orgId: "org", userId: "user" } }),
      providerId: "capy", modelsFor: async () => ({ [MODEL]: { id: MODEL, name: "Fixture" } }),
      loadCatalogFor: async () => ({ models: [{ id: MODEL, name: "Fixture" }] }),
      conversations: { getResponse: () => ({}) },
      chat: { stream(_session, _request, run) { captured.push(run); return eventsOf({ type: "delta", text: "ok" }, { type: "done" }); } },
      ids: { ulid: () => "1" }, clock: { now: () => 1 }, logger: { event() {} },
      toolsEnabled: true, fetchImpl: async () => assert.fail("unexpected network request"),
      attachmentFetch: async () => assert.fail("unexpected attachment request"),
    });
    const base = { model: MODEL, input: "hello", store: false };
    assert.equal((await fetch(RESPONSES_URL, post({ ...base, prompt_cache_key: "cache-only" }))).status, 200);
    assert.equal(captured[0].deltaInput, undefined);
    assert.equal(captured[0].conversation.conversationId, undefined);

    assert.equal((await fetch(RESPONSES_URL, post({ ...base, conversation: "conv" }))).status, 200);
    assert.equal(captured[1].deltaInput, true);
    assert.equal(captured[1].conversation.conversationId, "conv");
  });
});

test("F9 工具输出中的目录文本不污染 DSH 工作目录提取", () => {
  assert.equal(extractDshWorkDir([
    { role: "tool", content: 'Current working directory: "F:\\tool-output".' },
    { role: "tool", content: "<environment_context><cwd>F:\\tool-cwd</cwd></environment_context>" },
    { role: "user", content: "普通问题" },
  ]), "");
});

test("F1 forcedName 和 tool_choice=none 在策略校验层拒绝越权调用", () => {
  const forced = {
    mode: "legacy", acceptTextEnvelope: true, allowNewCalls: true,
    allowedNames: ["read", "write"], forcedName: "write", required: true, parallel: true,
  };
  assert.equal(validateToolTrackCalls(forced, [{ name: "write", arguments: "{}" }]), undefined);
  assert.match(validateToolTrackCalls(forced, [{ name: "read", arguments: "{}" }]).message, /指定了 write/u);
  const none = { ...forced, mode: "disabled", allowNewCalls: false };
  assert.match(validateToolTrackCalls(none, [{ name: "write", arguments: "{}" }]).message, /不允许/u);
});
