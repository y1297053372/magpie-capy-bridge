import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter, getEventListeners } from "node:events";
import { MemoryCache, DEFAULT_MAX_ENTRIES } from "../src/capy/adapters/platform/memory-cache.mjs";
import { estimateTokens, estimateTokensOfMessages, IMAGE_TOKENS, isCjk } from "../src/capy/adapters/platform/token-estimate.mjs";
import { StateFileLock } from "../src/capy/adapters/platform/state-file-lock.mjs";
import { dpapiProtect, dpapiUnprotect, powershellExecutable } from "../src/capy/adapters/platform/dpapi.mjs";
import { redact, redactFields, isSecretKey, truncate } from "../src/capy/observability/redact.mjs";
import { createProxyFetch, resolveProxyUrl, describeProxy } from "../src/capy/adapters/platform/proxy-fetch.mjs";
import { createProxiedWebSocketClass } from "../src/capy/adapters/platform/proxy-websocket.mjs";
import { createGuardedFetch } from "../src/capy/adapters/platform/guarded-fetch.mjs";
import { requestJson, fetchWith429Retry, parseRetryAfterMs } from "../src/capy/adapters/platform/http.mjs";

test("cache: FIFO by last write, special keys and exact TTL boundary", () => {
  let now = 0;
  const cache = new MemoryCache(() => now, 2);
  cache.set("__proto__", 1, 5);
  cache.set("constructor", 2, 5);
  assert.equal(cache.get("__proto__"), 1);
  cache.set("third", 3, 5);
  assert.equal(cache.get("__proto__"), undefined);
  cache.set("constructor", 4, 6);
  cache.set("fourth", 5, 4);
  assert.equal(cache.get("third"), undefined);
  now = 4;
  assert.equal(cache.get("fourth"), undefined);
  assert.equal(cache.get("constructor"), 4);
  now = 6;
  assert.equal(cache.get("constructor"), undefined);
  for (const max of [0, -1, NaN]) {
    const fallback = new MemoryCache(() => now, max);
    assert.equal(fallback.maxEntries, DEFAULT_MAX_ENTRIES);
    for (const ttl of [0, -1, NaN, Infinity]) fallback.set("ignored", 1, ttl);
    assert.equal(fallback.get("ignored"), undefined);
  }
});

test("cache: undefined is an evictable Map key", () => {
  const cache = new MemoryCache(() => 1, 1);
  cache.set(undefined, 1, 5);
  cache.set("next", 2, 5);
  assert.equal(cache.entries.size, 1);
  assert.equal(cache.get("next"), 2);
});

test("cache: fractional capacity never rounds to zero", () => {
  assert.equal(new MemoryCache(Date.now, 0.5).maxEntries, 1);
});

test("cache: invalid clock or overflowing deadline cannot pin entries", () => {
  let now = NaN;
  const cache = new MemoryCache(() => now);
  cache.set("bad", 1, 1);
  now = 2;
  assert.equal(cache.get("bad"), undefined);
  cache.set("ok", 2, 1);
  now = NaN;
  assert.equal(cache.get("ok"), undefined);
  now = Number.MAX_VALUE;
  cache.set("overflow", 3, now);
  assert.equal(cache.get("overflow"), undefined);
});

test("estimate: Unicode code points, long text and multimodal costs", () => {
  const text = "汉𠀀🙂abc";
  assert.equal(estimateTokens(text), 3);
  assert.equal(estimateTokens("a".repeat(400001)), 100001);
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokensOfMessages([{ content: [
    { type: "text", text }, { type: "image_url" },
    { type: "input_file", mediaType: "Application/PDF; charset=x", data: "data:application/pdf;base64,YQ==" }
  ], toolCalls: [{ name: "f", arguments: "{}" }] }]), 4 + IMAGE_TOKENS + 100);
  let prefix = "";
  for (const ch of text.repeat(8)) {
    assert.ok(estimateTokens(prefix + ch) >= estimateTokens(prefix));
    prefix += ch;
  }
});

test("estimate: arbitrary scalar, cyclic and throwing inputs are total", () => {
  const cycle = [];
  cycle.push(cycle);
  for (const item of [1, Symbol(), {}, cycle, { get [Symbol.iterator]() { throw Error(); } }]) {
    assert.equal(estimateTokens(item), 0);
    assert.equal(isCjk(item), false);
  }
  for (const item of [null, undefined, {}, cycle]) assert.equal(estimateTokensOfMessages(item), 0);
});

test("estimate: malformed parts and getters do not discard later valid content", () => {
  const bad = { get type() { throw Error(); } };
  const messages = [null, {}, { get content() { throw Error(); } }, { content: [
    null, bad, { type: "text", text: Symbol() }, { type: "image" },
    { type: "file", get mediaType() { throw Error(); } }, { type: "input_text", text: "文" }
  ], toolCalls: [null, { name: "x", arguments: "{}" }] }, { content: "ok" }];
  messages.push(messages);
  assert.equal(estimateTokensOfMessages(messages), IMAGE_TOKENS + 3);
});

function lockFixture(t) {
  const dir = path.join(os.tmpdir(), randomUUID());
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new StateFileLock(path.join(dir, "state"));
}
function age(lock) {
  const then = new Date(Date.now() - 60_000);
  fs.utimesSync(lock.lockFile, then, then);
}
test("lock: live owner survives age, contention and delayed release", (t) => {
  const lock = lockFixture(t);
  const other = new StateFileLock(lock.file);
  const first = lock.acquireLock();
  assert.ok(first);
  age(lock);
  assert.equal(other.acquireLock(), false);
  assert.ok(lock.owns(first));
  lock.releaseLock(first);
  const next = other.acquireLock();
  assert.ok(next);
  lock.releaseLock(first);
  assert.ok(other.owns(next));
  other.releaseLock(next);
  assert.equal(fs.existsSync(lock.lockFile), false);
});

test("lock: another process cannot acquire a live aged lock", (t) => {
  const lock = lockFixture(t);
  const owner = lock.acquireLock();
  age(lock);
  const moduleUrl = new URL("../src/capy/adapters/platform/state-file-lock.mjs", import.meta.url);
  const source = 'import { StateFileLock } from ' + JSON.stringify(moduleUrl.href) +
    '; process.exitCode = new StateFileLock(process.argv[1]).acquireLock() ? 1 : 0';
  const child = childProcess.spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", source, lock.file],
    { windowsHide: true, timeout: 5000 });
  assert.equal(child.status, 0);
  assert.ok(lock.owns(owner));
  lock.releaseLock(owner);
});

