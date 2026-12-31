import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InvocationLedger, InvocationRegistry } from "../src/capy/application/invocations.mjs"

function fixture(t) {
  const base = fs.mkdtempSync(join(tmpdir(), "capy-invocations-"))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const file = join(base, "invocation-ledger.json")
  let now = 0
  return {
    file, lock: file + ".lock",
    at: (time) => { now = time },
    read: () => JSON.parse(fs.readFileSync(file, "utf8")).records,
    registry: (options) => new InvocationRegistry({
      invocationLedgerFile: file, now: () => now, resultTtlMs: 1000, ...options,
    }),
  }
}

const call = { scope: "device", invocationId: "one", handler: "write", params: { value: 1 } }
const done = { status: "succeeded", result: { value: 1 } }
const unavailable = "MachineServer.ResultUnavailable"
const moduleUrl = new URL("../src/capy/application/invocations.mjs", import.meta.url).href

// 子进程只操作临时目录中的登记表，不执行工具。同步调用可精确控制锁持有期间的交错。
function otherProcess(file, action) {
  const script = `
    import { InvocationRegistry } from ${JSON.stringify(moduleUrl)}
    const registry = new InvocationRegistry({ invocationLedgerFile: process.argv[1] })
    if (process.argv[2] === "abandon") {
      if (!registry.ledger.acquireLock()) process.exit(2)
      process.stdout.write("locked")
    } else {
      let reply
      const claim = registry.begin("jam", { ...${JSON.stringify(call)}, respond: (v) => { reply = v } })
      process.stdout.write(claim.entry ? "started" : reply?.error.code ?? "conflict")
    }
  `
  return execFileSync(process.execPath, ["--input-type=module", "-e", script, file, action], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, windowsHide: true,
  })
}

function ageLock(lock) {
  if (fs.statSync(lock).isDirectory()) {
    for (const name of fs.readdirSync(lock))
      fs.utimesSync(join(lock, name), new Date(0), new Date(0))
  }
  fs.utimesSync(lock, new Date(0), new Date(0))
}

test("真实子进程不能抢占超过 30 秒但仍存活的写入者", (t) => {
  const { file, lock } = fixture(t)
  const owner = new InvocationLedger(file)
  const handle = owner.acquireLock()
  assert.ok(handle)
  try {
    ageLock(lock)
    assert.equal(otherProcess(file, "claim"), unavailable)
    assert.equal(fs.existsSync(file), false)
    assert.equal(fs.existsSync(lock), true)
  } finally {
    owner.releaseLock(handle)
  }
  assert.equal(otherProcess(file, "claim"), "started")
  assert.equal(otherProcess(file, "claim"), unavailable)
})

test("退出子进程遗留的锁在宽限期内阻止执行，超时后可回收", (t) => {
  const { file, lock } = fixture(t)
  assert.equal(otherProcess(file, "abandon"), "locked")
  const registry = new InvocationRegistry({ invocationLedgerFile: file })
  assert.equal(registry.begin("jam", call).held, true)
  ageLock(lock)
  assert.ok(registry.begin("jam", call).entry)
  assert.equal(fs.existsSync(lock), false)
})

test("旧持有者的迟到释放不会删除替换后的锁", (t) => {
  const { file, lock } = fixture(t)
  const old = new InvocationLedger(file)
  const next = new InvocationLedger(file)
  const first = old.acquireLock()
  fs.renameSync(lock, lock + ".retired")
  const second = next.acquireLock()
  assert.ok(second)
  try {
    old.releaseLock(first)
    assert.equal(fs.existsSync(lock), true)
    assert.equal(old.acquireLock(), false)
  } finally {
    next.releaseLock(second)
  }
})

test("争锁失败不生成虚构结果，下一次显式请求核对其他进程已写入的签名", (t) => {
  const { registry } = fixture(t)
  const first = registry()
  const second = registry()
  const handle = first.ledger.acquireLock()
  try {
    let reply
    second.begin("jam", { ...call, respond: (value) => { reply = value } })
    assert.equal(reply.error.code, unavailable)
  } finally {
    first.ledger.releaseLock(handle)
  }
  assert.ok(first.begin("jam", { ...call, params: { value: 2 } }).entry)
  assert.equal(second.begin("jam", call).conflict, true)
  assert.equal(second.pending.size, 0)
})

