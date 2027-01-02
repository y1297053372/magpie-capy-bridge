import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { CapyPublicClient } from "../src/capy/adapters/capy/public-client.mjs";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";
import { confine, JamRootRegistry, resolveMachineRoot } from "../src/capy/adapters/capy/machine-path.mjs";
import {
  activeDesktopVersion, createDesktopVersionProbe, FALLBACK_DESKTOP_VERSION,
  parseDesktopVersion, parseManifestVersion, rememberDesktopVersion, VERSION_FAILURE_TTL_MS,
} from "../src/capy/adapters/capy/client-version.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capy-adapters-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const app = fetchImpl => new CapyAppClient(fetchImpl, undefined, {
  currentVersion: async () => FALLBACK_DESKTOP_VERSION,
});
const detail = text => app(async () => new Response(text)).getJam("sample", "org", "jam");
const limited = value => new Response("{}", { status: 429, headers: { "retry-after": value } });

test("应用与 store 分开构造请求头，详情与事件均使用 store 约定", async () => {
  const seen = [];
  const client = app(async (_, init) => {
    seen.push(new Headers(init.headers));
    return Response.json({ id: "jam", status: "idle", items: [] });
  });
  const id = "a".repeat(32);
  await client.me("sample", undefined, id);
  await client.getJam("sample", "org", "jam", undefined, id);
  await client.getJamEvents("sample", "org", "jam", undefined, id);
  assert.equal(seen.length, 3);
  assert.equal(seen[0].get("x-capy-client-id"), id);
  assert.ok(seen[0].has("x-capy-client-timezone"));
  assert.equal(seen[0].has("x-capy-timezone"), false);
  for (const headers of seen.slice(1)) {
    assert.ok(headers.has("x-capy-timezone"));
    assert.equal(headers.has("x-capy-client-id"), false);
    assert.equal(headers.has("x-capy-client-timezone"), false);
    assert.equal([...headers.keys()].some(key => key.startsWith("sec-ch-ua")), false);
  }
});

test("详情 NDJSON 逐字节分片，忽略空行、坏行、其他形状和其他线程，保留末行中文", async () => {
  const record = { id: "jam", status: "running", ask: { text: "准备中 🌊" } };
  const bytes = new TextEncoder().encode([
    "", "{", "null", "[]", JSON.stringify({ type: "error", shape: "summary" }),
    JSON.stringify({ records: [{ id: "other", status: "idle" }] }),
    JSON.stringify({ shape: "detail", records: [record] }),
  ].join("\r\n"));
  const client = app(async () => new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { "content-type": "application/x-ndjson" } }));
  assert.deepEqual(await client.getJam("sample", "org", "jam"), record);
});

test("详情空响应、格式错误与显式 missing 分开处理", async () => {
  for (const text of ["", "\n{\n", '{"missing":["other"]}'])
    await assert.rejects(detail(text), { status: 502, detail: "empty" });
  await assert.rejects(detail('{"missing":["jam"]}'), { status: 502, detail: "missing" });
});

test("无内容的记录不能遮住同帧的 missing 或后续有效记录", async () => {
  await assert.rejects(detail('{"records":[{}],"missing":["jam"]}'), { detail: "missing" });
  assert.deepEqual(await detail('{"records":[{},{"id":"jam","status":"idle"}]}'), { id: "jam", status: "idle" });
  assert.deepEqual(await detail('{"status":"idle"}'), { id: "jam", status: "idle" });
});

const adsMessage = "Ads pay for this free model, and your app has not loaded them for your recent messages.";
for (const [code, message, kind] of [
  ["capy/AccountSuspended", "suspended", "upstream_error"],
  ["capy/RegionUnsupported", "region", "region_unsupported"],
  ["region_unsupported", "region", "region_unsupported"],
  ["capy/ServerError", adsMessage, "ads_not_loaded"],
]) {
  test("详情错误帧优先于 missing，不能被上游标志改为可重试 " + code, async () => {
    const frame = { shape: "detail", type: "error", code, message, retryable: true };
    await assert.rejects(detail('{"missing":["jam"]}\n' + JSON.stringify(frame)),
      { kind, status: 403, retryable: false, ...code === "capy/AccountSuspended" ? { detail: code } : {} });
  });
}