test("lock: preserve damaged markers and permission uncertainty, recover confirmed exit", (t) => {
  const lock = lockFixture(t);
  fs.writeFileSync(lock.lockFile, "not-json");
  age(lock);
  assert.equal(lock.acquireLock(), false);
  assert.equal(fs.readFileSync(lock.lockFile, "utf8"), "not-json");
  fs.unlinkSync(lock.lockFile);
  fs.mkdirSync(lock.lockFile);
  const marker = path.join(lock.lockFile, "42-" + "a".repeat(24));
  fs.writeFileSync(marker, "");
  age(lock);
  let code = "EPERM";
  t.mock.method(process, "kill", () => { throw Object.assign(Error(), { code }); });
  assert.equal(lock.acquireLock(), false);
  code = "ESRCH";
  const owner = lock.acquireLock();
  assert.ok(owner);
  assert.equal(fs.existsSync(marker), false);
  lock.releaseLock(owner);
});

test("lock: stale recovery leaves a replacement marker intact", (t) => {
  const lock = lockFixture(t);
  fs.mkdirSync(lock.lockFile);
  const old = "42-" + "a".repeat(24);
  const fresh = "43-" + "b".repeat(24);
  fs.writeFileSync(path.join(lock.lockFile, old), "");
  age(lock);
  t.mock.method(process, "kill", () => {
    fs.unlinkSync(path.join(lock.lockFile, old));
    fs.writeFileSync(path.join(lock.lockFile, fresh), "");
    throw Object.assign(Error(), { code: "ESRCH" });
  });
  assert.equal(lock.acquireLock(), false);
  assert.ok(lock.owns(fresh));
});

test("lock: failed marker creation releases the empty directory immediately", (t) => {
  const lock = lockFixture(t);
  const write = t.mock.method(fs, "writeFileSync", () => { throw Object.assign(Error(), { code: "EACCES" }); });
  assert.equal(lock.acquireLock(), false);
  write.mock.restore();
  assert.equal(fs.existsSync(lock.lockFile), false);
  const owner = lock.acquireLock();
  assert.ok(owner);
  lock.releaseLock(owner);
});

test("lock: unknown names are neither owners nor removable markers", (t) => {
  const lock = lockFixture(t);
  fs.mkdirSync(lock.lockFile);
  fs.writeFileSync(path.join(lock.lockFile, "damaged"), "");
  assert.equal(lock.owns("damaged"), false);
  lock.releaseLock("damaged");
  assert.ok(fs.existsSync(path.join(lock.lockFile, "damaged")));
});

test("cache: a non-finite read clock cannot serve an expired value", () => {
  let now = 1;
  const cache = new MemoryCache(() => now);
  cache.set("k", 1, 2);
  now = NaN;
  assert.equal(cache.get("k"), undefined);
});

test("cache: a non-finite expiry is discarded", () => {
  const cache = new MemoryCache(() => Number.MAX_VALUE);
  cache.set("k", 1, Number.MAX_VALUE);
  assert.equal(cache.get("k"), undefined);
});

test("lock: malformed marker remains untouched by release", (t) => {
  const lock = lockFixture(t);
  fs.mkdirSync(lock.lockFile);
  fs.writeFileSync(path.join(lock.lockFile, "damaged"), "");
  lock.releaseLock("damaged");
  assert.ok(fs.existsSync(path.join(lock.lockFile, "damaged")));
});

test("estimate: invalid getters in arrays and missing tool fields are ignored", () => {
  const parts = [{ type: "input_text", text: "x" }, null, { type: "output_text", text: "y" }];
  Object.defineProperty(parts, 1, { get() { throw Error(); } });
  assert.equal(estimateTokensOfMessages([{ content: parts, toolCalls: [{}] }]), 1);
  assert.equal(isCjk(null), false);
});

function usePlatform(t, platform) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  t.after(() => Object.defineProperty(process, "platform", descriptor));
}

// No system PowerShell, user profile, real keys or real DPAPI calls.
function fakePowerShell(t, run) {
  usePlatform(t, "win32");
  const calls = [];
  const spawn = t.mock.method(childProcess, "spawn", (exe, args, options) => {
    const child = new EventEmitter();
    const call = { exe, args, options, killed: false };
    calls.push(call);
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { call.killed = true; };
    child.stdin = new EventEmitter();
    child.stdin.end = (input) => {
      call.input = input;
      run(child, call);
    };
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}
const fake = "demo-synthetic-value";
const encoded = Buffer.from(fake).toString("base64");
function clean(error) {
  return ![fake, encoded].some((needle) => String(error).includes(needle));
}

test("DPAPI: stdin only, static script, hidden process and split stdout", async (t) => {
  const calls = fakePowerShell(t, (child) => {
    child.stdout.emit("data", Buffer.from(encoded.slice(0, 3)));
    child.stdout.emit("data", Buffer.from(encoded.slice(3) + "\r\n"));
    child.emit("close", 0);
  });
  assert.equal(await dpapiProtect(fake), encoded);
  assert.equal((await dpapiUnprotect(Buffer.from(fake))).toString(), fake);
  for (const call of calls) {
    assert.equal(call.exe, powershellExecutable());
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.input, encoded);
    assert.ok(call.args.includes("-NonInteractive"));
    const script = Buffer.from(call.args.at(-1), "base64").toString("utf16le");
    assert.match(script, /In\.ReadToEnd/);
    assert.ok(clean(script) && clean(call.args));
  }
});

test("DPAPI: non-Windows never launches PowerShell", async (t) => {
  usePlatform(t, "linux");
  await assert.rejects(dpapiProtect(fake), /Windows/);
  await assert.rejects(dpapiUnprotect(Buffer.from(fake)), /Windows/);
});

test("DPAPI: no stderr or stdout in nonzero exit diagnostics", async (t) => {
  fakePowerShell(t, (child) => {
    child.stderr.emit("data", Buffer.from(fake + encoded));
    child.stdout.emit("data", Buffer.from(encoded));
    child.emit("close", 1);
  });
  await assert.rejects(dpapiProtect(fake), (error) => clean(error) && /exited 1/.test(error.message));
});

test("DPAPI: stdin failure terminates child and discards error details", async (t) => {
  const calls = fakePowerShell(t, (child) => {
    child.stdin.emit("error", Error(fake));
    child.emit("close", 1);
  });
  await assert.rejects(dpapiProtect(fake), clean);
  assert.equal(calls[0].killed, true);
});

test("DPAPI: spawn failure does not echo arguments", async (t) => {
  fakePowerShell(t, (child) => child.emit("error", Error(encoded)));
  await assert.rejects(dpapiProtect(fake), clean);
});

test("DPAPI: reject empty credentials before launching", async (t) => {
  const calls = fakePowerShell(t, (child) => child.emit("close", 0));
  await assert.rejects(dpapiProtect(""));
  await assert.rejects(dpapiUnprotect(Buffer.alloc(0)));
  assert.equal(calls.length, 0);
});

test("DPAPI: successful exit requires canonical nonempty base64", async (t) => {
  let output;
  fakePowerShell(t, (child) => {
    child.stdout.emit("data", Buffer.from(output));
    child.emit("close", 0);
  });
  for (output of ["", "!bad!", "YQ", "YR=="]) {
    await assert.rejects(dpapiUnprotect(Buffer.from(fake)), clean);
    await assert.rejects(dpapiProtect(fake), clean);
  }
});

test("DPAPI: timeout kills child and ignores late exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let running;
  const calls = fakePowerShell(t, (child) => { running = child; });
  const pending = assert.rejects(dpapiProtect(fake), /timed out/);
  t.mock.timers.tick(15000);
  running.emit("close", 0);
  await pending;
  assert.equal(calls[0].killed, true);
});