test("未指定 jam 的查询必须合并本机及另一实例的同号记录", (t) => {
  const { registry } = fixture(t)
  const left = registry()
  const right = registry()
  const local = left.begin("left", call).entry
  assert.equal(left.lookup("one", call).entry, local)
  assert.ok(right.begin("right", call).entry)
  assert.equal(left.lookup("one", call).conflict, true)
  left.complete(local, done)
  assert.equal(left.lookup("one", call).conflict, true)
  assert.equal(right.lookup("one", call).conflict, true)
  assert.equal(left.lookup("one", { ...call, jamId: "left" }).entry.envelope, done)
  assert.equal(registry().lookup("one", call).conflict, true)
})

test("先查无 jam 再查指定 jam 不产生两个同号缓存，也不遮蔽后到的歧义", (t) => {
  const { registry } = fixture(t)
  const writer = registry()
  const reader = registry()
  writer.begin("left", call)
  assert.equal(reader.lookup("one", call).entry.envelope.error.code, unavailable)
  assert.equal(reader.lookup("one", { ...call, jamId: "left" }).entry.envelope.error.code, unavailable)
  assert.equal(reader.lookup("one", call).entry?.envelope.error.code, unavailable)
  writer.begin("right", call)
  assert.equal(reader.lookup("one", call).conflict, true)
})

test("读取旧摘要的实例过期清缓存不能删除后来完成并续期的记录", (t) => {
  const { registry, at, read } = fixture(t)
  const owner = registry()
  const reader = registry()
  const original = owner.begin("jam", call).entry
  assert.equal(reader.begin("jam", call).cached, true)
  at(999)
  owner.complete(original, done)
  at(1000)
  const duplicate = reader.begin("jam", call)
  assert.equal(duplicate.entry, undefined)
  assert.equal(duplicate.cached, true)
  assert.equal(read()[0].state, "completed")
  at(1998)
  assert.equal(registry().begin("jam", call).cached, true)
  at(1999)
  assert.ok(reader.begin("jam", call).entry)
})

test("同号过期后被新进程占用，旧进程不能向后来的查询和重发返回旧结果", (t) => {
  const { registry, at } = fixture(t)
  const old = registry()
  const original = old.begin("jam", call).entry
  at(1000)
  const current = registry().begin("jam", call).entry
  assert.ok(current)
  assert.equal(old.lookup("one", call).entry?.envelope?.error.code, unavailable)
  old.complete(original, done)
  const replies = []
  old.begin("jam", { ...call, respond: (v) => replies.push(v) })
  assert.equal(replies[0]?.error?.code, unavailable)
  assert.equal(old.lookup("one", { ...call, jamId: "jam" }).entry.envelope.error.code, unavailable)
})

test("已结束调用的迟到 release 不删除防重摘要", (t) => {
  const { registry } = fixture(t)
  const owner = registry()
  const original = owner.begin("jam", call).entry
  owner.complete(original, done)
  owner.release(original)
  assert.equal(registry().begin("jam", call).cached, true)
})

test("容量不足先淘汰最早完成的记录，保留未超时的在途调用", (t) => {
  const { registry, at, read } = fixture(t)
  const writer = registry()
  writer.ledger.maxRecords = 3
  const pending = writer.begin("jam", call).entry
  const slow = writer.begin("jam", { ...call, invocationId: "slow" }).entry
  const fast = writer.begin("jam", { ...call, invocationId: "fast" }).entry
  at(1)
  writer.complete(fast, done)
  at(2)
  writer.complete(slow, done)
  at(3)
  const next = writer.begin("jam", { ...call, invocationId: "next" }).entry
  assert.ok(next)
  assert.equal(registry().begin("jam", call).cached, true)
  assert.deepEqual(read().map((row) => row.nonce).sort(),
    [pending, slow, next].map((entry) => entry.ledgerKey.nonce).sort())
})