test("详情仅有 ads_not_loaded 错误码时仍按广告未加载处理", async () => {
  await assert.rejects(detail('{"type":"error","code":"ads_not_loaded","retryable":true}'),
    { kind: "ads_not_loaded", status: 403, retryable: false });
});

test("详情临时故障保留可重试分类，不能按线程缺失处理", async () => {
  await assert.rejects(detail('{"missing":["jam"]}\n{"type":"error","code":"capy/StreamUnavailable","retryable":true}'),
    { kind: "upstream_unavailable", status: 503, retryable: true });
});

test("创建线程关闭重试时，空 400 和短 429 都只发出一次请求", async () => {
  for (const status of [400, 429]) {
    let calls = 0;
    const client = app(async () => {
      calls++;
      return status === 429 ? limited("1") : new Response("", { status });
    });
    await assert.rejects(client.createJam("sample", "org", { message: "test" }, undefined, "", { retry: false }),
      { kind: "rate_limited", status: 429, retryAfterMs: status === 429 ? 1000 : undefined });
    assert.equal(calls, 1);
  }
});

const apiCalls = {
  getJam: fetchImpl => app(fetchImpl).getJam("sample", "org", "jam", undefined, "", { maxRetries: 0 }),
  listModels: fetchImpl => new CapyPublicClient(fetchImpl).listModels("sample"),
  usage: fetchImpl => new CapyPublicClient(fetchImpl).usage("sample"),
  balance: fetchImpl => new CapyPublicClient(fetchImpl).balance("sample"),
  uploadFiles: fetchImpl => new CapyPublicClient(fetchImpl).uploadFiles("sample", [file]),
  streamThread: fetchImpl => new CapyPublicClient(fetchImpl).streamThread("sample", "jam").next(),
};
const file = { name: "test.txt", mediaType: "text/plain", bytes: Buffer.from("data") };

for (const [name, call] of Object.entries(apiCalls)) {
  test(name + " 不截短长退避，保留秒数及 HTTP-date 的等待毫秒数", async t => {
    const now = Date.UTC(2026, 0, 1);
    t.mock.method(Date, "now", () => now);
    for (const value of ["120", new Date(now + 120000).toUTCString()]) {
      let calls = 0;
      await assert.rejects(call(async () => { calls++; return limited(value); }),
        { kind: "rate_limited", status: 429, retryAfterMs: 120000 });
      assert.equal(calls, 1);
    }
  });
}

for (const type of ["app", "stream"]) {
  test(type + " 429 退避期间取消，保留 AbortError 且不再发出请求", { timeout: 2000 }, async () => {
    const controller = new AbortController();
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      setImmediate(() => controller.abort());
      return limited("1");
    };
    const task = type === "app" ? app(fetchImpl).createJam("sample", "org", {}, controller.signal)
      : new CapyPublicClient(fetchImpl).streamThread("sample", "jam", controller.signal).next();
    await assert.rejects(task, { name: "AbortError" });
    assert.equal(calls, 1);
  });
}

function uploading(put) {
  return new CapyPublicClient(async (url, init) => init.method === "PUT" ? put(url, init)
    : Response.json({ targets: [{ url: "https://files.example.org:443/part", fileId: "part" }] }));
}

// 用固定的合成标记验证诊断边界，断言失败时只输出布尔值。
const diagnosticMarker = "internal-fixture-only";

test("诊断文案：版本探测告警不回显底层读取异常", async t => {
  isolateVersion(t);
  const warnings = [];
  const probe = createDesktopVersionProbe({
    fetchImpl: async () => { throw new Error("read " + diagnosticMarker); },
    onWarn: warning => warnings.push(warning),
  });
  await probe.currentVersion();
  await turn();
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes("版本探测失败"));
  assert.equal(warnings[0].includes(diagnosticMarker), false);
});

