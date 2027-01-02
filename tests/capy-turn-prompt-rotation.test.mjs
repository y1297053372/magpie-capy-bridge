import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_CONTEXT_ROTATE_COOLDOWN_MS, DEFAULT_CONTEXT_ROTATE_RATIO, DEFAULT_CONTEXT_WARN_RATIO,
  evaluateContextThresholds, prepareContextRotation, rotationConfigOf,
} from "../src/capy/application/context-rotation.mjs";
import {
  HISTORY_RECOVERY_INSTRUCTION, HISTORY_RECOVERY_NOTICE, buildTurnPrompt, extractUserFollowupText,
  filterSuppliedFiles, selectAttachmentScope, stripLeadingAssistantEcho,
} from "../src/capy/application/turn-prompt.mjs";
import { finalizeTurnThread } from "../src/capy/application/turn-finalize.mjs";
import { buildTurnInput } from "../src/capy/application/turn-projection.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { ConversationRegistry, hashDigests, messageDigestsOf, replyDigest, sentHistoryOf } from "../src/capy/application/conversation.mjs";
import { onceRelease } from "../src/capy/application/thread-ops.mjs";
import { beginThreadTransition } from "../src/capy/application/thread-transition.mjs";
import { threadUnavailable } from "../src/capy/application/thread-state.mjs";
import { PROMPT_CHAR_LIMIT } from "../src/capy/domain/chat.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

const user = content => ({ role: "user", content });
const echo = { role: "assistant", content: "上次答复" };
const history = [user("开头"), echo, user("追问")];

test("开关独立，轮换比例不能单独启用轮换，正的绝对值可越过总开关", () => {
  assert.equal(DEFAULT_CONTEXT_WARN_RATIO, 0.8);
  assert.equal(DEFAULT_CONTEXT_ROTATE_RATIO, 0.95);
  assert.equal(DEFAULT_CONTEXT_ROTATE_COOLDOWN_MS, 60_000);
  assert.deepEqual(rotationConfigOf({ contextRotateRatio: 0.4, contextRotateEnabled: 1 }),
    { configuredRotate: NaN, rotateEnabled: false, warnEnabled: false });
  assert.deepEqual(rotationConfigOf({ contextRotateTokens: "900", contextRotateEnabled: false }),
    { configuredRotate: 900, rotateEnabled: true, warnEnabled: false });
  assert.equal(rotationConfigOf({ contextWarnRatio: 0.1 }).warnEnabled, true);
  assert.equal(rotationConfigOf({ contextWarnTokens: "1" }).warnEnabled, true);
  assert.equal(rotationConfigOf({ contextWarnTokens: -1, contextWarnRatio: 0 }).warnEnabled, false);
});

