// 离线直测。所有写入都在用例自己的临时目录中，设备信息和凭据均为测试数据。
import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import { join } from "node:path"
import {
  FileSecretStore, defaultDeviceName, deviceArch, deviceOs, hardwareInfo, linkedWorkspaces,
  newInstallId, probeHardware, resolveWorktreeBase, stateDir,
} from "../src/capy/adapters/capy/device-host-info.mjs"
import { bashEnv, machineRefusal, machineResult, writeFileSafely } from "../src/capy/adapters/capy/device-machine-tools.mjs"

function tempRoot(t) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "capy-machine-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return fs.realpathSync(dir)
}

function setEnv(t, key, value) {
  const previous = process.env[key]
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  process.env[key] = value
}

function mockHardware(t) {
  t.mock.method(os, "cpus", () => [{ model: " Demo\tCPU " }, {}])
  t.mock.method(os, "totalmem", () => 4096)
  t.mock.method(os, "version", () => "unknown")
  t.mock.method(os, "release", () => "1.0")
}

test("宿主信息使用桌面端安装标识和平台名，清理硬件占位值并合并探测结果", async t => {
  const id = newInstallId()
  assert.match(id, /^inst_[0-9a-f]{32}$/)
  assert.notEqual(newInstallId(), id)
  assert.equal(deviceOs(), ["win32", "darwin"].includes(process.platform) ? process.platform : "linux")
  assert.equal(deviceArch(), process.arch === "arm64" ? "arm64" : "x86_64")

  mockHardware(t)
  const base = { chip: "Demo CPU", cpuCores: 2, memoryBytes: 4096, osVersion: "1.0" }
  assert.deepEqual(hardwareInfo(), base)
  assert.deepEqual(await probeHardware({ platform: "win32", probe: null }), base)
  const probe = { vendor: "Demo", model: "System Product Name", chassis: [23], chip: "n/a" }
  assert.deepEqual(await probeHardware({ platform: "win32", probe }), { ...base, vendor: "Demo", formFactor: "server" })
})

test("probeHardware 映射 Lenovo 型号，云厂商优先于机箱类型", async t => {
  mockHardware(t)
  const lenovo = await probeHardware({
    platform: "win32", probe: { vendor: "LENOVO", version: "Demo Series", model: "Model-A" },
  })
  assert.equal(lenovo.model, "Demo Series")
  assert.equal(lenovo.modelIdentifier, "Model-A")
  const cloud = await probeHardware({
    platform: "win32", probe: { vendor: "Amazon EC2", chassis: [23], pcSystemType: 1 },
  })
  assert.equal(cloud.formFactor, "cloud")
})

test("probeHardware 缺少机箱信息时按 pcSystemType 区分笔记本、台式机和服务器", async t => {
  mockHardware(t)
  for (const [expected, codes] of [["laptop", [2, 8]], ["desktop", [1, 3]], ["server", [4, 5, 7]]]) {
    for (const pcSystemType of codes) {
      const result = await probeHardware({ platform: "win32", probe: { pcSystemType } })
      assert.equal(result.formFactor, expected, String(pcSystemType))
    }
  }
})

test("设备名与工作树按显式参数、环境覆盖和默认值解析", t => {
  const home = tempRoot(t)
  t.mock.method(os, "homedir", () => home)
  t.mock.method(os, "hostname", () => " demo host! ")
  t.mock.method(os, "userInfo", () => ({ username: "demo" }))
  setEnv(t, "MAGPIE_CAPY_DEVICE_NAME", "  " + "x".repeat(90))
  assert.equal(defaultDeviceName(), "x".repeat(80))
  process.env.MAGPIE_CAPY_DEVICE_NAME = ""
  assert.equal(defaultDeviceName(), "demo-host")

  setEnv(t, "MAGPIE_CAPY_WORKTREE_BASE", " ~/trees ")
  assert.equal(resolveWorktreeBase(" explicit "), "explicit")
  assert.equal(resolveWorktreeBase(), join(home, "trees"))
  process.env.MAGPIE_CAPY_WORKTREE_BASE = ""
  assert.equal(resolveWorktreeBase(), join(home, ".capy", "worktrees"))
})