test("redact: existing token, signature and URL forms", () => {
  const jwt = ["eyJ" + "X".repeat(12), "Y".repeat(12), "Z".repeat(12)].join(".");
  for (const text of ["Bearer " + fake, "authorization: Basic " + fake,
    "cookie: sid=" + fake, "x-api-key: " + fake, "?X-Amz-Signature=" + fake,
    "https://demo:" + fake + "@proxy.example.test", "capy_" + fake, "access_token=" + fake]) {
    assert.ok(clean(redact(text)));
  }
  assert.equal(redact(jwt), "[jwt]");
  assert.match(truncate("x".repeat(600)), /len=600/);
});

test("redact: quoted headers, escaped values and username-only URLs", () => {
  for (const text of [JSON.stringify({ Authorization: fake, Cookie: fake, "X-Api-Key": fake }),
    JSON.stringify({ password: 'part"' + fake }), "Authorization: Custom " + fake,
    "https://" + fake + "@proxy.example.test", "apiKey='" + fake + "'"]) {
    assert.ok(clean(redact(text)));
  }
});

test("redact: contact data, private addresses and user paths", () => {
  const phone = ["139", "0000", "0000"].join("");
  const email = "demo" + "@example.test";
  const home = ["F:", "Users", "demo-user", "file"].join("/");
  for (const value of [phone, email, [10, 0, 1, 2].join("."), [172, 21, 2, 3].join("."),
    [192, 168, 1, 5].join("."), home, home.replaceAll("/", "\\")]) {
    assert.ok(!redact("record " + value).includes(value));
  }
  assert.equal(redact("198.51.100.1"), "198.51.100.1");
});

test("redact: secret key aliases cover headers, API keys and session identifiers", () => {
  for (const key of ["api_key", "apiKey", "private_key", "sid", "sessionId", "authorization",
    "x-api-key", "set-cookie", "proxyAuthorization", "accessToken", "clientSecret"]) {
    assert.equal(isSecretKey(key), true, key);
    assert.equal(redactFields({ [key]: fake })[key], "[redacted]");
  }
  assert.equal(isSecretKey("monkey"), false);
});

test("redact: accessors and non-enumerables are never evaluated", () => {
  let reads = 0;
  const fields = { safe: 7, get password() { reads++; throw Error(fake); },
    nested: { get broken() { reads++; throw Error(fake); } } };
  Object.defineProperty(fields, "hidden", { value: fake });
  const result = redactFields(fields);
  assert.equal(result.safe, 7);
  assert.equal(result.password, "[redacted]");
  assert.equal(reads, 0);
  assert.ok(clean(JSON.stringify(result)));
});

test("redact: cyclic collections, errors, BigInt and deep arrays stay JSON-safe", () => {
  const values = new Map([["secret", fake], ["count", 5n]]);
  const set = new Set(["Bearer " + fake, 2n]);
  const fields = { values, set, nested: [[[[[{ x: fake }]]]]], error: Error("Bearer " + fake) };
  fields.self = fields;
  set.add(set);
  const result = redactFields(fields);
  const json = JSON.stringify(result);
  assert.ok(clean(json));
  assert.equal(result.values.count, "5");
  assert.equal(result.values.secret, "[redacted]");
  assert.equal(result.set[1], "2");
  assert.match(json, /depth-limit/);
});

test("redact: safe own keys and throwing object conversion", () => {
  const poison = { toString() { throw Error(fake); } };
  const fields = { ["__proto__"]: { x: 1 }, error: Object.defineProperty(Error(), "message", {
    get() { throw Error(fake); }
  }) };
  const result = redactFields(fields);
  assert.equal(result.x, undefined);
  assert.ok(Object.hasOwn(result, "__proto__"));
  assert.ok(clean(redact(poison)));
  assert.ok(clean(truncate(poison)));
  assert.ok(clean(JSON.stringify(result)));
});

test("redact: throwing array entries and revoked proxies do not break logging", () => {
  const array = [fake, 1];
  Object.defineProperty(array, 0, { get() { throw Error(fake); } });
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const result = redactFields({ array, proxy, ok: true });
  assert.equal(result.array[1], 1);
  assert.equal(result.ok, true);
  assert.ok(clean(JSON.stringify(result)));
});

test("DPAPI: malformed base64 bytes cannot be accepted as partial plaintext", async (t) => {
  fakePowerShell(t, (child) => {
    child.stdout.emit("data", Buffer.from(encoded + "!"));
    child.emit("close", 0);
  });
  await assert.rejects(dpapiUnprotect(Buffer.from(fake)), clean);
});

test("DPAPI: output size is bounded even before process exit", async (t) => {
  const calls = fakePowerShell(t, (child) => {
    child.stdout.emit("data", Buffer.alloc(1024 * 1024 + 4, 65));
    child.emit("close", 0);
  });
  await assert.rejects(dpapiProtect(fake), clean);
  assert.ok(calls[0].killed);
});

test("redact: throwing string conversion is contained", () => {
  const bad = { toString() { throw Error(fake); } };
  assert.ok(clean(redact(bad)));
  assert.ok(clean(truncate(bad)));
  assert.doesNotThrow(() => isSecretKey(bad));
});

test("redact: property names cannot change the output prototype", () => {
  const result = redactFields({ ["__proto__"]: { x: 1 } });
  assert.equal(result.x, undefined);
  assert.ok(Object.hasOwn(result, "__proto__"));
});

test("redact: every synthetic privacy fixture is masked", () => {
  const examples = ["apiKey='" + fake + "'", "Authorization: Custom " + fake,
    JSON.stringify({ password: 'part"' + fake }), "https://" + fake + "@proxy.example.test",
    "demo" + "@example.test", [10, 0, 1, 2].join("."), [172, 21, 2, 3].join("."),
    [192, 168, 1, 5].join("."), ["F:", "Users", "demo-user", "file"].join("/")];
  assert.deepEqual(examples.map((s) => clean(redact(s)) && redact(s) !== s), examples.map(() => true));
});

function override(t, object, key, value) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (value === undefined) delete object[key];
  else object[key] = value;
  t.after(() => {
    if (descriptor) Object.defineProperty(object, key, descriptor);
    else delete object[key];
  });
}
function proxyEnv(t, rules = "", fallback = "") {
  override(t, process.env, "NO_PROXY", rules);
  override(t, process.env, "MAGPIE_CAPY_PROXY_FALLBACK", fallback);
}
const proxy = "http://demo:" + fake + "@proxy.example.test:8080";
const target = "https://api.example.test/path";