test("容量全部在途时不启动新调用，主动放弃未交付的占位后可再申请", (t) => {
  const { registry, read } = fixture(t)
  const owner = registry()
  owner.ledger.maxRecords = 1
  const entry = owner.begin("jam", call).entry
  const another = { ...call, invocationId: "two" }
  assert.equal(owner.begin("jam", another).held, true)
  assert.equal(read()[0].nonce, entry.ledgerKey.nonce)
  owner.release(entry)
  assert.ok(owner.begin("jam", another).entry)
})

test("一次读取异常不能用新记录覆盖已有摘要，恢复后仍可防重", (t) => {
  const { registry, file, read } = fixture(t)
  const original = registry().begin("jam", call).entry
  const other = registry()
  const readFile = fs.readFileSync
  const fault = t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (name === file) throw Object.assign(new Error("unavailable"), { code: "EBUSY" })
    return readFile(name, ...args)
  })
  const duplicate = other.begin("jam", call)
  fault.mock.restore()
  assert.equal(duplicate.entry, undefined)
  assert.equal(read()[0].nonce, original.ledgerKey.nonce)
  assert.equal(other.begin("jam", call).cached, true)
})

test("结算与其他写入争锁后只补记摘要，按实际完成时刻续期一次", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { registry, at, read } = fixture(t)
  const owner = registry()
  const other = registry()
  let responses = 0
  const original = owner.begin("jam", { ...call, respond: () => responses++ }).entry
  at(900)
  const lock = other.ledger.acquireLock()
  try {
    owner.complete(original, done)
    assert.equal(responses, 1)
    assert.equal(read()[0].state, "pending")
  } finally {
    other.ledger.releaseLock(lock)
  }
  at(950)
  t.mock.timers.tick(50)
  assert.equal(read()[0].state, "completed")
  assert.equal(read()[0].at, 900)
  at(1000)
  assert.equal(other.begin("jam", call).cached, true)
  at(1900)
  assert.ok(other.begin("jam", call).entry)
  t.mock.timers.tick(1000)
  assert.equal(responses, 1)
  assert.equal(read()[0].state, "pending")
})

test("争锁后补写和补释放都必须核对代次，不改变新占用", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { registry, at, read } = fixture(t)
  const old = registry()
  const next = registry()
  const another = { ...call, invocationId: "two" }
  const a = old.begin("jam", call).entry
  const b = old.begin("jam", another).entry
  at(999)
  const lock = next.ledger.acquireLock()
  try {
    old.complete(a, done)
    old.release(b)
  } finally {
    next.ledger.releaseLock(lock)
  }
  at(1000)
  assert.ok(next.begin("jam", call).entry)
  assert.ok(next.begin("jam", another).entry)
  const saved = read()
  t.mock.timers.tick(1000)
  assert.deepEqual(read(), saved)
})

test("旧调用极晚完成时仍通知原等待者，新一代过期后也不复活旧缓存", (t) => {
  const { registry, at } = fixture(t)
  const old = registry()
  const responses = []
  const original = old.begin("jam", { ...call, respond: (value) => responses.push(value) }).entry
  at(1000)
  assert.ok(registry().begin("jam", call).entry)
  at(1800)
  old.complete(original, done)
  assert.deepEqual(responses, [done])
  at(2000)
  assert.equal(old.lookup("one", call).entry, undefined)
  assert.equal(old.bytes, 0)
})

test("写入中锁被替换时旧请求不交付、不覆盖新记录、不删除新锁", (t) => {
  const { registry, lock, read } = fixture(t)
  const old = registry()
  const next = registry()
  const flush = old.ledger.flush.bind(old.ledger)
  let current, handle
  old.ledger.flush = (owner) => {
    fs.renameSync(lock, lock + ".retired")
    current = next.begin("jam", call).entry
    handle = next.ledger.acquireLock()
    return flush(owner)
  }
  try {
    assert.equal(old.begin("jam", call).held, true)
    assert.equal(old.pending.size, 0)
    assert.equal(read()[0].nonce, current.ledgerKey.nonce)
    assert.equal(fs.existsSync(lock), true)
  } finally {
    next.ledger.releaseLock(handle)
  }
})