test("诊断文案：流连接失败不回显底层异常", async () => {
  const client = new CapyPublicClient(async () => { throw new Error("connect " + diagnosticMarker); });
  const error = await client.streamThread("sample", "jam").next().catch(e => e);
  assert.equal(error.kind, "upstream_unavailable");
  assert.equal(error.message.includes(diagnosticMarker), false);
});

test("诊断文案：上传失败保留 HTTP 状态，不附上存储服务返回的原文", async () => {
  const client = uploading(async () => new Response(diagnosticMarker, { status: 403 }));
  const error = await client.uploadFiles("sample", [file]).catch(e => e);
  assert.equal(error.kind, "upstream_error");
  assert.match(error.message, /HTTP 403/);
  assert.equal(String(error.detail).includes(diagnosticMarker), false);
});

test("诊断文案：版本探测仍报告 HTTP 状态，省略响应正文", async t => {
  isolateVersion(t);
  const warnings = [];
  const probe = createDesktopVersionProbe({
    fetchImpl: async () => new Response(diagnosticMarker, { status: 503 }),
    onWarn: warning => warnings.push(warning),
  });
  await probe.currentVersion();
  await turn();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /HTTP 503/);
  assert.equal(warnings[0].includes(diagnosticMarker), false);
});

test("正常预签名 PUT 由调用方处理跳转，保留文件顺序", async () => {
  let request;
  const client = uploading(async (url, init) => {
    request = { url: new URL(url), init };
    return new Response(null, { status: 204 });
  });
  const result = await client.uploadFiles("sample", [file]);
  assert.equal(request.url.origin, "https://files.example.org");
  assert.equal(request.init.redirect, "manual");
  assert.ok(request.init.signal);
  assert.deepEqual(result, [{ fileId: "part", name: file.name, mediaType: file.mediaType, sizeBytes: 4 }]);
});

// 单独统计申请地址的 POST，之后的所有请求均计入上传阶段（含可能的跳转）。
function presignFixture(target, status = 204) {
  const uploads = [];
  let registrations = 0;
  const client = new CapyPublicClient(async (url, init) => {
    if (init.method === "POST" && new URL(url).pathname.endsWith("/files")) {
      registrations++;
      return Response.json({ targets: [{ url: target, fileId: "part" }] });
    }
    uploads.push({ url: String(url), method: init.method, redirect: init.redirect });
    return new Response(null, {
      status,
      headers: status === 204 ? {} : { location: "https://files.example.org/next" },
    });
  });
  return {
    async expectRefusal() {
      let confirmed = 0;
      await assert.rejects(client.uploadFiles("sample", [file], undefined, () => confirmed++),
        { kind: "upstream_error" });
      assert.equal(registrations, 1);
      assert.equal(confirmed, 0);
      return uploads;
    },
  };
}

for (const [label, url] of [
  ["非 HTTPS", "http://files.example.org/part"],
  ["非 443 端口", "https://files.example.org:8443/part"],
]) {
  test("预签名契约拒绝" + label + "，不发出上传请求", async () => {
    const requests = await presignFixture(url).expectRefusal();
    assert.equal(requests.length, 0);
  });
}

for (const status of [301, 302, 303, 307, 308]) {
  test("预签名契约拒绝 " + status + "，只向原地址发出一次 PUT", async () => {
    const url = "https://files.example.org/part";
    const requests = await presignFixture(url, status).expectRefusal();
    assert.deepEqual(requests, [{ url, method: "PUT", redirect: "manual" }]);
  });
}

test("预签名 PUT 超时与连接中断都不重发，异常分类不同", async () => {
  for (const [error, kind] of [[new DOMException("timeout", "TimeoutError"), "upstream_timeout"],
    [new TypeError("offline"), "upstream_error"]]) {
    let calls = 0;
    const client = uploading(async () => { calls++; throw error; });
    await assert.rejects(client.uploadFiles("sample", [file]), { kind, retryable: false });
    assert.equal(calls, 1);
  }
});