test("proxy: explicit precedence, opt-out and credential-free label", () => {
  const env = { HTTPS_PROXY: proxy, http_proxy: "plain.example.test:8080" };
  assert.equal(resolveProxyUrl({ env }), proxy);
  assert.equal(resolveProxyUrl({ proxy: false, env }), "");
  assert.equal(resolveProxyUrl({ env: { ...env, MAGPIE_CAPY_PROXY: "OFF" } }), "");
  assert.equal(resolveProxyUrl({ env, proxy: "chosen.example.test:8080" }), "http://chosen.example.test:8080");
  assert.equal(describeProxy(proxy), "http://proxy.example.test:8080");
});

test("proxy: single Windows mapping and equals in proxy userinfo", () => {
  const address = "http://demo:" + fake + "=part@" + "proxy.example.test:8000";
  assert.deepEqual(["https=" + address, "http=other.example.test;https=" + address].map(
    (value) => resolveProxyUrl({ proxy: value })), Array(2).fill(new URL(address).href.slice(0, -1)));
});

test("proxy: invalid configured proxy cannot silently select direct", () => {
  for (const config of [{ proxy: "http://[" }, { env: { MAGPIE_CAPY_PROXY: "http://[" } }])
    assert.throws(() => resolveProxyUrl(config), { kind: "upstream_unavailable" });
});

test("proxy: NO_PROXY ports, label boundaries, IPv6 and local bypass", async (t) => {
  override(t, globalThis, "Bun", {});
  proxyEnv(t, ".example.test:443,other.test,*.wild.test,[2001:db8::1]:8443");
  const fetch = createProxyFetch(async (_, init) => Boolean(init.proxy), proxy);
  const results = [];
  for (const url of [target, "https://api.example.test:444", "https://notexample.test", "https://other.test",
    "https://sub.wild.test", "https://[2001:db8::1]:8443", "http://[::1]", "http://localhost."])
    results.push(await fetch(url));
  assert.deepEqual(results, [false, true, true, false, false, false, false, false]);
  process.env.NO_PROXY = "*";
  assert.equal(await fetch(target), false);
});

test("proxy: HTTPS forwards signal and proxy, errors do not echo userinfo", async (t) => {
  override(t, globalThis, "Bun", {});
  proxyEnv(t);
  const controller = new AbortController();
  const calls = [];
  const fetch = createProxyFetch(async (_, init) => {
    calls.push(init);
    throw Error("proxy connect " + proxy);
  }, proxy);
  await assert.rejects(fetch(target, { signal: controller.signal }), clean);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].proxy, proxy);
  assert.equal(calls[0].signal, controller.signal);
});

