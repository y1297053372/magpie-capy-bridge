import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { ConversationRegistry, hashMessages } from "../src/capy/application/conversation.mjs";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { StateFileLock } from "../src/capy/adapters/platform/state-file-lock.mjs";
import { ChatUseCase } from "../src/capy/application/chat.mjs";
import { accountKey } from "../src/capy/domain/account.mjs";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "capy-conversation-"));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

const owner = "sample";

test("跨宿主：旧实例收到普通问题时提前拒绝已替换的线程，零探测和投递", async t => {
  const dir = tempDir();
  t.after(() => cleanup(dir));
  const session = { uid: "test", orgId: "team" };
  const open = () => new ConversationRegistry({ store: new FileConversationStore({ dir }) });
  const a = open();
  const input = [{ role: "user", content: "initial" }];
  const entry = a.bind("k", { ...base, accountKey: accountKey(session), modelId: "m",
    useHeadless: true, sentCount: 1, prefixHash: hashMessages(input) });
  const b = open();
  assert.equal(a.replaceJamIfCurrent("k", entry, "replacement", {}, "recent"), true);
  let requests = 0;
  const chat = new ChatUseCase({ conversations: b, clock: { now: Date.now },
    app: { async getJam() { requests++; return { status: "idle" }; }, async sendMessage() { requests++; } },
    device: { async ensure() { return { id: "device" }; } },
    realtime: { async *stream() { yield { type: "delta", text: "ok" }; yield { type: "done" }; } },
    ids: { uuid: () => "local" } });
  t.mock.method(chat, "sessionJwt", async () => {});
  for (const extra of [{}, { reuseEntry: b.get("k"), deltaInput: true }]) {
    const messages = [...input, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
    await assert.rejects(Array.fromAsync(chat.stream(session, { model: "m", messages },
      { conversationKey: "k", ...extra })), e => e.status === 400 && /实例/u.test(e.message));
    assert.equal(b.get("k").busy, false);
  }
  assert.equal(requests, 0);
  assert.equal(open().getResponse("recent").jamId, "replacement");
});
const base = { accountKey: owner, orgId: "team", jamId: "original", sentCount: 2, prefixHash: "first" };
function hosts(t) {
  const dir = tempDir();
  t.after(() => cleanup(dir));
  const warnings = [];
  const open = () => new ConversationRegistry({
    store: new FileConversationStore({ dir }), onWarn: message => warnings.push(message),
  });
  const a = open();
  const first = a.bind("main", base);
  a.bindResponse("before", first);
  const b = open();
  return { a, b, first, stale: b.get("main"), open, dir, warnings, file: a.store.fileOf(owner) };
}

for (const change of ["advance", "rotate", "delete", "fork"]) {
  test("跨宿主：旧快照只更新另一会话时保留 " + change, t => {
    const { a, b, first, open } = hosts(t);
    if (change === "advance") {
      a.bindIfCurrent("main", first, { sentCount: 7, prefixHash: "second" });
      a.bindResponse("after", first);
    } else if (change === "delete") a.drop("main");
    else assert.ok(a.replaceJamIfCurrent("main", first, "changed", {
      sentCount: 7, prefixHash: "second", sentHistory: { count: 7, hash: "a".repeat(32), first: "b".repeat(32) },
    }, "after", change === "fork"));
    b.bindResponse("other-ref", b.bind("other", { ...base, jamId: "other" }));
    const c = open();
    assert.equal(c.getResponse("other-ref")?.jamId, "other");
    if (change === "delete") {
      assert.equal(c.get("main"), undefined);
      assert.equal(c.getResponse("before"), undefined);
    } else {
      assert.equal(c.getResponse("after")?.prefixHash, "second");
      assert.equal(c.getResponse("after")?.sentCount, 7);
      assert.equal(c.getResponse("before")?.jamId, change === "rotate" ? undefined : "original");
      assert.equal(c.get("main").jamId, change === "rotate" ? "changed" : "original");
    }
  });
}

for (const action of ["write", "remove", "response", "rotate", "fork"]) {
  test("跨宿主：旧会话不能覆盖更高代次或转移引用 " + action, t => {
    const { a, b, first, stale, open, file } = hosts(t);
    assert.ok(a.replaceJamIfCurrent("main", first, "replacement", { sentCount: 7 }, "after"));
    const original = fs.readFileSync(file, "utf8");
    if (action === "write") b.bindIfCurrent("main", stale, { sentCount: 20 });
    if (action === "remove") b.dropIfCurrent("main", stale);
    if (action === "response") b.bindResponse("late", stale);
    if (action === "rotate" || action === "fork") {
      const saved = b.replaceJamIfCurrent("main", stale, "too-late", {
        sentHistory: { count: 2, hash: "a".repeat(32), first: "b".repeat(32) },
      }, "late", action === "fork");
      assert.equal(saved, false);
      assert.equal(b.getResponse("before"), stale);
      assert.equal(b.getResponse("late"), undefined);
    }
    assert.equal(fs.existsSync(file) && fs.readFileSync(file, "utf8") === original, true);
    assert.equal(open().getResponse("after")?.jamId, "replacement");
    assert.equal(open().getResponse("late"), undefined);
  });
}

test("跨宿主：同一代次前缀已推进，拒绝迟到写入后仍可保存独立会话", t => {
  const { a, b, first, stale, open } = hosts(t);
  a.bindIfCurrent("main", first, { sentCount: 7, prefixHash: "advanced" });
  a.bindResponse("advanced", first);
  assert.equal(first.generation, stale.generation);
  assert.equal(b.bindIfCurrent("main", stale, { sentCount: 8, prefixHash: "late" }), false);
  b.bindResponse("late-ref", stale);
  b.bind("other", { ...base, jamId: "other" });
  const c = open();
  assert.equal(c.getResponse("advanced")?.prefixHash, "advanced");
  assert.equal(c.getResponse("late-ref"), undefined);
  assert.equal(c.get("other")?.jamId, "other");
});

test("跨宿主：旧格式缺少可选字段，更新独立会话不影响其他实例已提交的前缀", t => {
  const { open, file } = hosts(t);
  const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
  delete legacy.entries[0].rotationHistoryComplete;
  delete legacy.entries[0].targetKey;
  fs.writeFileSync(file, JSON.stringify(legacy));
  const a = open();
  const b = open();
  a.bindIfCurrent("main", a.get("main"), { sentCount: 7 });
  b.bind("other", { ...base, jamId: "other" });
  const c = open();
  assert.equal(c.get("main").sentCount, 7);
  assert.equal(c.get("other")?.jamId, "other");
});

test("跨宿主：子进程更新前缀与引用，父进程持有旧快照只写自己的新会话", t => {
  const { b, open, dir } = hosts(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { ConversationRegistry } from "./src/capy/application/conversation.mjs";
    import { FileConversationStore } from "./src/capy/adapters/capy/conversation-store.mjs";
    const registry = new ConversationRegistry({ store: new FileConversationStore({ dir: process.argv[1] }) });
    const first = registry.get("main");
    registry.bindIfCurrent("main", first, { sentCount: 12 });
    registry.bindResponse("child", first);
  `, dir], { timeout: 10000 });
  assert.equal(child.status, 0);
  b.bind("other", { ...base, jamId: "other" });
  const c = open();
  assert.equal(c.getResponse("child")?.sentCount, 12);
  assert.equal(c.get("other").jamId, "other");
});

for (const failure of ["active", "corrupt", "version", "owner", "rename"]) {
  test("跨宿主：不能安全更新时保留文件 " + failure, t => {
    const { a, first, file, dir } = hosts(t);
    if (failure === "active") fs.mkdirSync(file + ".lock");
    if (failure === "corrupt") fs.writeFileSync(file, "{");
    if (failure === "version" || failure === "owner") {
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      if (failure === "version") doc.version++;
      else doc.accountKey = "another";
      fs.writeFileSync(file, JSON.stringify(doc));
    }
    if (failure === "rename") t.mock.method(fs, "renameSync", () => { throw new Error("blocked"); });
    const original = fs.readFileSync(file, "utf8");
    assert.equal(a.replaceJamIfCurrent("main", first, "new", {}, "new-response"), false);
    assert.equal(fs.readFileSync(file, "utf8") === original, true);
    assert.equal(a.getResponse("before"), first);
    assert.equal(a.getResponse("new-response"), undefined);
    assert.equal(fs.readdirSync(dir).some(name => name.endsWith(".tmp")), false);
  });
}

function failReplace(t, code, { platform = "win32", permanent = false, onWait } = {}) {
  t.mock.method(os, "platform", () => platform);
  // 只推进退避时钟，避免调度抖动影响重试次数。双进程用例走真实系统调用。
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const wait = t.mock.method(Atomics, "wait", (_array, _index, _value, delay) => {
    now += onWait?.() ?? delay;
    return "timed-out";
  });
  const rename = fs.renameSync;
  let calls = 0;
  const replace = t.mock.method(fs, "renameSync", (source, target) => {
    if (++calls > 1 && !permanent) return rename(source, target);
    throw Object.assign(new Error("private " + target), { code });
  });
  return { replace, delays: () => wait.mock.calls.map(call => call.arguments[3]) };
}

for (const code of ["EPERM", "EBUSY", "EACCES"]) {
  test("快照替换：Windows 短暂占用后在同一把锁内重试 " + code, t => {
    const { a, first, file, dir, open, warnings } = hosts(t);
    const lock = new StateFileLock(file);
    let marker;
    const { replace, delays } = failReplace(t, code, { onWait() {
      [marker] = fs.readdirSync(lock.lockFile);
      assert.ok(lock.owns(marker));
    } });
    assert.equal(a.bindIfCurrent("main", first, { sentCount: 3 }), true);
    assert.deepEqual(delays(), [1]);
    assert.equal(replace.mock.callCount(), 2);
    assert.equal(replace.mock.calls[1].arguments[0], file + "." + marker + ".tmp");
    assert.equal(open().getResponse("before").sentCount, 3);
    assert.deepEqual(warnings, []);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  });
}

for (const code of ["EBUSY", "ENOSPC"]) {
  test("快照替换：持续失败保留脱敏操作名和错误码，基线不前移 " + code, t => {
    const { a, first, file, dir, open, warnings } = hosts(t);
    const { replace, delays } = failReplace(t, code, { permanent: true });
    assert.equal(a.bindIfCurrent("main", first, { sentCount: 9 }), true);
    assert.equal(first.sentCount, 9);
    assert.equal(open().get("main").sentCount, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp("renameSync.*" + code));
    assert.ok(!warnings[0].includes(dir) && !warnings[0].includes("private"));
    assert.deepEqual(delays(), code === "ENOSPC" ? [] : [1, 2, 4, 8, 16]);
    assert.equal(replace.mock.callCount(), delays().length + 1);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
    replace.mock.restore();
    assert.equal(a.persistAccounts([owner]), true);
    assert.equal(open().getResponse("before").sentCount, 9);
  });
}

for (const platform of ["linux", "win32"]) {
  test("快照替换：非 Windows 或退避总时限已到立即返回原 I/O 分类 " + platform, t => {
    const { a, file, dir } = hosts(t);
    const { replace, delays } = failReplace(t, "EPERM", { platform, onWait: () => 64 });
    const prior = a.store.readAccount(owner);
    const next = { ...prior, entries: [{ ...prior.entries[0], sentCount: 7 }] };
    assert.throws(() => a.store.commit(owner, prior, next, "main", 10), error =>
      error.code === "EPERM" && error.operation === "renameSync" && !error.message.includes(dir) && !error.cause);
    assert.equal(replace.mock.callCount(), 1);
    assert.deepEqual(delays(), platform === "win32" ? [1] : []);
    assert.deepEqual(a.store.readAccount(owner), prior);
    // 同一基线的逻辑冲突必须先于替换失败，不能附带上次 I/O 诊断。
    assert.throws(() => a.store.commit(owner, next, prior, "main", 10), error =>
      !error.code && !error.operation && /快照已变化/.test(error.message));
    assert.equal(replace.mock.callCount(), 1);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  });
}

for (const change of ["lock", "baseline", "corrupt"]) {
  test("快照替换：退避期间失锁或基线变化不再写回 " + change, t => {
    const { a, file, dir, warnings } = hosts(t);
    const lock = new StateFileLock(file);
    let replacement;
    const prior = fs.readFileSync(file, "utf8");
    const expected = change === "corrupt" ? "{" : change === "baseline" ? prior.replace("original", "external") : prior;
    const { replace, delays } = failReplace(t, "EPERM", { onWait() {
      if (change === "lock") {
        lock.releaseLock(fs.readdirSync(lock.lockFile)[0]);
        replacement = lock.acquireLock();
      } else fs.writeFileSync(file, expected);
    } });
    try {
      assert.equal(a.replaceJamIfCurrent("main", a.get("main"), "next"), false);
      assert.deepEqual(delays(), [1]);
      assert.equal(replace.mock.callCount(), 1);
      assert.equal(fs.readFileSync(file, "utf8"), expected);
      assert.equal(warnings.length, 1);
      assert.doesNotMatch(warnings[0], /EPERM|renameSync/);
      if (change === "lock") assert.ok(lock.owns(replacement));
      else assert.ok(!fs.existsSync(lock.lockFile));
      assert.ok(!fs.readdirSync(dir).some(name => name.endsWith(".tmp")));
    } finally {
      if (replacement) lock.releaseLock(replacement);
    }
  });
}

test("快照拒写：绑定保留内存进度，解锁后按旧基线合并重存", t => {
  const { a, b, first, file, open, warnings } = hosts(t);
  const lock = new StateFileLock(file);
  const marker = lock.acquireLock();
  assert.ok(marker);
  try {
    assert.equal(a.bindIfCurrent("main", first, { sentCount: 5 }), true);
    assert.equal(first.sentCount, 5);
    assert.equal(open().get("main").sentCount, 2);
    assert.equal(warnings.length, 1);
    assert.equal(a.persistAccounts([owner]), false);
    assert.ok(lock.owns(marker));
  } finally {
    lock.releaseLock(marker);
  }
  b.bind("independent", { ...base, jamId: "another" });
  assert.equal(a.persistAccounts([owner]), true);
  const restored = open();
  assert.equal(restored.get("independent").jamId, "another");
  assert.equal(restored.getResponse("before").sentCount, 5);
});

for (const method of ["readAccount", "loadAll"]) {
  test("快照读取：Windows " + method + " 在打开目标前让写者完成替换，持锁者不自等", t => {
    const { a, file } = hosts(t);
    const reader = new FileConversationStore({ dir: path.dirname(file) });
    const before = reader.readAccount(owner);
    const next = { ...before, entries: [{ ...before.entries[0], sentCount: 9 }] };
    const lock = new StateFileLock(file);
    const marker = lock.acquireLock();
    assert.ok(marker);
    t.mock.method(os, "platform", () => "win32");
    t.mock.method(performance, "now", () => 0);
    const read = t.mock.method(fs, "readFileSync");
    const sleep = t.mock.method(Atomics, "wait", () => {
      assert.equal(read.mock.callCount(), 0, "让行前不能先打开旧快照");
      assert.ok(lock.owns(marker));
      lock.releaseLock(marker);
      a.store.commit(owner, before, next, "main", 10);
      return "timed-out";
    });
    const result = method === "readAccount" ? reader.readAccount(owner) : reader.loadAll()[0];
    assert.equal(result.entries[0].sentCount, 9);
    assert.equal(sleep.mock.callCount(), 1);
    assert.equal(read.mock.callCount(), 2);
    assert.ok(!fs.existsSync(lock.lockFile));
  });
}

for (const [platform, overslept, expected] of [
  ["win32", false, [1, 2, 4, 8, 16]], ["win32", true, [1]], ["linux", false, []],
]) {
  test("快照读取：持续写锁下仍从磁盘读取完整快照，不接管或清除锁 " + platform + (overslept ? " 调度超时" : ""), t => {
    const { a, file } = hosts(t);
    const before = a.store.readAccount(owner);
    const lock = new StateFileLock(file);
    const marker = lock.acquireLock();
    assert.ok(marker);
    t.mock.method(os, "platform", () => platform);
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const sleep = t.mock.method(Atomics, "wait", (_buf, _index, _value, delay) => { now += overslept ? 64 : delay; });
    try {
      assert.deepEqual(a.store.readAccount(owner), before);
      assert.deepEqual(sleep.mock.calls.map(c => c.arguments[3]), expected);
      assert.ok(lock.owns(marker));
    } finally {
      lock.releaseLock(marker);
    }
  });
}

test("快照并发：双进程各写 80 个键，独立读者只见完整快照", async t => {
  const root = tempDir();
  t.after(() => cleanup(root));
  const dir = path.join(root, "shared");
  const store = new FileConversationStore({ dir });
  const workers = [];
  const exits = [];
  const diagnostics = [];
  try {
    for (const name of ["a", "b"]) {
      const home = path.join(root, name);
      fs.mkdirSync(home);
      const env = { ...process.env };
      for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR",
        "MAGPIE_CAPY_STATE_DIR", "GIT_CEILING_DIRECTORIES", "npm_config_cache"]) env[key] = home;
      const child = fork(new URL("./fixtures/conversation-writer.mjs", import.meta.url), [dir, name], {
        env, cwd: home, windowsHide: true, timeout: 20_000, execArgv: [],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      workers.push(child);
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
      exits.push(once(child, "close").then(([code, signal]) => {
        // 仅提取固定操作名和错误码，避免将子进程堆栈中的本机路径写入门禁摘要。
        const io = /\b(renameSync|readFileSync|openSync|writeFileSync|closeSync|unlinkSync) 失败（(E[A-Z0-9_]+)）/u.exec(stderr);
        const reason = io ? io[1] + "/" + io[2] : stderr ? "stderr" : "clean";
        diagnostics.push(name + "=" + code + "/" + (signal ?? "-") + "/" + reason);
        return code;
      }));
    }
    // 各自先提交一个键，在屏障处等待读者。异常退出不能让父进程一直等待。
    await Promise.all(workers.map(async (child, i) => {
      const ready = once(child, "message").then(([value]) => value);
      assert.equal(await Promise.race([ready, exits[i]]), "ready", diagnostics.join(" "));
    }));
    let last = 0;
    function observe() {
      const { entries, responses } = store.readAccount("shared");
      const keys = entries.map(row => row.key);
      assert.ok(keys.length >= last);
      assert.equal(new Set(keys).size, keys.length);
      assert.ok(entries.every(row => row.jamId === row.key && row.pad === "汉".repeat(128)));
      assert.deepEqual(responses.map(row => row.entryKey), keys);
      assert.deepEqual(responses.map(row => row.responseId), keys);
      last = keys.length;
      return keys;
    }
    assert.equal(observe().length, 2);
    for (const child of workers) child.send("start");
    let done = false;
    const finished = Promise.all(exits).then(codes => { done = true; return codes; });
    let reads = 0;
    while (!done) {
      observe();
      reads++;
      await wait(1);
    }
    assert.deepEqual(await finished, [0, 0], diagnostics.join(" "));
    assert.ok(reads > 0);
    const expected = ["a", "b"].flatMap(name => Array.from({ length: 80 }, (_, i) => name + i));
    assert.deepEqual(observe().sort(), expected.sort());
    assert.deepEqual(fs.readdirSync(dir), [path.basename(store.fileOf("shared"))]);
    t.diagnostic("160/160，写入期间读取 " + reads + " 次，" + diagnostics.join(" "));
  } finally {
    for (const child of workers) if (child.exitCode === null && !child.signalCode) child.kill();
    await Promise.allSettled(exits);
  }
});

test("FileConversationStore：按账号落盘并恢复线程与响应映射", () => {
  const dir = tempDir();
  try {
    const now = 1_700_000_000_000;
    const store = new FileConversationStore({ dir });
    const registry = new ConversationRegistry({ ttlMs: 60_000, max: 10, now: () => now, store });
    const entry = registry.bind("key_1", {
      jamId: "jam_1",
      accountKey: "user_1@org_1",
      orgId: "org_1",
      modelId: "m",
      targetKey: "t",
      sentCount: 3,
      prefixHash: hashMessages([{ role: "user", content: "hi" }]),
      toolHash: "",
      needsProbe: false,
      lastUsed: now,
    });
    registry.bindResponse("resp_1", entry);

    const files = fs.readdirSync(dir).filter((name) => name.startsWith("threads-") && name.endsWith(".json"));
    assert.equal(files.length, 1);
    assert.match(files[0], /user_1_org_1/u);

    const restored = new ConversationRegistry({
      ttlMs: 60_000,
      max: 10,
      now: () => now,
      store: new FileConversationStore({ dir }),
    });
    const loaded = restored.get("key_1");
    assert.equal(loaded.jamId, "jam_1");
    assert.equal(loaded.sentCount, 3);
    assert.equal(loaded.busy, false);
    assert.equal(restored.getResponse("resp_1"), loaded);
    assert.equal(restored.getResponse("resp_1", { accountKey: "other@org_1", orgId: "org_1" }), undefined);
    assert.equal(restored.getResponse("resp_1", { accountKey: "user_1@org_1", orgId: "org_1" }), loaded);
  } finally {
    cleanup(dir);
  }
});

test("FileConversationStore：过期条目不恢复，损坏文件跳过并告警", () => {
  const dir = tempDir();
  try {
    let now = 1_000;
    const store = new FileConversationStore({ dir });
    const registry = new ConversationRegistry({ ttlMs: 1_000, max: 10, now: () => now, store });
    const entry = registry.bind("key_1", {
      jamId: "jam_1",
      accountKey: "a@o",
      orgId: "o",
      modelId: "m",
      targetKey: "",
      lastUsed: now,
    });
    registry.bindResponse("resp_1", entry);
    now += 1_001;

    const restored = new ConversationRegistry({
      ttlMs: 1_000,
      max: 10,
      now: () => now,
      store: new FileConversationStore({ dir }),
    });
    assert.equal(restored.get("key_1"), undefined);
    assert.equal(restored.getResponse("resp_1"), undefined);

    fs.writeFileSync(path.join(dir, "threads-broken.json"), "{not json", "utf8");
    const warnings = [];
    const broken = new ConversationRegistry({
      ttlMs: 1_000,
      max: 10,
      now: () => now,
      store: new FileConversationStore({ dir, onWarn: (message) => warnings.push(message) }),
    });
    assert.equal(broken.get("key_1"), undefined);
    assert.equal(warnings.length, 1);
  } finally {
    cleanup(dir);
  }
});

test("FileConversationStore：最后一个条目删除后移除账号文件", () => {
  const dir = tempDir();
  try {
    const now = 1_700_000_000_000;
    const store = new FileConversationStore({ dir });
    const registry = new ConversationRegistry({ ttlMs: 60_000, max: 10, now: () => now, store });
    registry.bind("key_1", {
      jamId: "jam_1",
      accountKey: "user_1@org_1",
      orgId: "org_1",
      modelId: "m",
      targetKey: "",
      lastUsed: now,
    });
    const file = store.fileOf("user_1@org_1");
    assert.equal(fs.existsSync(file), true);
    registry.drop("key_1");
    assert.equal(fs.existsSync(file), false);
  } finally {
    cleanup(dir);
  }
});