test("预签名 PUT 的真实计时器到期按超时分类，不把调用方标记为取消", async t => {
  const controller = new AbortController();
  const delay = globalThis.setTimeout;
  const timeout = AbortSignal.timeout;
  const durations = [];
  function shorten(ms) {
    if (ms === 60000) {
      durations.push(ms);
      return 5;
    }
    return ms;
  }
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => delay(fn, shorten(ms), ...args));
  t.mock.method(AbortSignal, "timeout", ms => timeout(shorten(ms)));
  const client = uploading(async (_, { signal }) => new Promise((_, reject) => {
    const fallback = delay(() => reject(new Error("no deadline")), 1000);
    signal.addEventListener("abort", () => {
      clearTimeout(fallback);
      reject(signal.reason);
    }, { once: true });
  }));
  await assert.rejects(client.uploadFiles("sample", [file], controller.signal),
    { kind: "upstream_timeout", retryable: false });
  assert.equal(controller.signal.aborted, false);
  assert.ok(durations.includes(60000));
});

for (const type of ["stream", "put", "app", "public"]) {
  test(type + " 接收错误正文时取消，保留 AbortError", async () => {
    const controller = new AbortController();
    const respond = async () => {
      const response = new Response("", { status: 403 });
      response.text = async () => {
        controller.abort();
        throw controller.signal.reason;
      };
      return response;
    };
    const task = type === "stream" ? new CapyPublicClient(respond).streamThread("sample", "jam", controller.signal).next()
      : type === "put" ? uploading(respond).uploadFiles("sample", [file], controller.signal)
      : type === "app" ? app(respond).getJam("sample", "org", "jam", controller.signal)
      : new CapyPublicClient(respond).usage("sample", controller.signal);
    await assert.rejects(task, { name: "AbortError" });
  });
}

for (const type of ["app", "public", "stream"]) {
  test(type + " 取消已发生时不启动请求", async () => {
    const signal = AbortSignal.abort();
    let calls = 0;
    const fetchImpl = async () => { calls++; return Response.json({ id: "jam" }); };
    const task = type === "app" ? app(fetchImpl).getJam("sample", "org", "jam", signal)
      : type === "public" ? new CapyPublicClient(fetchImpl).usage("sample", signal)
      : new CapyPublicClient(fetchImpl).streamThread("sample", "jam", signal).next();
    await assert.rejects(task, { name: "AbortError" });
    assert.equal(calls, 0);
  });
}

for (const [label, raw, reason] of [
  ["NUL", "bad\0name", "path contains NUL"],
  ["盘符相对路径", "C:foo", "drive-relative path not allowed"],
  ["UNC", "\\\\server\\share", "UNC/device path not allowed"],
  ["扩展设备前缀", "\\\\?\\", "UNC/device path not allowed"],
  ["本地设备前缀", "\\\\.\\", "UNC/device path not allowed"],
]) {
  test("confine 拒绝 " + label, t => {
    const result = confine(tempDir(t), raw, { platform: "win32" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
  });
}

test("confine 拒绝相对父目录和绝对路径指向的同级目录", t => {
  const dir = tempDir(t);
  const root = path.join(dir, "root");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  for (const raw of ["../outside", outside]) {
    const result = confine(root, raw);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "outside worktree root");
  }
});

test("confine 拒绝指向根外目录的联接或目录符号链接", t => {
  const dir = tempDir(t);
  const root = path.join(dir, "root");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const link = path.join(root, "linked");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  try {
    const result = confine(root, "linked", { mustExist: true });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "symlink escapes worktree root");
  } finally {
    fs.unlinkSync(link);
  }
});

test("正常目录读写路径区分已存在文件和计划创建文件", t => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, "demo"));
  const dest = path.join(root, "demo", "test.txt");
  const rel = process.platform === "win32" ? "demo/./test.txt" : "demo/test.txt";
  assert.equal(confine(root, rel, { mustExist: true }).ok, false);
  assert.equal(confine(root, rel, { denySymlinkTarget: true }).ok, true);
  fs.writeFileSync(dest, "ok");
  const result = confine(root, rel, { mustExist: true, denySymlinkTarget: true });
  assert.equal(fs.realpathSync(result.real), fs.realpathSync(dest));
  if (process.platform === "win32") {
    const alternate = dest[0].toLowerCase() + dest.slice(1).replaceAll("\\", "/");
    assert.equal(confine(root, alternate, { mustExist: true }).ok, true);
  }
});