test("阈值按绝对值、服务端压缩线、向下取整的窗口比例选择，轮换线不重复预警", () => {
  const options = { contextRotateEnabled: true };
  const usage = { usedTokens: " 80 ", windowTokens: 101, compactAtTokens: "84" };
  assert.deepEqual(evaluateContextThresholds(usage, options),
    { used: 80, window: 101, compactAt: 84, warnAt: 80, rotateAt: 84, shouldWarn: true });
  const explicit = { ...options, contextWarnTokens: 81, contextRotateTokens: 90, contextRotateRatio: 0.5 };
  assert.deepEqual(evaluateContextThresholds(usage, explicit),
    { used: 80, window: 101, compactAt: 84, warnAt: 81, rotateAt: 90, shouldWarn: false });
  assert.equal(evaluateContextThresholds({ ...usage, usedTokens: 84 }, options).shouldWarn, false);
  assert.equal(evaluateContextThresholds({ ...usage, compactAtTokens: 0 }, options).rotateAt, 95);
  assert.equal(evaluateContextThresholds({ windowTokens: 101 }, { ...options, contextRotateRatio: 0.7 }).rotateAt, 70);
  assert.equal(evaluateContextThresholds({ compactAtTokens: 84 }, options).rotateAt, 84);
  assert.equal(evaluateContextThresholds(usage, { contextWarnRatio: 0.5 }).rotateAt, 0);
  for (const usedTokens of [null, false, " ", -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const t = evaluateContextThresholds({ ...usage, usedTokens }, options);
    assert.equal(t.used, undefined);
    assert.equal(t.shouldWarn, false);
  }
});

// 在每个可等待的边界记录顺序，避免用真实会话、设备或时钟。
function rotation(config = { contextRotateTokens: 90 }) {
  const events = [], steps = [], prompts = [], samples = [];
  const entry = { jamId: "old" };
  const run = { signal: new AbortController().signal };
  const f = { events, steps, prompts, samples, now: 60_000, state: "idle", usage: { usedTokens: 90, windowTokens: 100 } };
  f.input = {
    options: {
      ...config,
      app: { async getContextUsage(...args) {
        steps.push("usage");
        samples.push({ args, before: { ...run.contextBefore } });
        if (f.error) throw f.error;
        return f.usage;
      } },
      clock: { now: () => f.now },
      ids: { uuid() { steps.push("nonce"); return "turn"; } },
      logger: { event(name, fields) { events.push({ name, fields }); } },
    },
    entry, run, session: { orgId: "org", clientId: "client" }, withJwt: (_, fn) => fn("fixture"),
    messages: history, promptInstruction: "回合约束", key: "key", historyComplete: true,
    acquired: { isCurrent: () => true },
    hasPending(id) {
      assert.equal(id, entry.jamId);
      steps.push("pending");
      return steps.filter(s => s === "pending").length === f.pendingAt;
    },
    assertCurrent(candidate) { assert.equal(candidate, entry); steps.push("current"); },
    async probeState(...args) {
      assert.deepEqual(args, [entry, undefined, true]);
      steps.push("probe");
      if (f.probeError) throw f.probeError;
      return f.state;
    },
    startRotation(prompt) {
      steps.push("start");
      prompts.push(prompt);
      return { sourceJamId: entry.jamId };
    },
  };
  f.prepare = () => prepareContextRotation(f.input);
  return f;
}

const deferred = (reason, fields = {}) => ({ name: "jam_rotation_deferred", fields: { jamId: "old", reason, ...fields } });
const high = { usedTokens: 90, rotateAt: 90 };

test("关掉预检不读用量。仅预警时即使超过服务端压缩线也不轮换、不复位", async () => {
  const off = rotation({});
  await off.prepare();
  assert.deepEqual(off.steps, []);
  const f = rotation({ contextWarnTokens: 80 });
  f.input.entry.rotationAwaitingLow = true;
  f.usage = { usedTokens: 80, compactAtTokens: 70 };
  await f.prepare();
  assert.deepEqual(f.steps, ["pending", "usage", "current", "pending"]);
  assert.deepEqual(f.events, [{ name: "context_usage_warning", fields: {
    usedTokens: 80, warnAt: 80, compactAtTokens: 70, windowTokens: undefined,
  } }]);
  assert.equal(f.input.entry.rotationAwaitingLow, true);
});

test("仅轮换时也按默认比例预警。低于轮换线即复位，即使还在冷却期", async () => {
  const f = rotation();
  Object.assign(f.input.entry, { rotationAwaitingLow: true, lastRotationAt: f.now });
  f.usage.usedTokens = 80;
  await f.prepare();
  assert.equal(f.input.entry.rotationAwaitingLow, false);
  assert.deepEqual(f.events, [{ name: "context_usage_warning", fields: {
    usedTokens: 80, warnAt: 80, windowTokens: 100, compactAtTokens: undefined,
  } }]);
  assert.deepEqual(f.prompts, []);
});

test("冷却优先于等待低位，结束时仍在高位不反复重建，显式零冷却生效", async () => {
  const f = rotation();
  Object.assign(f.input.entry, { rotationAwaitingLow: true, lastRotationAt: 0 });
  f.now = 59_999;
  await f.prepare();
  f.now++;
  await f.prepare();
  assert.deepEqual(f.events, [deferred("cooldown", high), deferred("awaiting_low", high)]);
  assert.ok(!f.steps.includes("nonce"));
  f.input.entry.rotationAwaitingLow = false;
  f.input.entry.lastRotationAt = f.now;
  f.input.options.contextRotateCooldownMs = 0;
  await f.prepare();
  assert.equal(f.prompts.length, 1);
});

test("持有工具、等待恢复和不可重建的历史在采样前推迟，原因顺序固定", async () => {
  for (const [patch, reason] of [
    [{ entry: { jamId: "old", heldTool: true }, recoveredWaiting: true }, "pending_tools"],
    [{ recoveredWaiting: true, incremental: true }, "waiting_recovered"],
    [{ incremental: true, key: "" }, "incremental"],
    [{ key: "" }, "unverified_mapping"],
    [{ acquired: { isCurrent: () => false } }, "unverified_mapping"],
    [{ acquired: undefined }, "unverified_mapping"],
    [{ historyComplete: false }, "incomplete_history"],
    [{ messages: [echo] }, "incomplete_history"],
  ]) {
    const f = rotation();
    Object.assign(f.input, patch);
    await f.prepare();
    assert.deepEqual(f.steps, ["pending"]);
    assert.deepEqual(f.events, [deferred(reason)]);
  }
});

test("历史不完整但显式预警时仍采样，先告警再推迟，不能解除等待低位", async () => {
  const f = rotation({ contextRotateTokens: 90, contextWarnTokens: 75 });
  f.input.historyComplete = false;
  f.input.entry.rotationAwaitingLow = true;
  f.usage.usedTokens = 75;
  await f.prepare();
  assert.equal(f.events[0].name, "context_usage_warning");
  assert.deepEqual(f.events[1], deferred("incomplete_history"));
  assert.equal(f.input.entry.rotationAwaitingLow, true);
  assert.equal(f.samples.length, 1);
});

test("采样前标记 error，达到绝对阈值后完整拼装、只读探测、再查 pending 才轮换", async () => {
  const f = rotation();
  f.usage.compactAtTokens = 95;
  await f.prepare();
  assert.deepEqual(f.samples, [{
    args: ["fixture", "org", "old", f.input.run.signal, "client"],
    before: { jamId: "old", status: "error" },
  }]);
  assert.deepEqual(f.input.run.contextBefore, { jamId: "old", status: "ok", usage: f.usage });
  assert.deepEqual(f.steps, ["pending", "usage", "current", "pending", "nonce", "probe", "pending", "start"]);
  assert.deepEqual(f.prompts, ["[CAPY USER#turn]\n开头\n\n[CAPY ASSISTANT#turn]\n上次答复\n\n[CAPY USER#turn]\n追问\n\n回合约束"]);
  assert.deepEqual(f.events, [{ name: "jam_rotation_start", fields: { oldJamId: "old", ...high } }]);
});

test("已确认 idle/failed 的持锁请求不再读状态。数字字符串可比较但采样保留 missing", async () => {
  for (const state of ["idle", "failed"]) {
    const f = rotation({ contextRotateEnabled: true });
    f.usage = { usedTokens: "90", compactAtTokens: 90 };
    f.input.probedState = state;
    await f.prepare();
    assert.equal(f.input.run.contextBefore.status, "missing");
    assert.ok(!f.steps.includes("probe"));
    assert.equal(f.prompts.length, 1);
  }
});

test("缺少接口、占用或可用阈值时保留原采样语义，不复位、不探测", async () => {
  for (const [mode, status] of [["absent", undefined], ["missing", "missing"], ["no-window", "ok"]]) {
    const f = rotation({ contextRotateEnabled: true });
    f.input.entry.rotationAwaitingLow = true;
    if (mode === "absent") delete f.input.options.app.getContextUsage;
    f.usage = mode === "missing" ? { windowTokens: 100 } : { usedTokens: 0 };
    await f.prepare();
    assert.equal(f.input.run.contextBefore?.status, status);
    assert.deepEqual(f.events, [deferred("usage_unavailable")]);
    assert.equal(f.input.entry.rotationAwaitingLow, true);
    assert.ok(!f.steps.includes("probe"));
  }
});

test("用量读取仅吞普通异常，取消与 CapyError 原样上抛，纯预警不写推迟日志", async () => {
  const plain = rotation();
  plain.error = new Error("read");
  await plain.prepare();
  assert.deepEqual(plain.input.run.contextBefore, { jamId: "old", status: "error" });
  assert.deepEqual(plain.steps, ["pending", "usage", "current", "pending"]);
  assert.deepEqual(plain.events, [deferred("usage_unavailable")]);
  for (const error of [
    new DOMException("cancel", "AbortError"), Object.assign(new Error("cancel"), { name: "AbortError" }),
    new CapyError("upstream_unavailable", "usage"),
  ]) {
    for (const warnOnly of [false, true]) {
      const f = rotation(warnOnly ? { contextWarnTokens: 80 } : undefined);
      f.error = error;
      await assert.rejects(f.prepare(), e => e === error);
      assert.deepEqual(f.steps, ["pending", "usage"]);
      assert.deepEqual(f.events, warnOnly ? [] : [deferred("usage_error")]);
      assert.deepEqual(f.input.run.contextBefore, { jamId: "old", status: "error" });
    }
  }
});

test("用量返回后映射已变，立即上抛，不检查阈值或启动探测", async () => {
  const f = rotation();
  const error = new CapyError("invalid_request", "stale");
  f.input.assertCurrent = () => { throw error; };
  await assert.rejects(f.prepare(), e => e === error);
  assert.deepEqual(f.steps, ["pending", "usage"]);
  assert.deepEqual(f.events, []);
});

test("已有 pending 只推迟，用量或探测期间新到工具则拒绝发送", async () => {
  for (const at of [1, 2, 3]) {
    const f = rotation();
    f.pendingAt = at;
    if (at === 1) await f.prepare();
    else await assert.rejects(f.prepare(), {
      kind: "upstream_unavailable", message: "会话有新到的工具调用，请先处理工具结果",
    });
    assert.deepEqual(f.events, [deferred("pending_tools")]);
    assert.equal(f.steps.includes("usage"), at > 1);
    assert.equal(f.steps.includes("probe"), at === 3);
    assert.deepEqual(f.prompts, []);
  }
});

test("轮换禁止裁剪，超过上限在读取线程之前推迟，恰好等于上限可轮换", async () => {
  const f = rotation();
  f.input.promptInstruction = "";
  f.input.messages = [user("x".repeat(PROMPT_CHAR_LIMIT + 1))];
  await f.prepare();
  assert.deepEqual(f.events, [deferred("prompt_limit", high)]);
  assert.ok(!f.steps.includes("probe"));
  f.input.messages = [user("x".repeat(PROMPT_CHAR_LIMIT))];
  await f.prepare();
  assert.equal(f.prompts[0].length, PROMPT_CHAR_LIMIT);
});

test("状态读取异常不能按用量错误吞掉，非 idle/failed 状态必须要求再次探测", async () => {
  const failed = rotation();
  failed.probeError = new Error("read");
  await assert.rejects(failed.prepare(), e => e === failed.probeError);
  assert.deepEqual(failed.events, [deferred("probe_error")]);
  for (const state of ["busy", "running", "waiting", "offline", "missing", "unknown"]) {
    const f = rotation();
    f.state = state;
    const { kind, message, hint } = threadUnavailable(state);
    await assert.rejects(f.prepare(), { kind, message, hint });
    assert.equal(f.input.entry.needsProbe, true);
    assert.deepEqual(f.events, [deferred("thread_state", { ...high, state })]);
    assert.deepEqual(f.prompts, []);
  }
});

const call = { ...echo, toolCalls: [{ name: "read" }] };
const result = { role: "tool", toolCallId: "one", content: "结果" };

test("仅剥离连续的开头文本回声，不剥离工具调用、内部答复或原始数组", () => {
  const messages = [echo, { ...echo, toolCalls: [] }, call, result, echo, user("追问")];
  assert.deepEqual(stripLeadingAssistantEcho(messages), [call, result, echo, user("追问")]);
  assert.equal(messages.length, 6);
  assert.deepEqual(stripLeadingAssistantEcho([echo]), []);
  assert.deepEqual(stripLeadingAssistantEcho([]), []);
  assert.deepEqual(stripLeadingAssistantEcho(history), history);
});

test("纯用户增量保留原文及附件占位，混合角色与空白不冒充用户原文", () => {
  assert.equal(extractUserFollowupText([
    user("  第一行  "), user(" "), user([{ type: "input_text", text: "第二行" }, { type: "image", name: "图" }]),
  ]), "第一行\n\n第二行\n[图片: 图]");
  for (const messages of [[], [user(" ")], [echo, user("追问")], [user("问题"), result]])
    assert.equal(extractUserFollowupText(messages), "");
});

function turn(overrides = {}) {
  return buildTurnPrompt({
    request: { messages: history }, run: {}, reused: true, entry: { toolHash: "" },
    deltaMessages: history.slice(1), ids: { uuid: () => "turn" }, ...overrides,
  });
}

test("完整与增量提示词共用原下标事实，跳过通知和回声后只提取用户原文", () => {
  const notice = user("<task_notification>done</task_notification>");
  const messages = [history[0], echo, notice, history[2]];
  const facts = buildTurnInput(messages);
  const guarded = messages.slice();
  guarded[2] = { ...notice, get content() { assert.fail("重复解析已过滤的通知"); } };
  for (const reused of [true, false]) {
    const options = list => ({ request: { messages: list }, deltaMessages: list.slice(1), toolBridgeHub: {}, reused });
    const expected = turn(options(messages));
    assert.doesNotMatch(expected.prompt, /task_notification/u);
    if (reused) assert.equal(expected.prompt, "追问");
    assert.deepEqual(turn({ ...options(guarded), facts }), expected);
    assert.deepEqual(turn({ ...options(guarded), run: { turnInput: facts } }), expected);
    assert.deepEqual(turn({ ...options(messages), facts: facts.slice(1) }), expected);
  }
  const followup = [{ content: "追问", get role() { assert.fail("重复判定追问角色"); } }];
  assert.equal(extractUserFollowupText(followup, facts.slice(-1)), "追问");
  assert.equal(extractUserFollowupText([history[2]], facts), "追问");
});

test("增量与原始尾段等长但内容不同或下标不连续时，按实际消息选择可见正文", () => {
  const notice = user("<task_notification>done</task_notification>");
  const messages = [history[0], echo, notice, history[2]];
  const facts = buildTurnInput(messages);
  for (const deltaMessages of [[history[0], notice], [user("替换"), notice], [history[2], echo, notice, history[0]]]) {
    const args = { request: { messages }, toolBridgeHub: {}, deltaMessages };
    const expected = turn({ ...args, request: { messages: deltaMessages } });
    assert.deepEqual(turn({ ...args, facts }), expected);
    assert.doesNotMatch(expected.prompt, /task_notification/u);
    assert.match(expected.prompt, /开头|替换/u);
  }
});

test("续聊附件按全量下标排除紧随工具的图片回声，保留用户附件标签", () => {
  const messages = [history[0], result, user([{ type: "image_url", url: "data:image/png;base64,AA==" }]),
    user([{ type: "text", text: "[图片: question.png]" }]), history[2]];
  const facts = buildTurnInput(messages);
  const scope = (list, facts) => selectAttachmentScope({
    messages: list, deltaMessages: list.slice(2), reused: true, sidechat: { opening: false }, facts,
  });
  const expected = { deltaStart: 2, selectedIndexes: new Set([3, 4]) };
  assert.deepEqual(scope(messages), expected);
  assert.deepEqual(scope(messages, facts.slice(1)), expected);
  const guarded = messages.map(m => ({ ...m, get content() { assert.fail("重复判定附件范围"); } }));
  assert.deepEqual(scope(guarded, facts), expected);
});

test("新建使用完整历史和合并指令，预建切换提示词优先且保留原映射、无需新 nonce", () => {
  const fresh = turn({ reused: false, entry: null, promptInstruction: "约束", turnInstruction: "约束", compactionNotice: "变更" });
  assert.deepEqual(fresh, {
    prompt: "[CAPY USER#turn]\n开头\n\n[CAPY ASSISTANT#turn]\n上次答复\n\n[CAPY USER#turn]\n追问\n\n约束",
    reused: false, entry: null,
  });
  for (const prompt of ["候选", ""]) {
    const entry = { jamId: "old" };
    const next = turn({ reused: false, entry, transition: { prompt }, ids: { uuid: assert.fail } });
    assert.equal(next.entry, entry);
    assert.equal(next.prompt, prompt);
    assert.equal(next.reused, false);
  }
});

test("普通复用剥离回声，显式增量不剥离，工具与混合消息按原角色构造摘要", () => {
  assert.equal(turn().prompt, "追问");
  assert.equal(turn({ run: { deltaInput: true } }).prompt, "- [assistant] 上次答复\n- [user] 追问");
  assert.equal(turn({ deltaMessages: [echo, call, result, user("问题")] }).prompt,
    "- [assistant 发起了工具调用] read\n- [assistant] 上次答复\n- [tool 结果] tool_call_id=one：结果\n- [user] 问题");
  assert.equal(turn({ deltaMessages: [user(" ")] }).prompt, "- [user] ");
  assert.equal(turn({ deltaMessages: [echo], compactionNotice: "变更" }).prompt, "变更");
});

test("工具回填优先于撤销、空增量和回合指令，原生主轨不添加旧信封", () => {
  const entry = { toolHash: "old" };
  assert.deepEqual(turn({ continuation: true, entry, deltaMessages: [], turnInstruction: "禁止追加" }),
    { prompt: "", reused: true, entry });
  assert.equal(turn({ continuation: true, compactionNotice: "变更" }).prompt, "变更");
  const request = { messages: history, tools: [{ name: "read" }] };
  assert.equal(turn({ nativeBridgePrimary: true, entry, request, turnInstruction: "约束" }).prompt, "追问\n\n约束");
});

test("中断恢复只带新增用户原文，超时恢复在压缩提醒前，回合指令在末尾", () => {
  assert.match(HISTORY_RECOVERY_INSTRUCTION, /不要重复执行.*本轮禁止使用工具/);
  assert.equal(HISTORY_RECOVERY_NOTICE, "\n\n（对话已恢复。上次工具操作可能已生效，请先核实结果，避免重复执行。）");
  const interrupted = turn({ interruptedRecovery: {}, entry: { toolHash: "old" }, turnInstruction: "约束" });
  assert.equal(interrupted.prompt, HISTORY_RECOVERY_INSTRUCTION + "\n\n追问\n\n约束");
  assert.equal(turn({ interruptedRecovery: {}, deltaMessages: [result] }).prompt, HISTORY_RECOVERY_INSTRUCTION + "\n\n");
  assert.equal(turn({ timedOutRecovery: {}, compactionNotice: "历史有变", turnInstruction: "约束" }).prompt,
    "上一次工具调用已达到本地等待上限。操作可能已执行，结果无法确认。请先核实文件或进程状态，不要重复执行旧操作。以下是本轮新增问题。\n\n历史有变\n\n追问\n\n约束");
});

test("旧信封工具表变化才追加完整指令，不变时仅提醒，未声明工具时不追加", () => {
  const tools = {
    request: { messages: history, tools: [{ name: "read" }] },
    toolInstruction: "工具表", toolHash: "new", turnInstruction: "约束",
  };
  assert.equal(turn(tools).prompt, "追问\n\n工具表\n\n约束");
  assert.equal(turn({ ...tools, entry: { toolHash: "new" } }).prompt,
    '追问\n\n提醒：Capy 原生工具已禁用；请只用 JSON 信封 {"tool_calls":[...]} 调用客户端工具。\n\n约束');
  assert.equal(turn({ ...tools, request: { messages: history } }).prompt, "追问\n\n约束");
});

test("工具撤销时完整历史重建并清空条目，引用、增量和记忆换位继续原线程", () => {
  const entry = { toolHash: "old" };
  const fresh = turn({ entry, compactionNotice: "变更" });
  assert.deepEqual(fresh, turn({ reused: false, entry: null }));
  for (const mode of [{ run: { reuseEntry: entry } }, { run: { deltaInput: true } }, { historyKind: "memory_shift" }]) {
    const next = turn({ ...mode, entry, deltaMessages: [user("追问")] });
    assert.equal(next.entry, entry);
    assert.equal(next.reused, true);
    assert.equal(next.prompt, "追问\n\n（本轮未提供客户端工具，请直接回答。）");
  }
  assert.equal(turn({ entry, run: { reuseEntry: entry }, deltaMessages: [] }).prompt,
    "\n\n（本轮未提供客户端工具，请直接回答。）");
});

test("空增量按原始条数判定。显式引用优先报错，未指定会话则可重建", () => {
  for (const run of [{}, { deltaInput: true }])
    assert.deepEqual(turn({ deltaMessages: [], run }), turn({ reused: false, entry: null }));
  const delta = { deltaInput: true, conversation: { conversationId: "one" } };
  for (const [run, source] of [[delta, "conversation"], [{ ...delta, reuseEntry: {} }, "previous_response_id"]]) {
    assert.throws(() => turn({ run, deltaMessages: [] }), {
      name: "CapyError", kind: "invalid_request", message: source + " 对应的线程当前不可复用，请重发完整对话历史",
    });
  }
  assert.equal(turn({ deltaMessages: [echo] }).reused, true);
});

test("复用增量先拼提醒与指令后兜底裁剪，保留头尾", () => {
  const { prompt } = turn({
    deltaMessages: [user("x".repeat(PROMPT_CHAR_LIMIT))], compactionNotice: "开头", turnInstruction: "结尾",
  });
  assert.equal(prompt.length, PROMPT_CHAR_LIMIT);
  assert.ok(prompt.startsWith("开头\n\n") && prompt.endsWith("\n\n结尾"));
  assert.match(prompt, /已省略中间/);
});

test("普通附件按未剥离回声的增量起点取值，降级重建与发送缺失后的全量补传从零开始", () => {
  const input = { messages: history, deltaMessages: history.slice(1) };
  const run = { fileEntries: [
    { file: "旧", messageIndex: 0 }, { file: "回声", messageIndex: 1 }, null,
    { file: "新", messageIndex: 2 }, { file: "未定位", messageIndex: -1 }, { messageIndex: 2 },
  ] };
  const scope = selectAttachmentScope({ ...input, reused: true });
  assert.deepEqual(scope, { selectedIndexes: undefined, deltaStart: 1 });
  assert.deepEqual(filterSuppliedFiles(run, scope.deltaStart, scope.selectedIndexes), ["回声", "新", "未定位"]);
  const rebuilt = turn({ entry: { toolHash: "old" } });
  assert.deepEqual(selectAttachmentScope({ ...input, reused: rebuilt.reused }), { selectedIndexes: undefined, deltaStart: 0 });
  assert.deepEqual(filterSuppliedFiles(run, 0, scope.selectedIndexes), ["旧", "回声", "新", "未定位"]);
});

test("中断、超时、历史恢复、记忆换位依次优先。索引集保留插入顺序，附件按输入顺序过滤", () => {
  const input = {
    interruptedRecovery: { indexes: new Set([4, 1]) }, timedOutRecovery: { indexes: new Set([3]) },
    historyRecovery: { indexes: new Set([0, 2]) }, memoryTurn: { indexes: [2, 4, 2] },
  };
  const run = { fileEntries: [-1, 0, 1, 2, 3, 4].map(messageIndex => ({ messageIndex, file: "f" + messageIndex })) };
  for (const [key, start, files] of [
    ["interruptedRecovery", 4, ["f1", "f4"]], ["timedOutRecovery", 3, ["f3"]],
    ["historyRecovery", 0, ["f0", "f2"]], ["memoryTurn", 2, ["f2", "f4"]],
  ]) {
    const { deltaStart, selectedIndexes } = selectAttachmentScope({ ...input, reused: key !== "historyRecovery" });
    assert.equal(deltaStart, start);
    if (key === "memoryTurn") assert.deepEqual(selectedIndexes, new Set([2, 4]));
    else assert.equal(selectedIndexes, input[key].indexes);
    assert.deepEqual(filterSuppliedFiles(run, start, selectedIndexes), files);
    assert.deepEqual(filterSuppliedFiles(run, 0, selectedIndexes), files);
    delete input[key];
  }
});

test("无索引时兼容旧 files，存在选择集或显式空 fileEntries 时不混入全量附件", () => {
  const files = ["旧", "新"];
  assert.equal(filterSuppliedFiles({ files }, 2), files);
  assert.deepEqual(filterSuppliedFiles({}, 0), []);
  assert.deepEqual(filterSuppliedFiles({ fileEntries: [], files }, 0), []);
  assert.deepEqual(filterSuppliedFiles({ files }, 0, new Set([1])), []);
  const scope = selectAttachmentScope({ memoryTurn: { indexes: [] } });
  assert.deepEqual(scope, { selectedIndexes: new Set(), deltaStart: undefined });
  assert.deepEqual(filterSuppliedFiles({ fileEntries: [{ file: "新", messageIndex: 2 }] },
    scope.deltaStart, scope.selectedIndexes), []);
});

for (const held of [false, true]) {
  test(held ? "工具绑定冲突后关闭旧流不误中断下一轮" : "结算异常交付错误帧时已解锁，旧流稍后关闭不会释放下一轮的锁", async () => {
    const conversations = new ConversationRegistry();
    const interrupts = [];
    const chat = new ChatUseCase({
      conversations, clock: { now: Date.now }, ids: { uuid: () => "turn", ulid: () => "turn" },
      device: { ensure: async () => ({ id: "device" }) },
      app: {
        sessionJwt: async () => "fixture",
        createJam: async () => ({ id: "jam", primaryMachine: { kind: "device" }, ask: null }),
        sendMessage: async () => ({}),
        interruptJam: async (_, org, id) => interrupts.push(id),
      },
      realtime: { async *stream() {
        yield { type: "delta", text: echo.content };
        yield { type: "done" };
      } },
    });
    const key = "turn-key";
    const stream = (messages, tools) => chat.stream({ accountId: "fixture", orgId: "org", clerk: { sessionId: "session" } },
      { model: "model", messages, tools }, { conversationKey: key });
    for await (const event of stream(history.slice(0, 1))) {
      if (event.type === "error") throw event.error;
    }
    const original = conversations.get(key);
    const error = new CapyError("upstream_unavailable", "保存失败");
    conversations.bindIfCurrent = () => {
      if (held) return false;
      throw error;
    };
    if (held) {
      chat.options.toolBridge = {
        register: () => ({}), failAll() {}, pendingFor: () => [], contextOf: () => ({}),
        sessionFor: () => ({ queue: [{ type: "held_tool", calls: [{ id: "z", name: "read" }] }] }),
        closeSession() {}, unregister() {}, callsForDelivery: (id, calls) => calls,
      };
    }
    const events = stream(history, held ? [{ type: "function", function: { name: "read" } }] : undefined);
    let next;
    try {
      if (held) {
        const event = (await events.next()).value;
        assert.equal(event.type, "error");
        assert.match(event.error.message, /未交付本轮工具/);
      } else {
        assert.equal((await events.next()).value.type, "delta");
        assert.equal((await events.next()).value.error, error);
      }
      next = await conversations.acquire(key);
      assert.equal(next.entry, original);
      assert.equal(next.busy, false, "收到错误帧时旧请求仍占用会话锁");
      await events.return();
      assert.ok(next.isCurrent());
      assert.deepEqual(interrupts, [], "旧流关闭后不得中断已经重新取锁的 jam");
    } finally {
      await events.return();
      next?.release();
    }
  });
}

const heldCalls = [{ id: "z", name: "read" }, { id: "a", name: "list" }];

function finalizer(options = {}) {
  const events = [];
  const context = { clientRoot: "active" };
  const messages = options.messages ?? history;
  const digests = messageDigestsOf(messages);
  const first = digests.slice(0, 1);
  const entry = {
    key: "key", jamId: "jam", generation: 7, sentCount: 1, prefixHash: hashDigests(first),
    replyHash: replyDigest(echo), sentHistory: sentHistoryOf(messages, first), rewindPoints: [],
  };
  const f = { context, events, digests, current: entry };
  const conversations = {
    get(key) { events.push(["get", key]); return f.current; },
    bindIfCurrent(key, candidate, patch) {
      events.push(["update", key]);
      if (candidate !== f.current) return false;
      f.patch = patch;
      Object.assign(candidate, patch);
      return true;
    },
    bind(key, patch) {
      events.push(["bind", key]);
      f.patch = patch;
      return f.current = { key, generation: 8, ...patch };
    },
    bindResponse(id, candidate) {
      events.push(["response", id]);
      f.response = candidate;
    },
    commitInterruptedTurn(candidate, patch, id) {
      events.push(["commit", id]);
      f.patch = patch;
      Object.assign(candidate, patch);
      return true;
    },
    dropIfCurrent(key, candidate) {
      events.push(["drop", key]);
      if (candidate === f.current) candidate.dropped = true;
    },
  };
  const ctx = {
    turn: { completedNormally: true }, run: { responseId: "r" }, thread: { id: "jam" },
    entry, key: entry.key, acquired: { entry, busy: false, isCurrent: () => true },
    reused: true, reuseAllowed: true, startGeneration: 7, release: () => events.push("release"),
    conversations, clock: { now: () => 123 }, messages, inputDigests: () => digests,
    deltaMessages: messages.slice(1), historyComplete: true, historyKind: "matched", declaredScope: "key",
    account: "account", orgId: "org", modelId: "model", targetKey: "device", target: { deviceId: "device" },
    useHeadless: true, toolHash: "tools", replyText: "答复", toolBridgeHub: { contextOf: () => context },
    bridgeClientRoot: "fallback", attachmentTypes: new Map([["image", "image/png"]]),
    offersByEntry: new WeakMap(), attachmentTypesByEntry: new WeakMap(), ...options,
  };
  return Object.assign(f, { ctx, finalize: () => finalizeTurnThread(ctx) });
}

test("结算只提交一次，复用更新答复、前缀、回退点和附件，普通答复清除旧工具记录", () => {
  const f = finalizer();
  const { entry, offersByEntry, attachmentTypesByEntry, attachmentTypes } = f.ctx;
  const previous = entry.prefixHash;
  offersByEntry.set(entry, {});
  f.finalize();
  f.ctx.keepForError = true;
  f.finalize();
  assert.deepEqual(f.events, [["update", "key"], ["response", "r"], "release"]);
  assert.equal(f.response, entry);
  assert.equal(offersByEntry.has(entry), false);
  assert.equal(attachmentTypesByEntry.get(entry), attachmentTypes);
  assert.deepEqual(f.patch, {
    modelId: "model", toolHash: "tools", needsProbe: false, heldTool: false, toolRecovery: undefined,
    replyHash: replyDigest({ role: "assistant", content: "答复" }), lastUsed: 123, rotationHistoryComplete: true,
    sentCount: 3, prefixHash: hashDigests(f.digests), previousPrefixHash: previous,
    sentHistory: sentHistoryOf(history, f.digests, "fallback"), msgDigests: f.digests,
    rewindPoints: [{ count: 2, hash: hashDigests(f.digests.slice(0, 2)), question: f.digests[2] }],
  });
});

test("层叠调用在写入前即被拦截，放弃线程按键丢弃或只标记无键条目", () => {
  const f = finalizer();
  f.ctx.clock.now = () => { f.finalize(); return 123; };
  f.finalize();
  assert.deepEqual(f.events, [["update", "key"], ["response", "r"], "release"]);
  for (const mode of ["key", "unkeyed", "new", "dropped"]) {
    const g = finalizer({ key: mode === "unkeyed" ? "" : "key", reused: mode !== "new" });
    g.ctx.turn.abandonThread = true;
    g.ctx.entry.dropped = mode === "dropped";
    g.finalize();
    assert.deepEqual(g.events, mode === "key" ? [["drop", "key"], "release"] : ["release"]);
    assert.equal(g.ctx.entry.dropped, mode !== "new");
    assert.equal(g.ctx.attachmentTypesByEntry.has(g.ctx.entry), false);
  }
});

test("复用交付按调用编号排序建立检查点，保留工具原顺序、当前根目录和响应归属", () => {
  const f = finalizer({ keepForTool: true, calls: heldCalls, returnBatch: {} });
  const deliveries = new Map(heldCalls.map(({ id }, i) => [id, { generation: Symbol(), deliveryId: i + 1 }]));
  f.context.pending = new Map([...deliveries].map(([id, proof]) => [id, { ...proof, callId: id, params: {} }]));
  f.finalize();
  const { entry, toolBridgeHub, offersByEntry } = f.ctx;
  const ids = new Set(["z", "a"]);
  assert.deepEqual(entry.toolRecovery, {
    batchHash: hashDigests(["a", "z"]), rootHash: hashDigests(["active"]), timedOut: false,
    count: 2, sentCount: 3, prefixHash: entry.prefixHash,
  });
  assert.deepEqual(entry.rewindPoints, []);
  assert.equal(entry.needsProbe, true);
  assert.equal(entry.heldTool, true);
  assert.equal(entry.replyHash, replyDigest({ role: "assistant", content: "答复", toolCalls: heldCalls }));
  assert.deepEqual(f.context.recoveryOffer, { entry, checkpoint: entry.toolRecovery, ids });
  assert.deepEqual(offersByEntry.get(entry), {
    hub: toolBridgeHub, ids, deliveries, clientRoot: "active", jamId: "jam", generation: 7,
    prefixHash: entry.prefixHash, sentCount: 3, responseId: "r",
  });
  assert.deepEqual(heldCalls.map(call => call.id), ["z", "a"]);
  assert.equal(f.response, entry);
});

test("工具检查点限制在声明范围内的非增量 1 至 128 个调用，缺少桥目录使用客户端目录", () => {
  const calls = Array.from({ length: 129 }, (_, i) => ({ id: String(i), name: "read" }));
  for (const patch of [{ declaredScope: undefined }, { incremental: true }, { calls }, { calls: [] }]) {
    const f = finalizer({ keepForTool: true, calls: heldCalls, ...patch });
    f.finalize();
    assert.equal(f.patch.toolRecovery, undefined);
    assert.equal(f.ctx.offersByEntry.has(f.ctx.entry), true);
    assert.equal(f.patch.sentCount, 3);
    if (patch.incremental) assert.equal(f.patch.sentHistory, undefined);
  }
  const f = finalizer({ keepForTool: true, calls: calls.slice(1) });
  delete f.context.clientRoot;
  f.finalize();
  assert.equal(f.patch.toolRecovery.count, 128);
  assert.equal(f.patch.toolRecovery.rootHash, hashDigests(["fallback"]));
});

test("失败保留旧答复和前缀，仅整批已结算时保存中断位置并清空回退点，工具错误标记参与摘要", () => {
  const messages = [user("任务"), { role: "system", content: "变化" }, { ...result, isError: true }];
  for (const batchSettled of [false, true]) {
    const f = finalizer({ messages, keepForError: true, bridge: { batchSettled } });
    const prior = { count: 1, timedOut: false };
    f.ctx.entry.toolRecovery = prior;
    f.finalize();
    assert.deepEqual(f.events, [["update", "key"], "release"]);
    assert.equal(f.patch.replyHash, replyDigest(echo));
    assert.equal(f.patch.needsProbe, true);
    assert.equal(f.patch.rotationHistoryComplete, false);
    if (batchSettled) {
      assert.equal(f.patch.rewindPoints, undefined);
      assert.deepEqual(f.patch.toolRecovery, { ...prior, interrupted: {
        count: 2, hash: hashDigests([f.digests[0], "error-" + f.digests[2]]), attempted: false,
      } });
      assert.equal(prior.interrupted, undefined);
    } else {
      assert.deepEqual(f.patch.rewindPoints, f.ctx.entry.rewindPoints);
      assert.equal(f.patch.toolRecovery, prior);
    }
  }
});

test("中断恢复将目录和新前缀随响应引用一次性提交，失锁或保存失败不改走普通绑定", () => {
  for (const mode of ["ok", "stale", "failed"]) {
    const f = finalizer({ incremental: true, interruptedRecovery: { point: { rootHash: "root" } } });
    if (mode === "stale") f.ctx.acquired.isCurrent = () => false;
    if (mode === "failed") f.ctx.conversations.commitInterruptedTurn = () => {
      f.events.push(["commit", "r"]);
      return false;
    };
    if (mode === "ok") {
      f.finalize();
      assert.equal(f.patch.recoveryRootHash, "root");
      assert.equal(f.patch.prefixHash, hashDigests(f.digests));
      assert.equal(f.patch.sentHistory.count, 3);
    } else {
      assert.throws(f.finalize, {
        kind: "upstream_unavailable", hint: "", message: "恢复问题已发送，但未能保存答复记录。请核对原会话和工具状态，避免重复提交。",
      });
      assert.equal(f.ctx.entry.sentCount, 1);
      f.finalize();
    }
    assert.deepEqual(f.events, mode === "stale" ? ["release"] : [["commit", "r"], "release"]);
  }
});

test("增量清除派生历史，只有带完整前缀的超时恢复才推进；派生更新不保存普通历史", () => {
  for (const includesPrefix of [true, false]) {
    const f = finalizer({ incremental: true, timedOutRecovery: { includesPrefix } });
    f.ctx.entry.derived = { old: true };
    f.finalize();
    assert.equal(f.ctx.entry.derived, undefined);
    assert.equal(f.ctx.entry.sentCount, includesPrefix ? 3 : 1);
    assert.equal("prefixHash" in f.patch, includesPrefix);
    assert.equal("previousPrefixHash" in f.patch, false);
  }
  const snapshot = { question: "digest" };
  const f = finalizer({ derived: { snapshot } });
  f.finalize();
  assert.equal(f.patch.derived, snapshot);
  assert.equal(f.patch.sentHistory, undefined);
  assert.equal(f.patch.rewindPoints, undefined);
  assert.equal("previousPrefixHash" in f.patch, false);
});

test("无键复用原位更新，历史换位清空回退点，其他历史种类不产生新回退点", () => {
  for (const historyKind of ["memory_shift", "reconciled", "system_shift"]) {
    const f = finalizer({ key: "", historyKind, run: { toolCallDetected: true } });
    f.ctx.entry.prefixHash = hashDigests(f.digests);
    f.finalize();
    assert.equal(f.ctx.entry.sentCount, 3);
    assert.equal(f.ctx.entry.needsProbe, true);
    assert.equal("previousPrefixHash" in f.ctx.entry, false);
    assert.equal(f.ctx.entry.rewindPoints?.length,
      historyKind === "memory_shift" ? 0 : historyKind === "system_shift" ? 1 : undefined);
    assert.deepEqual(f.events, ["release"]);
  }
});

test("新建在原占位条目上绑定，错误记录截去最后一条并与摘要同步，空历史不下溢", () => {
  for (const messages of [history, history.slice(0, 1), []]) {
    const f = finalizer({ messages, reused: false, keepForError: true, thread: { id: "new" } });
    f.finalize();
    const digests = f.digests.slice(0, -1);
    assert.deepEqual(f.events, [["get", "key"], ["update", "key"], "release"]);
    assert.equal(f.patch.sentCount, digests.length);
    assert.deepEqual(f.patch.msgDigests, digests);
    assert.equal(f.patch.prefixHash, hashDigests(digests));
    assert.deepEqual(f.patch.sentHistory, sentHistoryOf(messages, digests, "fallback"));
    assert.equal(f.patch.rewindPoints, undefined);
    assert.equal(f.patch.replyHash, "");
    assert.equal(f.patch.rotationHistoryComplete, false);
    assert.equal(f.patch.needsProbe, true);
    assert.equal(f.ctx.entry.jamId, "new");
  }
});

test("新建无键用响应编号兜底，不替代新代次，不在错误、禁用或缺少注册表时建映射", () => {
  const f = finalizer({ reused: false, key: "", entry: null, acquired: null, run: { responseId: "r", needsProbe: true } });
  f.current = undefined;
  f.finalize();
  assert.deepEqual(f.events, [["get", "resp:r"], ["bind", "resp:r"], ["response", "r"], "release"]);
  assert.equal(f.response, f.current);
  assert.equal(f.ctx.attachmentTypesByEntry.get(f.current), f.ctx.attachmentTypes);
  assert.deepEqual(f.patch, {
    accountKey: "account", orgId: "org", modelId: "model", jamId: "jam", targetKey: "device",
    target: { deviceId: "device" }, useHeadless: true, toolHash: "tools", needsProbe: true, heldTool: false,
    lastUsed: 123, replyHash: replyDigest({ role: "assistant", content: "答复" }), rotationHistoryComplete: true,
    toolRecovery: undefined, sentCount: 3, msgDigests: f.digests, prefixHash: hashDigests(f.digests),
    sentHistory: sentHistoryOf(history, f.digests, "fallback"), rewindPoints: [], derived: undefined,
  });
  const stale = finalizer({ reused: false, startGeneration: 6 });
  stale.finalize();
  assert.deepEqual(stale.events, [["get", "key"], "release"]);
  for (const patch of [{ key: "", keepForError: true }, { key: "", run: {} }, { reuseAllowed: false }, { conversations: null }]) {
    const g = finalizer({ reused: false, ...patch });
    g.finalize();
    assert.deepEqual(g.events, ["release"]);
  }
});

test("新建失败不越过原占位强行绑定，复用失败也必须先解锁再报告未交付", () => {
  for (const reused of [true, false]) {
    const f = finalizer({ reused, keepForTool: true, calls: heldCalls });
    f.ctx.conversations.bindIfCurrent = () => false;
    assert.throws(f.finalize, {
      kind: "invalid_request", message: "会话已被其他请求更新，未交付本轮工具。请先核对执行状态",
    });
    assert.equal(f.events.at(-1), "release");
    f.finalize();
    assert.deepEqual(f.events, reused ? ["release"] : [["get", "key"], "release"]);
    assert.equal(f.ctx.offersByEntry.has(f.ctx.entry), false);
    assert.equal(f.ctx.attachmentTypesByEntry.has(f.ctx.entry), false);
  }
});

test("丢弃、跨线程或空附件不能覆盖旧附件表，已丢弃条目不绑定响应", () => {
  for (const mode of ["dropped", "other", "empty"]) {
    const f = finalizer();
    const { entry, attachmentTypesByEntry } = f.ctx;
    const prior = new Map([["old", "image/png"]]);
    attachmentTypesByEntry.set(entry, prior);
    if (mode === "dropped") entry.dropped = true;
    if (mode === "other") f.ctx.thread.id = "other";
    if (mode === "empty") f.ctx.attachmentTypes.clear();
    f.finalize();
    assert.equal(attachmentTypesByEntry.get(entry), prior);
    assert.equal(f.response, mode === "dropped" ? undefined : entry);
  }
});

test("切换成功只写候选条目的工具和附件，失败或放弃信号原样传给 finish", () => {
  for (const mode of ["tool", "done", "error", "abandon"]) {
    const f = finalizer({ keepForTool: mode === "tool", keepForError: mode === "error",
      calls: mode === "tool" ? heldCalls : undefined, thread: { id: "candidate" } });
    const { turn, entry, attachmentTypes, attachmentTypesByEntry, offersByEntry } = f.ctx;
    turn.completedNormally = mode === "done";
    turn.abandonThread = mode === "abandon";
    const bound = { jamId: "candidate", generation: 8 };
    f.ctx.transition = {
      finish(id, outcome, bind) {
        f.events.push("finish");
        assert.equal(id, "candidate");
        assert.equal(outcome.completed, mode === "done");
        assert.equal(outcome.abandoned, mode === "error" || mode === "abandon");
        assert.equal(outcome.heldTool, mode === "tool");
        assert.equal(outcome.needsProbe, mode === "tool" || mode === "error");
        if (!outcome.abandoned) {
          bound.toolRecovery = outcome.toolRecovery;
          bind(bound);
        }
      },
    };
    f.finalize();
    f.finalize();
    assert.deepEqual(f.events, ["finish", "release"]);
    assert.equal(attachmentTypesByEntry.has(entry), false);
    assert.equal(attachmentTypesByEntry.get(bound), mode === "done" || mode === "tool" ? attachmentTypes : undefined);
    assert.equal(offersByEntry.has(bound), mode === "tool");
    assert.equal(offersByEntry.has(entry), false);
  }
});

test("切换抛错复位完成标记，检查点失败在交给 finish 前清理候选，均只结算一次", () => {
  for (const early of [true, false]) {
    const f = finalizer({ keepForTool: early, calls: early ? heldCalls : undefined });
    const error = new Error("transition");
    if (early) f.ctx.toolBridgeHub.contextOf = () => { throw error; };
    f.ctx.transition = {
      finish() { f.events.push("finish"); throw error; },
      fail(id) { assert.equal(id, "jam"); f.events.push("fail"); },
    };
    assert.throws(f.finalize, e => e === error);
    assert.equal(f.ctx.turn.completedNormally, false);
    f.finalize();
    assert.deepEqual(f.events, [early ? "fail" : "finish", "release"]);
  }
});

test("准备、丢弃、写入和后置通知异常原样传播，后续清理不能二次提交或重复释放", () => {
  for (const stage of ["clock", "digest", "drop", "bind", "response", "offer", "attachments"]) {
    const f = finalizer();
    const error = new Error(stage);
    const fail = () => { throw error; };
    const { conversations, turn } = f.ctx;
    if (stage === "clock") f.ctx.clock.now = fail;
    if (stage === "digest") f.ctx.inputDigests = fail;
    if (stage === "drop") {
      turn.abandonThread = true;
      conversations.dropIfCurrent = fail;
    }
    if (stage === "bind") conversations.bindIfCurrent = fail;
    if (stage === "response") conversations.bindResponse = fail;
    if (stage === "attachments") f.ctx.attachmentTypesByEntry.set = fail;
    if (stage === "offer") {
      f.ctx.keepForTool = true;
      f.ctx.calls = heldCalls;
      f.ctx.offersByEntry.set = fail;
    }
    assert.throws(f.finalize, e => e === error);
    const finished = [...f.events];
    f.finalize();
    assert.deepEqual(f.events, finished);
    assert.equal(f.events.filter(e => e === "release").length, 1);
  }
});

test("新建首批工具结算抛出普通异常后不回退到公开流或伪造成功", async () => {
  const conversations = new ConversationRegistry();
  const error = new Error("无法写入");
  conversations.bindIfCurrent = () => { throw error; };
  let fallback = 0;
  const chat = new ChatUseCase({
    conversations, clock: { now: Date.now }, ids: { uuid: () => "turn", ulid: () => "turn" },
    device: { ensure: async () => ({ id: "device" }) },
    app: {
      sessionJwt: async () => "fixture",
      createJam: async () => ({ id: "jam", primaryMachine: { kind: "device" }, ask: null }),
      interruptJam: async () => {},
    },
    realtime: {},
    toolBridge: {
      register: () => ({}), contextOf: () => ({}),
      sessionFor: () => ({ queue: [{ type: "held_tool", calls: heldCalls }] }),
      closeSession() {}, unregister() {}, callsForDelivery: (id, calls) => calls,
    },
    publicApi: { async *streamThread() { fallback++; throw new Error("意外回退"); } },
  });
  const events = chat.stream({ accountId: "fixture", orgId: "org", clerk: { sessionId: "session" } },
    { model: "model", messages: history, tools: [{ type: "function", function: { name: "read" } }] },
    { conversationKey: "turn-key" });
  const received = [];
  for await (const event of events) received.push(event);
  assert.equal(fallback, 0, "已经结算的工具请求不能回退到公开流");
  assert.deepEqual(received.map(e => e.type), ["error"]);
  assert.equal(received[0].error.message, error.message);
  assert.equal(conversations.get("turn-key"), undefined);
});

test("记忆换位使用已核实的记忆下标，新建派生会话只保存派生快照", () => {
  const memory = user("MNEMON RUNTIME MEMORY SNAPSHOT\n"
    + "Entry annotations default to importance=normal. Current instructions win. For old_text/oldText, use entry content only.\n\n"
    + "USER.md (user profile)\n记忆");
  const f = finalizer({ messages: [user("开头"), echo, memory, user("新问题")], historyKind: "memory_shift", memoryTurn: { memory: 2 } });
  f.finalize();
  assert.equal(f.patch.sentHistory.withoutMemory, hashDigests([f.digests[0], f.digests[1], f.digests[3]]));
  assert.equal(f.patch.sentHistory.rootHash, hashDigests(["fallback"]));
  assert.deepEqual(f.patch.rewindPoints, []);

  const snapshot = { offset: 2 };
  const g = finalizer({ reused: false, derived: { snapshot } });
  g.finalize();
  assert.equal(g.patch.derived, snapshot);
  assert.equal(g.patch.sentHistory, undefined);
  assert.equal(g.patch.rewindPoints, undefined);
});

test("真实轮换、回退和历史恢复与外层清理共享同一租约，成功和冲突均只释放一次", async () => {
  for (const kind of ["rotated", "rewind", "recovered"]) {
    for (const conflict of [false, true]) {
      const registry = new ConversationRegistry();
      const source = registry.bind("key", {
        accountKey: "account", jamId: "old", rewindPoints: [],
        recoveryAttempt: kind === "recovered" ? hashDigests(["candidate"]) : undefined,
      });
      const lease = await registry.acquire("key");
      let releases = 0;
      const release = onceRelease(() => { releases++; lease.release(); });
      const f = finalizer({ conversations: registry, entry: source, acquired: lease, reused: false,
        release, thread: { id: "candidate" } });
      const { clock, attachmentTypesByEntry, attachmentTypes, turn } = f.ctx;
      const point = { count: 2, hash: hashDigests(f.digests.slice(0, 2)), question: "prior" };
      source.rewindPoints = [point];
      f.ctx.transition = beginThreadTransition({
        kind, prompt: "候选", source, responseId: "r", options: { conversations: registry, clock },
        rewind: { point, question: f.digests[2] }, release, checkSource: () => assert.ok(lease.isCurrent()),
        hasPending: () => conflict, messages: history, digests: f.digests, clientRoot: "root", historyComplete: true,
      });
      try {
        if (conflict) {
          assert.throws(f.finalize, { kind: "upstream_unavailable" });
          assert.equal(turn.completedNormally, false);
          assert.equal(registry.getResponse("r"), undefined);
          assert.equal(registry.get("key"), source);
        } else {
          f.finalize();
          const bound = registry.getResponse("r");
          assert.equal(bound.jamId, "candidate");
          assert.equal(attachmentTypesByEntry.get(bound), attachmentTypes);
          assert.equal(registry.get("key"), kind === "rotated" ? bound : source);
        }
        assert.equal(releases, 1);
        f.finalize();
      } finally {
        release();
      }
      assert.equal(releases, 1);
      assert.equal(source.busy, false);
    }
  }
});