test("linkedWorkspaces 按根目录合并仓库并标记缺失目录", t => {
  const root = tempRoot(t)
  const missing = join(root, "missing")
  assert.deepEqual(linkedWorkspaces({ kind: "isolated", root }), [])
  const roots = { one: root, two: join(root, "child", ".."), three: missing }
  const clean = { dirty: false, insertions: 0, deletions: 0 }
  assert.deepEqual(linkedWorkspaces({ kind: "linked", root, roots }), [
    { ...clean, root, repos: ["one", "two"], missing: false },
    { ...clean, root: missing, repos: ["three"], missing: true },
  ])
  assert.equal(fs.existsSync(missing), false)
})

test("stateDir 解析 MAGPIE_CAPY_STATE_DIR 并保留平台默认目录名", t => {
  const home = tempRoot(t)
  t.mock.method(os, "homedir", () => home)
  setEnv(t, "LOCALAPPDATA", home)
  setEnv(t, "XDG_STATE_HOME", home)
  setEnv(t, "MAGPIE_CAPY_STATE_DIR", "  ")
  const base = process.platform === "darwin" ? join(home, "Library", "Application Support") : home
  assert.equal(stateDir(), join(base, "magpie-capy-desktop"))
  process.env.MAGPIE_CAPY_STATE_DIR = " " + join(home, "state") + " "
  assert.equal(stateDir(), join(home, "state"))
  assert.equal(new FileSecretStore().baseDir, stateDir())
})

const fixtureToken = ["capyd", "test"].join("_")

test("FileSecretStore 保存、覆盖、读取和清除，首次准备只清理残留临时文件", async t => {
  const dir = tempRoot(t)
  const account = "fixture/local"
  let warnings = 0
  const store = new FileSecretStore(dir, { onWarn: () => warnings++ })
  const file = store.fileOf(account)
  const credential = {
    orgId: "org", deviceId: "device", name: "demo", installId: newInstallId(),
    token: fixtureToken,
  }
  assert.equal(file, join(dir, "headless-fixture_local.json"))
  assert.equal(await store.load(account), null)
  fs.writeFileSync(file + ".stale.tmp", "stale")
  fs.writeFileSync(join(dir, "keep.txt"), "keep")
  await store.save(account, credential)
  assert.deepEqual(fs.readdirSync(dir).sort(), ["headless-fixture_local.json", "keep.txt"])
  assert.deepEqual(await store.load(account), credential)
  const saved = JSON.parse(fs.readFileSync(file, "utf8"))
  if (process.platform === "win32") {
    assert.equal("token" in saved, false)
    assert.ok(typeof saved.tokenCiphertext === "string" && saved.tokenCiphertext.length > 0)
  } else {
    assert.equal(saved.token, credential.token)
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  }
  await store.save(account, { ...credential, name: "updated" })
  assert.equal((await store.load(account)).name, "updated")
  assert.equal(warnings, process.platform === "win32" ? 0 : 1)
  await store.clear(account)
  await store.clear(account)
  assert.equal(await store.load(account), null)
  assert.deepEqual(fs.readdirSync(dir), ["keep.txt"])
})

test("FileSecretStore 重命名失败时删除临时文件，保留原凭据并抛出原错误", async t => {
  const dir = tempRoot(t)
  const store = new FileSecretStore(dir)
  const account = "demo"
  const file = store.fileOf(account)
  const credential = { orgId: "org", deviceId: "device", name: "original", token: fixtureToken }
  await store.save(account, credential)
  const before = fs.readFileSync(file)
  const failure = Object.assign(new Error("rename failed"), { code: "EACCES" })
  t.mock.method(fs, "renameSync", (tmp, destination) => {
    assert.equal(destination, file)
    assert.ok(tmp.endsWith(".tmp") && fs.existsSync(tmp))
    throw failure
  })
  await assert.rejects(store.save(account, { ...credential, name: "replacement" }), error => error === failure)
  assert.deepEqual(fs.readdirSync(dir), ["headless-demo.json"])
  assert.ok(fs.readFileSync(file).equals(before))
  assert.equal((await store.load(account)).name, "original")
})

test("FileSecretStore 写入中断时也清理已创建的临时文件", async t => {
  const dir = tempRoot(t)
  const store = new FileSecretStore(dir)
  const write = fs.writeFileSync
  const failure = Object.assign(new Error("partial write"), { code: "ENOSPC" })
  t.mock.method(fs, "writeFileSync", tmp => {
    assert.ok(tmp.endsWith(".tmp"))
    write(tmp, "partial")
    throw failure
  })
  const credential = { orgId: "org", deviceId: "device", name: "demo", token: fixtureToken }
  await assert.rejects(store.save("demo", credential), error => error === failure)
  assert.deepEqual(fs.readdirSync(dir), [])
})