test("目录登记使用最近访问顺序淘汰，读操作不推迟过期", () => {
  let now = 0;
  const registry = new JamRootRegistry({ capacity: 2, ttlMs: 1000, now: () => now });
  registry.set("a", "one");
  registry.set("b", "two");
  now = 500;
  assert.equal(resolveMachineRoot({ "X-Capy-Jam-Id": " a " }, "default", registry), "one");
  registry.set("c", "three");
  assert.equal(registry.get("b"), undefined);
  now = 1001;
  assert.equal(registry.get("a"), undefined);
  assert.equal(registry.get("c"), "three");
  registry.clear();
  assert.equal(registry.size, 0);
});

test("目录登记忽略非字符串及空白键，不能挤掉已有登记", () => {
  const registry = new JamRootRegistry({ capacity: 1 });
  registry.set("valid", "one");
  for (const id of [null, "", "  ", {}, 1, ["other"]]) registry.set(id, "two");
  assert.equal(registry.get("valid"), "one");
  assert.equal(registry.size, 1);
});

test("目录登记的非有限容量和 TTL 使用默认值", () => {
  for (const value of [NaN, Infinity]) {
    let now = 0;
    const registry = new JamRootRegistry({ capacity: value, ttlMs: value, now: () => now });
    for (let i = 0; i < 65; i++) registry.set(String(i), "dir");
    assert.equal(registry.size, 64);
    now += 30 * 60000 + 1;
    assert.equal(registry.get("64"), undefined);
  }
});

const blank = { entries: [], responses: [] };
const entry = { key: "main", jamId: "initial", generation: 1 };
const snapshot = { entries: [entry], responses: [{ responseId: "r1", entryKey: entry.key }] };
function stores(t) {
  const dir = tempDir(t);
  const warnings = [];
  const a = new FileConversationStore({ dir, onWarn: warning => warnings.push(warning) });
  const b = new FileConversationStore({ dir });
  a.commit("sample", blank, snapshot, undefined, 10);
  return { dir, warnings, a, b, file: a.fileOf("sample") };
}

test("跨实例删除后独立新增不复活旧行与引用，迟到写入不能覆盖新代次", t => {
  const { a, b } = stores(t);
  const stale = b.loadAll()[0];
  const extra = { key: "second", jamId: "other", generation: 1 };
  a.commit("sample", snapshot, blank, "main", 10);
  b.commit("sample", stale, { ...snapshot, entries: [entry, extra] }, "second", 10);
  const restored = a.readAccount("sample");
  assert.deepEqual(restored.entries, [extra]);
  assert.deepEqual(restored.responses, []);
  const latest = { ...entry, jamId: "new", generation: 2 };
  a.commit("sample", restored, { entries: [latest, extra], responses: [] }, "main", 10);
  assert.throws(() => b.commit("sample", stale, blank, "main", 10), /未保存/);
  assert.deepEqual(a.readAccount("sample").entries.find(row => row.key === "main"), latest);
});

test("其他实例刚追加响应引用时，拒绝旧实例删除或轮换其会话", t => {
  const { a, b } = stores(t);
  const stale = b.readAccount("sample");
  const refs = [...snapshot.responses, { responseId: "r2", entryKey: entry.key }];
  a.commit("sample", snapshot, { entries: [entry], responses: refs }, "main", 10);
  for (const next of [blank, { entries: [{ ...entry, generation: 2, jamId: "new" }], responses: [] }]) {
    assert.throws(() => b.commit("sample", stale, next, "main", 10), /未保存/);
    assert.deepEqual(a.readAccount("sample").responses, refs);
  }
});