test("proxy: prior cancellation is observed before dispatch", async (t) => {
  override(t, globalThis, "Bun", {});
  proxyEnv(t);
  let calls = 0;
  const fetch = createProxyFetch(async () => ++calls, proxy);
  await assert.rejects(fetch(target, { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(calls, 0);
});

test("proxy: cancellation during connection never triggers direct fallback", async (t) => {
  override(t, globalThis, "Bun", {});
  proxyEnv(t, "", "direct");
  const controller = new AbortController();
  let calls = 0;
  const fetch = createProxyFetch(async () => {
    calls++;
    controller.abort();
    throw Error("ECONNREFUSED");
  }, proxy);
  await assert.rejects(fetch(new Request(target, { signal: controller.signal })), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("proxy: direct fallback is explicit and warns once without credentials", async (t) => {
  override(t, globalThis, "Bun", {});
  proxyEnv(t, "", "direct");
  const warnings = [];
  const fetch = createProxyFetch(async (_, init) => {
    if (init.proxy) throw Error("ECONNREFUSED " + proxy);
    return "direct";
  }, proxy, { onWarn: (s) => warnings.push(s) });
  assert.equal(await fetch(target), "direct");
  assert.equal(await fetch(target), "direct");
  assert.equal(warnings.length, 1);
  assert.ok(clean(warnings));
});

test("proxy: concurrent Node callers share pending dispatcher initialization", async (t) => {
  override(t, globalThis, "Bun", undefined);
  proxyEnv(t);
  const fetch = createProxyFetch(async (_, init) => init.dispatcher, proxy);
  const order = [];
  const results = await Promise.allSettled([1, 2].map((n) =>
    fetch(target).finally(() => order.push(n))));
  assert.deepEqual(order, [1, 2]);
  assert.equal(results[0].status, results[1].status);
  if (results[0].status === "fulfilled") {
    assert.ok(results[0].value);
    assert.equal(results[0].value, results[1].value);
    await results[0].value.close();
  } else {
    assert.equal(results[0].reason.kind, "upstream_unavailable");
    assert.ok(clean(results[0].reason));
  }
});

test("ws: load failure is safe and retriable", async () => {
  await assert.rejects(createProxiedWebSocketClass(proxy, { loadWs: async () => { throw Error(proxy); } }), clean);
});

test("ws: WSS forwards options and respects local and NO_PROXY routes", async (t) => {
  proxyEnv(t, "example.test:443");
  const Ws = await createProxiedWebSocketClass(proxy, {
    loadWs: async () => class { constructor(url, init) { this.init = init; } }
  });
  const signal = new AbortController().signal;
  const proxied = new Ws("wss://remote.test", { signal, handshakeTimeout: 100 });
  assert.equal(proxied.init.proxy, proxy);
  assert.equal(proxied.init.signal, signal);
  assert.equal(proxied.init.handshakeTimeout, 100);
  assert.equal(new Ws("wss://api.example.test").init.proxy, undefined);
  assert.equal(new Ws("ws://localhost").init.proxy, undefined);
});

test("ws: injected loaders remain independent across instances", async (t) => {
  proxyEnv(t);
  const loaders = [1, 2].map((id) => () => class { constructor() { this.id = id; } });
  const ids = [];
  for (const loadWs of loaders) {
    const Ws = await createProxiedWebSocketClass(proxy, { loadWs });
    ids.push(new Ws("wss://remote.test").id);
  }
  assert.deepEqual(ids, [1, 2]);
});

test("ws: constructor failures are sanitized and pre-abort skips construction", async (t) => {
  proxyEnv(t);
  let calls = 0;
  const Ws = await createProxiedWebSocketClass(proxy, {
    loadWs: () => class { constructor() { calls++; throw Error(proxy); } }
  });
  assert.throws(() => new Ws("wss://remote.test"), clean);
  assert.throws(() => new Ws("wss://remote.test", { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(calls, 1);
});

function redirectTo(location, cancel = () => {}, status = 302) {
  return new Response(new ReadableStream({ cancel }), { status, headers: { location } });
}

test("guard: blocked protocols, ports, hosts, userinfo and mixed DNS never dispatch", async () => {
  let calls = 0;
  const fetch = createGuardedFetch(async () => { calls++; }, {
    requireHttps: true, lookup: async () => [{ address: "198.51.100.1" }, { address: "::1" }]
  });
  for (const url of ["file:///demo", "http://example.test", "https://example.test:9000",
    "https://localhost", "https://[::1]", "https://demo@example.test", target])
    await assert.rejects(fetch(url), { kind: "invalid_request" });
  assert.equal(calls, 0);
});

test("guard: manual redirects revalidate each hop and cancel intermediate bodies", async () => {
  let cancelled = 0;
  let calls = 0;
  const fetch = createGuardedFetch(async (_, init) => {
    assert.equal(init.redirect, "manual");
    calls++;
    return redirectTo("https://localhost", () => { cancelled++; });
  }, { skipDnsCheck: true });
  await assert.rejects(fetch(target), { kind: "invalid_request" });
  assert.equal(calls, 1);
  assert.equal(cancelled, 1);
  const first = redirectTo("/next");
  const noFollow = createGuardedFetch(async () => first, { skipDnsCheck: true, maxRedirects: 0 });
  assert.equal(await noFollow(target), first);
  assert.equal(first.bodyUsed, false);
  await first.body.cancel();
});

test("guard: malformed Location is sanitized and its body is cancelled", async () => {
  let cancelled = false;
  const fetch = createGuardedFetch(async () => redirectTo("https://[" + fake, () => { cancelled = true; }),
    { skipDnsCheck: true });
  await assert.rejects(fetch(target), (e) => clean(e) && e.kind === "invalid_request");
  assert.equal(cancelled, true);
});

test("guard: credentials only survive same-origin redirects", async () => {
  const names = ["authorization", "proxy-authorization", "cookie", "x-api-key", "x-auth-token"];
  const headers = Object.fromEntries(names.map((key) => [key, fake]));
  const results = [];
  for (const next of ["/ok", "http://api.example.test", "https://remote.test"]) {
    let calls = 0;
    const fetch = createGuardedFetch(async (_, init) => {
      if (++calls === 1) return redirectTo(next);
      results.push(names.filter((key) => new Headers(init.headers).has(key)));
      return new Response();
    }, { skipDnsCheck: true });
    await fetch(target, { headers });
  }
  assert.deepEqual(results, [names, [], []]);
  assert.equal(headers.authorization, fake);
});

test("guard: POST redirect to GET drops body and entity headers", async () => {
  const seen = [];
  const fetch = createGuardedFetch(async (_, init) => {
    seen.push([init.method, init.body, new Headers(init.headers).has("content-type")]);
    return seen.length === 1 ? redirectTo("https://remote.test", undefined, 303) : new Response();
  }, { skipDnsCheck: true });
  await fetch(target, { method: "POST", body: fake, headers: { "content-type": "text/plain" } });
  assert.deepEqual(seen, [["POST", fake, true], ["GET", undefined, false]]);
});

test("guard: a cross-origin preserving redirect cannot replay a body", async () => {
  let calls = 0;
  const fetch = createGuardedFetch(async () => ++calls === 1 ?
    redirectTo("https://remote.test", undefined, 307) : new Response(), { skipDnsCheck: true });
  await assert.rejects(fetch(target, { method: "PUT", body: fake }), { kind: "invalid_request" });
  assert.equal(calls, 1);
});

test("guard: aborted Request never starts DNS and preserves the reason", async () => {
  let calls = 0;
  const reason = Error("stopped");
  const fetch = createGuardedFetch(async () => new Response(), { lookup: async () => { calls++; return []; } });
  await assert.rejects(fetch(new Request(target, { signal: AbortSignal.abort(reason) })), (e) => e === reason);
  assert.equal(calls, 0);
});

test("guard: timeout covers DNS, late lookup cannot dispatch", async () => {
  let calls = 0;
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const fetch = createGuardedFetch(async () => { calls++; }, { lookup: () => pending, timeoutMs: 10 });
  const watchdog = setTimeout(() => finish([]), 200);
  try {
    await assert.rejects(fetch(target), { name: "TimeoutError" });
  } finally {
    clearTimeout(watchdog);
    finish([]);
  }
  assert.equal(calls, 0);
});

test("guard: cancellation interrupts pending fetch and disposes late responses", async () => {
  const controller = new AbortController();
  let finish;
  let cancelled = false;
  const late = new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  const fetch = createGuardedFetch(async () => {
    controller.abort();
    return new Promise((resolve) => { finish = resolve; });
  }, { skipDnsCheck: true });
  const watchdog = setTimeout(() => finish(late), 200);
  try {
    await assert.rejects(fetch(target, { signal: controller.signal }), { name: "AbortError" });
  } finally {
    clearTimeout(watchdog);
    finish(late);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(cancelled);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("guard: NO_PROXY direct route restores DNS validation", async (t) => {
  override(t, globalThis, "Bun", {});
  proxyEnv(t, "example.test");
  let calls = 0;
  const base = createProxyFetch(async () => { calls++; return new Response(); }, proxy);
  const fetch = createGuardedFetch(base, { skipDnsCheck: true, lookup: async () => [{ address: "::1" }] });
  await assert.rejects(fetch(target), { kind: "invalid_request" });
  assert.equal(calls, 0);
});

test("guard: fallback to direct checks DNS only on switching routes", async (t) => {
  override(t, globalThis, "Bun", {});
  proxyEnv(t, "", "direct");
  const steps = [];
  const base = createProxyFetch(async (_, init) => {
    if (init.proxy) {
      steps.push("proxy");
      throw Error("ECONNREFUSED");
    }
    steps.push("direct");
    return new Response();
  }, proxy);
  const fetch = createGuardedFetch(base, {
    skipDnsCheck: true, lookup: async () => { steps.push("lookup"); return [{ address: "::1" }]; }
  });
  await assert.rejects(fetch(target), { kind: "invalid_request" });
  assert.deepEqual(steps, ["proxy", "lookup"]);
});

test("guard: invalid redirect limit cannot disable the default bound", async () => {
  let calls = 0;
  const fetch = createGuardedFetch(async () => ++calls < 6 ? redirectTo("/next") : new Response(),
    { maxRedirects: NaN, skipDnsCheck: true });
  const response = await fetch(target);
  await response.body?.cancel();
  assert.equal(calls, 4);
});

test("guard: Request headers and method survive a same-origin redirect", async () => {
  const seen = [];
  const fetch = createGuardedFetch(async (_, init) => {
    seen.push([init.method, new Headers(init.headers).get("x-demo")]);
    return seen.length === 1 ? redirectTo("/next") : new Response();
  }, { skipDnsCheck: true });
  await fetch(new Request(target, { method: "HEAD", headers: { "x-demo": "yes" } }));
  assert.deepEqual(seen, [["HEAD", "yes"], ["HEAD", "yes"]]);
});

test("guard: an invalid URL or failed synchronous resolver is a sanitized request error", async () => {
  const fetch = createGuardedFetch(async () => assert.fail(), { lookup() { throw Error(fake); } });
  for (const value of ["https://[" + fake, target])
    await assert.rejects(fetch(value), (e) => e.kind === "invalid_request" && clean(e));
});

test("guard: fallback signal composition releases the parent listener on timeout", async (t) => {
  override(t, AbortSignal, "any", undefined);
  const controller = new AbortController();
  const fetch = createGuardedFetch(async (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }), { skipDnsCheck: true, timeoutMs: 5 });
  const watchdog = setTimeout(() => controller.abort(), 300);
  try {
    await assert.rejects(fetch(target, { signal: controller.signal }), { name: "TimeoutError" });
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally {
    clearTimeout(watchdog);
  }
});

function chunks(values, options = {}) {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const value of values) controller.enqueue(value);
      if (!options.open) controller.close();
    },
    cancel() { cancelled = true; }
  }), { status: options.status ?? 200 });
  return { response, cancelled: () => cancelled };
}
const utf8 = (text) => new TextEncoder().encode(text);

test("http: split UTF-8 JSON, successful NDJSON and empty response stay compatible", async () => {
  const data = JSON.stringify({ name: "测试", token: fake });
  const bytes = utf8(data);
  const { response } = chunks([bytes.slice(0, 10), bytes.slice(10)]);
  const result = await requestJson(async () => response, target);
  assert.equal(result.text, data);
  assert.deepEqual(result.body, JSON.parse(data));
  const ndjson = data + "\n" + data;
  const frames = await requestJson(async () => new Response(ndjson), target);
  assert.equal(frames.body, null);
  assert.equal(frames.text, ndjson);
  assert.equal((await requestJson(async () => new Response(null, { status: 204 }), target)).text, "");
});

test("http: non-2xx JSON preserves classification and sanitizes fields and fallback", async () => {
  const payload = { _tag: "Rejected", code: "demo", message: "Bearer " + fake,
    nested: { api_key: fake }, token: fake };
  const { text, body } = await requestJson(async () => new Response(JSON.stringify(payload), { status: 400 }),
    target, {}, 300, { retryEmpty400: true });
  assert.equal(body._tag, payload._tag);
  assert.equal(body.code, payload.code);
  assert.ok(clean(text) && clean(JSON.stringify(body)));
});

test("http: malformed non-2xx JSON fallback cannot echo headers", async () => {
  const { text, body } = await requestJson(async () => new Response("Authorization: Bearer " + fake, { status: 503 }), target);
  assert.equal(body, null);
  assert.ok(clean(text));
});

test("http: transport errors cannot leak proxy details through message or cause", async () => {
  await assert.rejects(requestJson(async () => { throw Error("connect " + proxy); }, target),
    (e) => e.kind === "upstream_unavailable" && clean(e.message) && clean(e.cause));
});

test("http: error responses cap at 64 KiB and release the stream", async () => {
  const { response, cancelled } = chunks([utf8("x".repeat(65537)), utf8("tail")], { status: 500 });
  const { text, body } = await requestJson(async () => response, target);
  assert.ok(Buffer.byteLength(text) <= 65536);
  assert.ok(!text.includes("tail"));
  assert.equal(body, null);
  assert.ok(cancelled());
  assert.equal(response.body.locked, false);
});

test("http: JSON larger than 16 MiB is rejected before further reads", async () => {
  const block = new Uint8Array(1024 * 1024);
  const { response, cancelled } = chunks([...Array(17).fill(block), utf8("tail")]);
  await assert.rejects(requestJson(async () => response, target), { kind: "upstream_error" });
  assert.ok(cancelled());
  assert.equal(response.body.locked, false);
});

test("http: timeout cancels body reader and releases lock", async () => {
  const { response, cancelled } = chunks([], { open: true });
  await assert.rejects(requestJson(async () => response, target, {}, 10), { kind: "upstream_timeout" });
  assert.ok(cancelled());
  assert.equal(response.body.locked, false);
});

test("http: external cancellation during read cancels stream and removes listeners", async () => {
  const controller = new AbortController();
  const { response, cancelled } = chunks([], { open: true });
  const result = requestJson(async () => response, target, { signal: controller.signal }, 500);
  setImmediate(() => controller.abort());
  await assert.rejects(result, { kind: "upstream_unavailable" });
  assert.ok(cancelled());
  assert.equal(response.body.locked, false);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("http: pre-aborted requests and retry loops never call transport", async () => {
  const init = { signal: AbortSignal.abort() };
  let calls = 0;
  const fetch = async () => { calls++; return new Response(); };
  await assert.rejects(requestJson(fetch, target, init), { kind: "upstream_unavailable" });
  await assert.rejects(fetchWith429Retry(fetch, target, init), { name: "AbortError" });
  assert.equal(calls, 0);
});

test("http: headers timeout also bounds an uncooperative transport", async () => {
  const { response, cancelled } = chunks([], { open: true });
  let finish;
  const fetch = () => new Promise((resolve) => { finish = resolve; });
  const watchdog = setTimeout(() => finish(response), 150);
  try {
    await assert.rejects(requestJson(fetch, target, {}, 10), { kind: "upstream_timeout" });
  } finally {
    clearTimeout(watchdog);
    finish(response);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(cancelled());
});

test("http: failed 400 body read is not an empty-body rate limit", async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    return new Response(new ReadableStream({ start(controller) { controller.error(Error("read failed")); } }), { status: 400 });
  };
  await assert.rejects(requestJson(fetch, target, {}, 300, { retryEmpty400: true, sleep: async () => {} }),
    { kind: "upstream_unavailable" });
  assert.equal(calls, 1);
});

test("http: empty-400 probe is bounded by attempt timeout", async () => {
  let finish;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { finish = () => controller.close(); },
    cancel() { cancelled = true; }
  }), { status: 400 });
  const watchdog = setTimeout(finish, 200);
  try {
    await assert.rejects(requestJson(async () => response, target, {}, 10,
      { retryEmpty400: true, maxRetries: 0 }), { kind: "upstream_timeout" });
    assert.ok(cancelled);
  } finally {
    clearTimeout(watchdog);
  }
});

test("http: long Retry-After on empty 400 returns readable response", async () => {
  const response = await fetchWith429Retry(async () => new Response(" ", {
    status: 400, headers: { "retry-after": "120" }
  }), target, {}, { retryEmpty400: true, sleep: () => assert.fail() });
  assert.equal(await response.text(), " ");
});

test("http: 429 discards intermediate streams and stops on cancelled backoff", async () => {
  const controller = new AbortController();
  let calls = 0;
  const { response, cancelled } = chunks([], { status: 429, open: true });
  const fetch = async () => ++calls === 1 ? response : new Response();
  await assert.rejects(fetchWith429Retry(fetch, target, { signal: controller.signal },
    { sleep: async () => controller.abort() }), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.ok(cancelled());
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("http: streaming fetch keeps the outer signal after headers", async () => {
  let transportSignal;
  const controller = new AbortController();
  await fetchWith429Retry(async (_, { signal }) => { transportSignal = signal; return new Response(); },
    target, { signal: controller.signal });
  controller.abort();
  assert.ok(transportSignal.aborted);
});

test("http: parseRetryAfterMs never returns nonfinite delay", () => {
  assert.equal(parseRetryAfterMs("1" + "0".repeat(307)), null);
  assert.equal(parseRetryAfterMs("0"), 0);
  assert.equal(parseRetryAfterMs("invalid"), null);
});

test("http: custom text reader preserves caller cancellation semantics", async () => {
  const controller = new AbortController();
  const response = new Response("", { status: 403 });
  response.text = async () => {
    controller.abort();
    throw controller.signal.reason;
  };
  await assert.rejects(requestJson(async () => response, target, { signal: controller.signal }),
    { kind: "upstream_unavailable" });
  assert.ok(controller.signal.aborted);
});

test("guard: an already confirmed PUT survives same-turn cancellation", async () => {
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const fetch = createGuardedFetch(async () => {
    ready.resolve();
    return sent.promise;
  }, { skipDnsCheck: true, maxRedirects: 0 });
  const upload = fetch(target, { method: "PUT", body: "demo", signal: controller.signal });
  await ready.promise;
  sent.resolve(new Response(null, { status: 204 }));
  controller.abort();
  assert.equal((await upload).status, 204);
});

test("guard: pending PUT still responds to external cancellation", async () => {
  const controller = new AbortController();
  const sent = Promise.withResolvers();
  const fetch = createGuardedFetch(async () => {
    controller.abort();
    return sent.promise;
  }, { skipDnsCheck: true, maxRedirects: 0 });
  const watchdog = setTimeout(() => sent.resolve(new Response()), 300);
  try {
    await assert.rejects(fetch(target, { method: "PUT", body: "demo", signal: controller.signal }), { name: "AbortError" });
  } finally {
    clearTimeout(watchdog);
    sent.resolve(new Response());
  }
});

// 边界按收到的字节数计算。附件、SSE 和磁盘快照不走 requestJson。
test("limits: success accepts exactly 16 MiB and identifies an oversized response", async () => {
  const size = 16 * 1024 * 1024;
  const data = new Uint8Array(size).fill(32);
  data.set(utf8('{"ok":true}'));
  const result = await requestJson(async () => new Response(data), target);
  assert.deepEqual(result.body, { ok: true });
  assert.equal(result.text.length, size);
  const { response } = chunks([data, utf8(" ")]);
  await assert.rejects(requestJson(async () => response, target),
    (error) => error.kind === "upstream_error" && /16 MiB/.test(error.message));
});

test("limits: oversized error does not expose partial JSON or retry a blank prefix", async () => {
  const tokenPrefix = '{"' + ["access", "token"].join("_") + '":"' + fake;
  for (const prefix of [tokenPrefix, " ".repeat(65536)]) {
    let attempts = 0;
    const { body, text } = await requestJson(async () => {
      attempts++;
      return new Response(prefix + "x".repeat(65537) + '"}', { status: 400 });
    }, target, {}, 2000, { retryEmpty400: true, sleep: async () => {} });
    assert.equal(attempts, 1);
    assert.equal(body, null);
    assert.ok(clean(text));
    assert.match(text, /64 KiB/);
  }
});

test("limits: error diagnostics stay inside 64 KiB after redaction", async () => {
  const raw = JSON.stringify({ token: "x", message: "" });
  const payload = raw.replace('""', '"' + "a".repeat(65536 - raw.length) + '"');
  const result = await requestJson(async () => new Response(payload, { status: 403 }), target);
  assert.equal(result.body.token, "[redacted]");
  assert.ok(Buffer.byteLength(result.text) <= 65536);
});

test("limits: DPAPI identifies the stdout limit without echoing data", async (t) => {
  fakePowerShell(t, (child) => {
    child.stdout.emit("data", Buffer.alloc(1024 * 1024 + 4, 65));
    child.emit("close", 0);
  });
  await assert.rejects(dpapiProtect(fake), (error) => clean(error) && /1 MiB/.test(error.message));
});

test("limits: canonical DPAPI output at the limit accepts PowerShell CRLF", async (t) => {
  fakePowerShell(t, (child) => {
    child.stdout.emit("data", Buffer.alloc(1024 * 1024, 65));
    child.stdout.emit("data", Buffer.from("\r\n"));
    child.emit("close", 0);
  });
  assert.equal((await dpapiProtect(fake)).length, 1024 * 1024);
});

test("guard: completed and rejected requests detach fallback cancellation immediately", async (t) => {
  override(t, AbortSignal, "any", undefined);
  const controller = new AbortController();
  const init = { signal: controller.signal };
  const guarded = createGuardedFetch(async () => new Response("ok"), { skipDnsCheck: true });
  const response = await guarded(target, init);
  assert.equal(await response.text(), "ok");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  await assert.rejects(guarded("https://localhost/", init), { kind: "invalid_request" });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

function trackRequestTimers(t, attemptMs, guardMs) {
  const pending = new Set();
  const schedule = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  override(t, globalThis, "setTimeout", (fn, ms, ...args) => {
    const timer = schedule(fn, ms, ...args);
    if (ms === attemptMs || ms === guardMs)
      pending.add(timer);
    return timer;
  });
  override(t, globalThis, "clearTimeout", (timer) => {
    pending.delete(timer);
    clear(timer);
  });
  return pending;
}

for (const scenario of ["body timeout", "guard timeout", "external abort", "blocked redirect"]) {
  test("loopback: " + scenario + " closes the stream and detaches cancellation", { timeout: 8000 }, async (t) => {
    const { createServer } = await import("node:http");
    const { once } = await import("node:events");
    const redirect = scenario === "blocked redirect";
    let closed;
    const server = createServer((req, res) => {
      closed = new Promise((resolve) => req.socket.once("close", resolve));
      res.writeHead(redirect ? 302 : 200, {
        connection: "close",
        ...(redirect ? { location: origin } : {})
      });
      res.write("sample"); // 一直不发 EOF，必须由客户端主动关闭。
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    const { port } = server.address();
    const origin = "http://127.0.0.1:" + port;
    const controller = new AbortController();
    const attemptMs = scenario === "body timeout" ? 503 : 12001;
    const guardMs = scenario === "guard timeout" ? 509 : 12007;
    const pending = trackRequestTimers(t, attemptMs, guardMs);

    let calls = 0;
    let reading = false;
    let attempt;
    let transport;
    const guarded = createGuardedFetch(async (_, init) => {
      calls++;
      transport = init.signal;
      // 只有测试传输层连接回环，地址检查和重定向仍走生产逻辑。
      const response = await fetch(origin, { ...init, headers: { connection: "close" } });
      if (!redirect) {
        setImmediate(() => {
          reading = response.body.locked;
          if (scenario === "external abort")
            controller.abort();
        });
      }
      return response;
    }, { allowPorts: [port], skipDnsCheck: true, timeoutMs: guardMs });
    await assert.rejects(guarded(origin), { kind: "invalid_request" });
    assert.equal(calls, 0);
    const result = requestJson((url, init) => {
      attempt = init.signal;
      return guarded(url, init);
    }, "http://example.test:" + port, { signal: controller.signal }, attemptMs);
    const kind = redirect ? "invalid_request" : scenario === "external abort" ? "upstream_unavailable" : "upstream_timeout";
    await assert.rejects(result, { kind });
    assert.equal(calls, 1);
    assert.equal(reading, !redirect);
    assert.ok(closed);
    await closed;
    await new Promise((resolve) => setImmediate(resolve));
    for (const signal of [controller.signal, attempt, transport])
      assert.equal(getEventListeners(signal, "abort").length, 0);
    assert.equal(pending.size, 0);
  });
}

// 两个进程都已读到同一代陈旧标记才允许回收。延迟一方可稳定覆盖目录已换代的窗口。
async function competeForStaleLock() {
  const { default: fs } = await import("node:fs");
  const [source, file, role, mode] = process.argv.slice(1);
  const { StateFileLock } = await import(source);
  const lock = new StateFileLock(file);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  function waitFor(suffix) {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(file + suffix)) {
      if (Date.now() >= deadline)
        throw new Error("lock barrier timed out");
      Atomics.wait(pause, 0, 0, 5);
    }
  }
  const read = fs.readdirSync;
  fs.readdirSync = (name, ...args) => {
    const names = read(name, ...args);
    if (name === lock.lockFile) {
      fs.readdirSync = read;
      fs.writeFileSync(file + role, names[0] ?? "");
      waitFor(role === ".a" ? ".b" : ".a");
      if (mode === "delayed" && role === ".b")
        waitFor(".held");
    }
    return names;
  };
  const owner = lock.acquireLock();
  if (owner) {
    fs.writeFileSync(file + ".held", owner, { flag: "wx" });
    waitFor(".lost");
    if (!lock.owns(owner))
      throw new Error("winner lost its marker");
  } else {
    fs.writeFileSync(file + ".lost", role);
  }
}

for (const mode of ["simultaneous", "delayed"]) {
  test("locks: " + mode + " stale recovery preserves the winning process marker", { timeout: 15000 }, async () => {
    const { spawn } = await import("node:child_process");
    const { randomUUID } = await import("node:crypto");
    const fs = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = join(process.cwd(), randomUUID());
    const file = join(dir, "sample");
    const source = new URL("../src/capy/adapters/platform/state-file-lock.mjs", import.meta.url).href;
    const { StateFileLock } = await import(source);
    const lock = new StateFileLock(file);
    const env = { ...process.env, TEMP: dir, TMP: dir, MAGPIE_CAPY_STATE_DIR: dir,
      GIT_CEILING_DIRECTORIES: dir, npm_config_cache: dir };
    function run(script, ...args) {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", script, ...args],
          { env, windowsHide: true, stdio: "ignore", timeout: 10000 });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, pid: child.pid }));
      });
    }
    await fs.mkdir(dir);
    try {
      const exited = await run("process.exit(0)");
      assert.equal(exited.code, 0);
      await fs.mkdir(lock.lockFile);
      const old = exited.pid + "-" + "0".repeat(24);
      await fs.writeFile(join(lock.lockFile, old), "");
      const past = new Date(Date.now() - 60000);
      await fs.utimes(lock.lockFile, past, past);
      const script = "await (" + competeForStaleLock.toString() + ")()";
      const [a, b] = await Promise.all([".a", ".b"].map((role) => run(script, source, file, role, mode)));
      assert.deepEqual([a.code, b.code], [0, 0]);
      const loser = await fs.readFile(file + ".lost", "utf8");
      const winner = await fs.readFile(file + ".held", "utf8");
      for (const role of [".a", ".b"])
        assert.ok((await fs.readFile(file + role, "utf8")) === old);
      assert.ok([".a", ".b"].includes(loser));
      if (mode === "delayed")
        assert.equal(loser, ".b");
      assert.ok(winner.startsWith((loser === ".a" ? b.pid : a.pid) + "-"));
      assert.ok(lock.owns(winner));
      const names = await fs.readdir(lock.lockFile);
      assert.equal(names.length, 1);
      assert.ok(names[0] === winner);
      lock.releaseLock(winner);
      await assert.rejects(fs.stat(lock.lockFile), { code: "ENOENT" });
    } finally {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}

test("limits: text-only errors count UTF-8 bytes and omit an oversized prefix", async () => {
  let attempts = 0;
  const result = await requestJson(async () => {
    attempts++;
    return {
      ok: false, status: 400, headers: new Headers(),
      text: async () => " ".repeat(65535) + "界"
    };
  }, target, {}, 2000, { retryEmpty400: true, sleep: async () => {} });
  assert.equal(attempts, 1);
  assert.equal(result.body, null);
  assert.match(result.text, /64 KiB/);
  assert.ok(Buffer.byteLength(result.text) < 128);
});

test("limits: DPAPI reserves extra bytes only for the line ending, even across chunks", async (t) => {
  let ending = ["\r", "\n"];
  fakePowerShell(t, (child) => {
    child.stdout.emit("data", Buffer.alloc(1024 * 1024, 65));
    for (const part of ending)
      child.stdout.emit("data", Buffer.from(part));
    child.emit("close", 0);
  });
  assert.equal((await dpapiProtect("sample")).length, 1024 * 1024);
  ending = ["a"];
  await assert.rejects(dpapiProtect("sample"), /1 MiB/);
});

for (const outcome of ["complete", "stream error"]) {
  test("guard: requestJson immediately releases fallback resources on " + outcome, async (t) => {
    override(t, AbortSignal, "any", undefined);
    const pending = trackRequestTimers(t, 14437, 14431);
    const outer = new AbortController();
    let attempt;
    let transport;
    const guarded = createGuardedFetch(async (_, init) => {
      transport = init.signal;
      return new Response(new ReadableStream({
        start(stream) {
          stream.enqueue(utf8("{}"));
          setImmediate(() => {
            if (outcome === "complete")
              stream.close();
            else
              stream.error(new Error("sample"));
          });
        }
      }));
    }, { skipDnsCheck: true, timeoutMs: 14431 });
    const result = requestJson((url, init) => {
      attempt = init.signal;
      return guarded(url, init);
    }, target, { signal: outer.signal }, 14437);
    if (outcome === "complete")
      assert.deepEqual((await result).body, {});
    else
      await assert.rejects(result, { kind: "upstream_unavailable" });
    // 不等待下一轮事件循环，也不依赖 GC。
    assert.deepEqual([pending.size, ...[outer.signal, attempt, transport].map(
      (signal) => getEventListeners(signal, "abort").length
    )], [0, 0, 0, 0]);
  });
}