test("替换文件暂时失败不能放行未登记的操作或放弃后续的跨进程核对", (t) => {
  const { registry, file, read } = fixture(t)
  let warnings = 0
  const writer = registry({ onWarn: () => warnings++ })
  const reader = registry()
  const original = reader.begin("jam", call).entry
  const another = { ...call, invocationId: "two" }
  const rename = fs.renameSync
  const fault = t.mock.method(fs, "renameSync", (src, dest) => {
    if (dest === file) throw Object.assign(new Error("busy"), { code: "EBUSY" })
    return rename(src, dest)
  })
  const blocked = writer.begin("jam", another)
  fault.mock.restore()
  assert.equal(blocked.held, true)
  assert.equal(writer.pending.size, 0)
  assert.equal(read()[0].nonce, original.ledgerKey.nonce)
  assert.equal(warnings, 1)
  assert.ok(reader.begin("jam", another).entry)
  assert.equal(writer.begin("jam", another).cached, true)
  assert.deepEqual(fs.readdirSync(join(file, "..")), ["invocation-ledger.json"])
})

test("兼容旧版缺代次的摘要，未知版本和损坏记录保留原文并阻止执行", (t) => {
  const { registry, file, read } = fixture(t)
  registry().begin("jam", call)
  const [legacy] = read()
  delete legacy.nonce
  fs.writeFileSync(file, JSON.stringify({ version: 1, records: [legacy] }))
  const next = registry()
  assert.equal(next.begin("jam", call).cached, true)
  assert.equal(next.begin("jam", { ...call, handler: "read" }).conflict, true)
  for (const text of ["{", '{"version":2,"records":[]}', '{"version":1,"records":[{}]}']) {
    fs.writeFileSync(file, text)
    assert.equal(next.begin("jam", { ...call, invocationId: "new" }).held, true)
    assert.equal(fs.readFileSync(file, "utf8"), text)
  }
})

test("临时文件写到一半失败时清理残留，保留原摘要并拒绝启动", (t) => {
  const { registry, file, read } = fixture(t)
  const owner = registry()
  const original = owner.begin("jam", call).entry
  const write = fs.writeFileSync
  const fault = t.mock.method(fs, "writeFileSync", (name, text, options) => {
    if (text.startsWith("{")) {
      write(name, "{", options)
      throw Object.assign(new Error("full"), { code: "ENOSPC" })
    }
    return write(name, text, options)
  })
  const next = owner.begin("jam", { ...call, invocationId: "next" })
  fault.mock.restore()
  assert.equal(next.held, true)
  assert.equal(read()[0].nonce, original.ledgerKey.nonce)
  assert.deepEqual(fs.readdirSync(join(file, "..")), ["invocation-ledger.json"])
})

test("系统时钟回拨后早到期的结果不受队首较新结果遮挡", (t) => {
  const { registry, at } = fixture(t)
  const owner = registry()
  at(500)
  owner.complete(owner.begin("jam", call).entry, done)
  at(100)
  const second = { ...call, invocationId: "early" }
  owner.complete(owner.begin("jam", second).entry, done)
  at(1100)
  assert.equal(owner.lookup("early", call).entry, undefined)
  assert.equal(owner.lookup("one", call).entry.envelope, done)
  assert.equal(owner.bytes, Buffer.byteLength(JSON.stringify(done)))
})

test("持续争锁最多补写三次，不重复响应、不自行重放工具或释放原摘要", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { registry, read } = fixture(t)
  const owner = registry()
  const other = registry()
  let replies = 0
  const entry = owner.begin("jam", { ...call, respond: () => replies++ }).entry
  const original = read()
  const lock = other.ledger.acquireLock()
  const acquire = t.mock.method(owner.ledger, "acquireLock")
  try {
    owner.complete(entry, done)
    for (const ms of [25, 100, 400, 1000]) t.mock.timers.tick(ms)
    assert.equal(acquire.mock.callCount(), 4)
    assert.equal(replies, 1)
    assert.equal(owner.pending.size, 0)
    assert.deepEqual(read(), original)
  } finally {
    other.ledger.releaseLock(lock)
  }
  assert.equal(other.begin("jam", call).cached, true)
})