for (const phase of ["writeFileSync", "renameSync"]) {
  test("会话快照 " + phase + " 失败清理临时文件和锁，另一实例可立即提交", t => {
    const { a, b, dir, file } = stores(t);
    const prior = fs.readFileSync(file, "utf8");
    const next = { ...snapshot, entries: [{ ...entry, sentCount: 3 }] };
    const original = fs[phase];
    let failed = false;
    const mock = t.mock.method(fs, phase, (destination, ...args) => {
      if (phase === "renameSync" ? args[0] === file : typeof destination === "number" && String(args[0]).includes('"entries"')) {
        failed = true;
        throw new Error("disk busy");
      }
      return original(destination, ...args);
    });
    assert.throws(() => a.commit("sample", snapshot, next, "main", 10), /未保存/);
    mock.mock.restore();
    assert.ok(failed);
    assert.equal(fs.readFileSync(file, "utf8"), prior);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
    b.commit("sample", snapshot, next, "main", 10);
    assert.deepEqual(a.readAccount("sample").entries, next.entries);
  });
}

test("快照截断、无法解析或版本不支持时保留原文件，告警不含目录", t => {
  const { a, file, warnings } = stores(t);
  for (const data of ["{", '{"version":1,', ...[0, 2, "1", null].map(version =>
    JSON.stringify({ ...snapshot, version, accountKey: "sample" }))]) {
    fs.writeFileSync(file, data);
    assert.deepEqual(a.loadAll(), []);
    assert.throws(() => a.commit("sample", blank, snapshot, undefined, 10),
      error => /未保存/.test(error.message) && !error.message.includes(a.dir));
    assert.equal(fs.readFileSync(file, "utf8"), data);
    assert.equal(fs.existsSync(file + ".lock"), false);
  }
  assert.ok(warnings.length >= 2);
  assert.ok(warnings.every(warning => !warning.includes(a.dir)));
});

test("批量加载与单账号读取使用一致的快照结构及账号约束", t => {
  const { a, file } = stores(t);
  for (const partial of [{ entries: null }, { responses: {} }, { accountKey: "different" }]) {
    fs.writeFileSync(file, JSON.stringify({ ...snapshot, version: 1, accountKey: "sample", ...partial }));
    assert.throws(() => a.readAccount("sample"));
    assert.deepEqual(a.loadAll(), []);
  }
});

test("单账号读取失败使用固定诊断，不在异常里拼接快照片段或文件路径", t => {
  const { a, file } = stores(t);
  fs.writeFileSync(file, "unreadable snapshot");
  assert.throws(() => a.readAccount("sample"), { message: "invalid conversation snapshot" });
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (name === file) throw new Error("read failed " + file);
    return read(name, ...args);
  });
  assert.throws(() => a.readAccount("sample"), { message: "invalid conversation snapshot" });
});

function isolateVersion(t) {
  const previous = activeDesktopVersion();
  t.after(() => rememberDesktopVersion(previous));
}

test("下载页与 manifest 只识别完整三段正式版本号", () => {
  for (const version of ["1.2.3.4", "1.2.3-rc.1", "1.2.3beta", "1.2.3+build", "1.2", "v1.2.3"]) {
    assert.equal(parseDesktopVersion("<div>Version " + version + "</div>"), null, version);
    assert.equal(parseManifestVersion("version: " + version + "\n"), null, version);
  }
  assert.equal(parseDesktopVersion("oldVersion 1.2.3"), null);
  assert.equal(parseManifestVersion("version:\n1.2.3"), null);
  assert.equal(parseDesktopVersion("<div>Version 1.2.3</div>"), "1.2.3");
  assert.equal(parseManifestVersion("version: 1.2.3\r\nother: 1"), "1.2.3");
});