test("FileSecretStore 对损坏 JSON、未知版本和无效凭据返回 null", async t => {
  const store = new FileSecretStore(tempRoot(t))
  const doc = { orgId: "org", deviceId: "device", version: 1 }
  for (const data of [
    "{",
    JSON.stringify({ ...doc, version: 2, token: fixtureToken }),
    JSON.stringify({ ...doc, token: "invalid" }),
    JSON.stringify(doc),
  ]) {
    fs.writeFileSync(store.fileOf("test"), data)
    assert.equal(await store.load("test"), null)
  }
})

test("writeFileSafely 新建和替换 UTF-8 文件，不留下中间文件", t => {
  const root = tempRoot(t)
  const file = join(root, "demo.txt")
  writeFileSafely(file, "first")
  assert.equal(fs.readFileSync(file, "utf8"), "first")
  writeFileSafely(file, "下一行\n")
  assert.equal(fs.readFileSync(file, "utf8"), "下一行\n")
  assert.deepEqual(fs.readdirSync(root), ["demo.txt"])
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

const fileTools = ["read", "write", "edit", "file_read", "file_write"]
const worktreeTools = ["worktree_ensure", "worktree_list"]

test("machineRefusal 和 machineResult 在 off、files 和默认权限下拦截未授权调用", async t => {
  const base = tempRoot(t)
  for (const capability of ["off", "files", undefined]) {
    const ctx = { base, capability }
    const denied = capability === "off" ? ["bash", ...fileTools, ...worktreeTools] : ["bash"]
    for (const handler of denied) {
      const refusal = machineRefusal(handler, ctx)
      assert.equal(refusal.status, "failed")
      assert.equal(refusal.error.code, "MachineServer.Unavailable")
      assert.match(refusal.error.message, capability === "off" ? /已禁用.*=off/ : /仅允许文件工具/)
      assert.deepEqual(await machineResult(handler, { path: "blocked", command: "echo demo" }, ctx), refusal)
    }
  }
  assert.deepEqual(fs.readdirSync(base), [])
})

test("机器工具保护按 jam 拒绝 full 命令，保留工作树初始化", t => {
  const ctx = {
    base: tempRoot(t), capability: "full", jamId: "blocked",
    nativeToolGuard: { reasonOf: id => id === "blocked" ? "guarded" : null },
  }
  for (const handler of ["bash", ...fileTools]) {
    assert.equal(machineRefusal(handler, ctx).error.message, "guarded")
  }
  for (const handler of worktreeTools) assert.equal(machineRefusal(handler, ctx), null)
  assert.equal(machineRefusal("bash", { ...ctx, jamId: "other" }), null)
})

test("bashEnv 仅传递白名单中的非空字符串，剔除敏感变量并固定终端环境", () => {
  const env = bashEnv({
    PATH: "bin", HOME: "home", SystemRoot: "system", TMP: "tmp", USER: "", SHELL: 42,
    CUSTOM: "drop", DEMO_KEY: "drop", DEMO_TOKEN: "drop", DEMO_SECRET: "drop",
    HTTPS_PROXY: "drop", CAPY_DEVICE: "drop", MAGPIE_CONFIG: "drop",
    NO_COLOR: "0", TERM: "xterm", LANG: "other", LC_ALL: "other", PAGER: "more",
  })
  assert.deepEqual(env, {
    PATH: "bin", HOME: "home", SystemRoot: "system", TMP: "tmp",
    PS1: "", NO_COLOR: "1", TERM: "dumb", LANG: "C.UTF-8", LC_ALL: "C.UTF-8",
    PAGER: "cat", GIT_PAGER: "cat", GH_PAGER: "cat", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  })
})

test("full 下空命令和不存在的 shell 返回 MachineServer.Bash", async t => {
  const base = tempRoot(t)
  const ctx = { base, capability: "full", shell: join(base, "missing-shell") }
  const empty = await machineResult("bash", { command: " \t\n" }, ctx)
  assert.equal(empty.status, "failed")
  assert.equal(empty.error.code, "MachineServer.Bash")
  assert.match(empty.error.message, /command is empty/)
  const missing = await machineResult("bash", { command: "demo" }, ctx)
  assert.equal(missing.status, "failed")
  assert.equal(missing.error.code, "MachineServer.Bash")
  assert.match(missing.error.message, /^Failed to start bash:/)
})

async function checkCommandAudit(t, source, expectError) {
  const base = tempRoot(t)
  // 让 Node 的 -c 在指定 cwd 做语法检查，不依赖系统安装 bash。
  const command = "secret=fixture.js"
  fs.writeFileSync(join(base, command), source)
  const events = []
  let clock = 0
  const reply = await machineResult("bash", { command }, {
    base, capability: "full", shell: process.execPath, now: () => ++clock, audit: event => events.push(event),
  })
  assert.equal(reply.status, "succeeded")
  const { exitCode, isError, timedOut } = reply.result
  assert.ok(Number.isInteger(exitCode))
  assert.equal(exitCode !== 0, expectError)
  assert.equal(isError, expectError)
  assert.equal(timedOut, false)
  assert.deepEqual(events, [{ handler: "bash", command: "secret=[redacted]", durationMs: 1, exitCode }])
}

test("full 下命令完成后仅审计脱敏摘要、耗时和退出码", t =>
  checkCommandAudit(t, "void 0\n", false))

test("full 下命令非零退出时标记 isError 并记录脱敏审计", t =>
  checkCommandAudit(t, "const =\n", true))

test("worktree_ensure 幂等创建，worktree_list 只列出按名称排序的目录", async t => {
  const base = tempRoot(t)
  const ctx = { base, capability: "files" }
  fs.writeFileSync(join(base, "skip"), "")
  for (const name of ["b", "a"]) {
    const root = join(base, name)
    for (const created of [true, false]) {
      const reply = await machineResult("worktree_ensure", { root: name }, ctx)
      assert.deepEqual(reply, { status: "succeeded", result: { root, created, checkouts: [] } })
    }
  }
  const list = await machineResult("worktree_list", {}, ctx)
  assert.deepEqual(list.result, {
    kind: "worktree_list", entries: ["a", "b"].map(name => ({ name, path: join(base, name) })),
  })
})

test("worktree_ensure 精确匹配 linkedRoots，子目录路由到关联根，拒绝相似前缀越界", async t => {
  const parent = tempRoot(t)
  const base = join(parent, "worktrees")
  const first = join(parent, "linked")
  const second = join(first, "nested")
  const ctx = { base, linkedRoots: [first, second] }
  const exact = await machineResult("worktree_ensure", { root: second }, ctx)
  assert.deepEqual(exact.result, { root: second, created: true, checkouts: [] })
  assert.ok(fs.statSync(second).isDirectory())
  const child = join(first, "src")
  const nested = await machineResult("worktree_ensure", { root: child }, ctx)
  assert.deepEqual(nested.result, { root: first, created: false, checkouts: [] })
  assert.equal(fs.existsSync(child), false)
  const outside = join(parent, "linked-other")
  const refused = await machineResult("worktree_ensure", { root: outside }, ctx)
  assert.equal(refused.status, "failed")
  assert.equal(refused.error.code, "MachineServer.Refused")
  assert.equal(fs.existsSync(outside), false)
})

test("worktree_ensure 空 root 优先绑定根，未绑定时选唯一关联根", async t => {
  const parent = tempRoot(t)
  const base = join(parent, "worktrees")
  const first = join(parent, "first")
  const second = join(parent, "second")
  const bound = await machineResult("worktree_ensure", { root: "" }, { base, root: second, linkedRoots: [first, second] })
  assert.deepEqual(bound.result, { root: second, created: true, checkouts: [] })
  assert.equal(fs.existsSync(first), false)
  const only = await machineResult("worktree_ensure", {}, { base, linkedRoots: [first] })
  assert.deepEqual(only.result, { root: first, created: true, checkouts: [] })
  assert.ok(fs.statSync(first).isDirectory())
})

test("write、read 和 edit 以绑定根为基准，按字节计量、分页并显式替换重复文本", async t => {
  const base = tempRoot(t)
  const root = join(base, "repo")
  const ctx = { base, root, capability: "files" }
  const path = "sub/demo.txt"
  const content = "首行\r\nsame\r\nsame"
  const written = await machineResult("write", { path, content }, ctx)
  assert.deepEqual(written.result, { kind: "write", path: join(root, path), bytes: Buffer.byteLength(content), isError: false })
  const read = await machineResult("read", { path, offset: 2, limit: 1 }, ctx)
  assert.equal(read.result.content, "same")
  assert.equal(read.result.totalLines, 3)
  const edit = { path, oldString: "same", newString: "new" }
  const rejected = await machineResult("edit", edit, ctx)
  assert.equal(rejected.error.code, "MachineServer.FileError")
  const edited = await machineResult("edit", { ...edit, replaceAll: true }, ctx)
  assert.equal(edited.result.replacements, 2)
  assert.equal(fs.readFileSync(join(root, path), "utf8"), "首行\r\nnew\r\nnew")
})

test("read 和 file_read 对目录直接返回相同的 is-directory 错误", async t => {
  const base = tempRoot(t)
  const dir = join(base, "folder")
  fs.mkdirSync(dir)
  const read = t.mock.method(fs, "readFileSync")
  for (const handler of ["read", "file_read"]) {
    const reply = await machineResult(handler, { path: "folder" }, base)
    assert.deepEqual(reply, {
      status: "failed", error: { code: "MachineServer.FileError", message: "is-directory: " + dir },
    })
  }
  assert.equal(read.mock.callCount(), 0)
})

test("file_read 和 file_write 校验原始字节摘要，冲突时保留旧内容", async t => {
  const base = tempRoot(t)
  const path = "file.txt"
  const digest = text => createHash("sha256").update(text).digest("hex")
  const read = async () => (await machineResult("file_read", { path }, base)).result
  assert.deepEqual(await read(), { kind: "missing", isError: false })
  const content = "样例\r\n"
  const first = await machineResult("file_write", { path, content }, base)
  assert.deepEqual(first.result, { kind: "written", sha: digest(content), bytes: Buffer.byteLength(content), isError: false })
  const conflict = await machineResult("file_write", { path, content: "bad", baseSha: digest("old") }, base)
  assert.deepEqual(conflict.result, { kind: "conflict", currentSha: digest(content), isError: false })
  const current = await read()
  assert.equal(current.content.text, content)
  assert.equal(current.sha, digest(content))
  const next = await machineResult("file_write", { path, content: "new", baseSha: current.sha }, base)
  assert.equal(next.result.sha, digest("new"))
  assert.equal((await read()).content.text, "new")
})

async function assertRefused(base, path, reason) {
  for (const handler of [...fileTools, "worktree_ensure"]) {
    const params = { path, root: path, content: "bad", oldString: "safe", newString: "bad" }
    const reply = await machineResult(handler, params, { base, capability: "files" })
    assert.equal(reply.status, "failed", handler)
    assert.equal(reply.error.code, "MachineServer.Refused", handler)
    assert.equal(reply.error.message, reason, handler)
  }
}

test("文件工具与 worktree_ensure 拒绝相对穿越、绝对越界和 NUL", async t => {
  const parent = tempRoot(t)
  const base = join(parent, "repo")
  const outside = join(parent, "outside")
  fs.mkdirSync(base)
  fs.writeFileSync(outside, "safe")
  await assertRefused(base, "../outside", "outside worktree root")
  await assertRefused(base, outside, "outside worktree root")
  await assertRefused(base, "bad\0name", "path contains NUL")
  assert.equal(fs.readFileSync(outside, "utf8"), "safe")
  assert.deepEqual(fs.readdirSync(base), [])
})

test("文件工具拒绝经目录链接逃逸，writeFileSafely 拒绝替换链接并回收临时文件", async t => {
  const parent = tempRoot(t)
  const base = join(parent, "repo")
  const outside = join(parent, "outside")
  fs.mkdirSync(base)
  fs.mkdirSync(outside)
  fs.writeFileSync(join(outside, "file"), "safe")
  const link = join(base, "link")
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir")
  await assertRefused(base, "link/file", "symlink escapes worktree root")
  assert.throws(() => writeFileSafely(link, "bad"), { code: "ELOOP" })
  assert.ok(fs.lstatSync(link).isSymbolicLink())
  assert.deepEqual(fs.readdirSync(base), ["link"])
  assert.equal(fs.readFileSync(join(outside, "file"), "utf8"), "safe")
})