test("损坏或格式不对的版本缓存不影响内存，探测失败进入负缓存", async t => {
  isolateVersion(t);
  const stateDir = tempDir(t);
  const expected = activeDesktopVersion();
  for (const raw of ["{", '{"version":"1.2"}', '{"version":"1.2.3-beta"}', '{"version":123}']) {
    fs.writeFileSync(path.join(stateDir, "desktop-version.json"), raw);
    let now = 0;
    let calls = 0;
    const probe = createDesktopVersionProbe({ stateDir, now: () => now,
      fetchImpl: async () => { calls++; return new Response(null, { status: 503 }); } });
    await Promise.all(Array.from({ length: 12 }, () => probe.currentVersion()));
    await turn();
    assert.equal(calls, 2);
    now = VERSION_FAILURE_TTL_MS - 1;
    await probe.currentVersion();
    await turn();
    assert.equal(calls, 2);
    now++;
    await probe.currentVersion();
    await turn();
    assert.equal(calls, 4);
    assert.equal(activeDesktopVersion(), expected);
  }
});

test("磁盘版本仅作首次兜底，即使时钟从零开始也要发起一次后台探测", async t => {
  isolateVersion(t);
  const stateDir = tempDir(t);
  fs.writeFileSync(path.join(stateDir, "desktop-version.json"), '{"version":"1.2.3"}');
  let calls = 0;
  const probe = createDesktopVersionProbe({ stateDir, now: () => 0, fetchImpl: async () => {
    calls++;
    return new Response(null, { status: 503 });
  } });
  assert.equal(await probe.currentVersion(), "1.2.3");
  await turn();
  assert.equal(calls, 2);
  assert.equal(probe.cachedVersion(), "1.2.3");
});

test("同一探测器单飞，成功版本缓存过期后两路 HTTP 失败不覆盖内存", async t => {
  isolateVersion(t);
  let now = 0;
  let calls = 0;
  const gate = Promise.withResolvers();
  const probe = createDesktopVersionProbe({ now: () => now, ttlMs: 100, fetchImpl: async () => {
    if (++calls === 1) return gate.promise;
    return new Response("version: 4.5.6\nVersion 4.5.6", { status: 503 });
  } });
  const initial = await Promise.all(Array.from({ length: 10 }, () => probe.currentVersion()));
  assert.equal(calls, 1);
  assert.ok(initial.every(version => version === FALLBACK_DESKTOP_VERSION));
  gate.resolve(new Response("version: 1.2.3"));
  await turn();
  assert.equal(await probe.currentVersion(), "1.2.3");
  assert.equal(calls, 1);
  now = 100;
  await probe.currentVersion();
  await turn();
  assert.equal(calls, 3);
  assert.equal(probe.cachedVersion(), "1.2.3");
  assert.equal(activeDesktopVersion(), "1.2.3");
});

test("超时后才收到的 manifest 和下载页正文不能替换有效内存版本", { timeout: 2000 }, async t => {
  isolateVersion(t);
  let calls = 0;
  let now = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const probe = createDesktopVersionProbe({ timeoutMs: 10, ttlMs: 1, now: () => now,
    fetchImpl: async (_, { signal }) => {
      if (++calls === 1) return new Response("version: 1.2.3");
      return { ok: true, text: () => new Promise(resolve => {
        signal.addEventListener("abort", () => resolve("version: 4.5.6\nVersion 4.5.6"), { once: true });
      }) };
    } });
  await probe.currentVersion();
  await turn();
  assert.equal(probe.cachedVersion(), "1.2.3");
  now++;
  await probe.currentVersion();
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(10);
    await turn();
  }
  assert.equal(probe.cachedVersion(), "1.2.3");
  assert.equal(activeDesktopVersion(), "1.2.3");
  assert.equal(calls, 3);
});

test("刷新版本写入中断保留上次可用磁盘缓存，并清除临时文件", { timeout: 3000 }, async t => {
  isolateVersion(t);
  const stateDir = tempDir(t);
  const saved = path.join(stateDir, "desktop-version.json");
  const before = '{"version":"1.2.3"}';
  fs.writeFileSync(saved, before);
  const interrupted = Promise.withResolvers();
  const write = fs.promises.writeFile;
  t.mock.method(fs.promises, "writeFile", async (target, content, ...args) => {
    await write(target, content.slice(0, 2), ...args);
    interrupted.resolve();
    throw new Error("disk full");
  });
  const probe = createDesktopVersionProbe({ stateDir, fetchImpl: async () => new Response("version: 4.5.6") });
  await probe.currentVersion();
  await interrupted.promise;
  for (let i = 0; i < 100 && fs.readdirSync(stateDir).length > 1; i++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(probe.cachedVersion(), "4.5.6");
  assert.equal(fs.readFileSync(saved, "utf8"), before);
  assert.deepEqual(fs.readdirSync(stateDir), ["desktop-version.json"]);
});

for (const shared of [true, false]) {
  test("旧写入延迟时末次成功探测仍然落盘，共用探测器=" + shared, { timeout: 4000 }, async t => {
    isolateVersion(t);
    const stateDir = tempDir(t);
    const saved = path.join(stateDir, "desktop-version.json");
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const write = fs.promises.writeFile;
    let writes = 0;
    t.mock.method(fs.promises, "writeFile", async (target, content, ...args) => {
      if (JSON.parse(content).version === "1.2.3") {
        started.resolve();
        await resume.promise;
      }
      await write(target, content, ...args);
      writes++;
    });
    let now = 0;
    const makeProbe = () => createDesktopVersionProbe({ stateDir, ttlMs: 1, now: () => now,
      fetchImpl: async () => new Response("version: " + (now ? "1.2.4" : "1.2.3")) });
    const probe = makeProbe();
    const second = shared ? probe : makeProbe();
    await probe.currentVersion();
    await started.promise;
    now++;
    await second.currentVersion();
    await turn();
    // 给未串行化的后写一次先完成的机会，再释放首写。
    await new Promise(resolve => setTimeout(resolve, 30));
    resume.resolve();
    for (let i = 0; i < 200 && (writes < 2 || fs.readdirSync(stateDir).length !== 1 || !fs.existsSync(saved)); i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(writes, 2);
    assert.equal(second.cachedVersion(), "1.2.4");
    assert.equal(JSON.parse(fs.readFileSync(saved, "utf8")).version, "1.2.4");
  });
}

test("请求未响应取消时，manifest 超时仍切换下载页，负缓存到期可重新探测", async t => {
  isolateVersion(t);
  let now = 0;
  let calls = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const probe = createDesktopVersionProbe({ timeoutMs: 10, now: () => now, fetchImpl: async () => {
    if (++calls <= 2) return new Promise(() => {});
    return new Response("version: 3.4.5");
  } });
  await probe.currentVersion();
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(10);
    await turn();
  }
  assert.equal(calls, 2);
  now += VERSION_FAILURE_TTL_MS;
  await probe.currentVersion();
  await turn();
  assert.equal(calls, 3);
  assert.equal(probe.cachedVersion(), "3.4.5");
});

test("版本缓存替换失败时只清除自己的临时文件，后续刷新仍可成功", { timeout: 1000 }, async t => {
  isolateVersion(t);
  const stateDir = tempDir(t);
  const saved = path.join(stateDir, "desktop-version.json");
  const before = '{"version":"1.2.3"}';
  fs.writeFileSync(saved, before);
  const rename = fs.promises.rename;
  const interrupted = Promise.withResolvers();
  const retried = Promise.withResolvers();
  let attempts = 0;
  t.mock.method(fs.promises, "rename", async (from, to) => {
    if (to !== saved) return rename(from, to);
    if (++attempts === 1) {
      interrupted.resolve();
      throw Object.assign(new Error("destination busy"), { code: "EEXIST" });
    }
    // 等待实际替换结束。Windows 上轮询读取目标文件本身就能令替换失败。
    const result = rename(from, to);
    retried.resolve(result);
    return result;
  });
  const probe = createDesktopVersionProbe({ stateDir, ttlMs: 0,
    fetchImpl: async () => new Response("version: 1.2.4") });
  await probe.currentVersion();
  await interrupted.promise;
  assert.equal(fs.readFileSync(saved, "utf8"), before);
  await probe.currentVersion();
  await retried.promise;
  assert.equal(attempts, 2);
  assert.equal(JSON.parse(fs.readFileSync(saved, "utf8")).version, "1.2.4");
  assert.deepEqual(fs.readdirSync(stateDir), ["desktop-version.json"]);
});
