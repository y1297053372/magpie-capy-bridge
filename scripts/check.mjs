#!/usr/bin/env node
// 本项目自有的轻量门禁：校验品牌/发布元数据，并运行全部语义测试。
// 用法：node scripts/check.mjs [项目目录，默认当前目录]

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(process.argv[2] ?? join(HERE, ".."))
let failed = 0
let passed = 0
function ok(cond, label, detail = "") {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`) }
  else { failed += 1; console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`) }
}

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
const index = readFileSync(join(ROOT, "index.mjs"), "utf8")
console.log("品牌与元数据")
ok(pkg.name === "magpie-capy-bridge", "package.name 为本项目自有包名")
ok(typeof pkg.magpie?.name === "string" && pkg.magpie.name.length > 0, "magpie.name 已填写")
ok(!/Desktop\s*助手/i.test(pkg.magpie?.name ?? ""), "magpie.name 不再沿用上游显示名", pkg.magpie?.name)
ok(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(pkg.magpie?.icon ?? ""), "magpie.icon 为内嵌 PNG data URI")
ok(index.includes(pkg.magpie.icon), "index.mjs 的 ICON 与 package.json 完全一致")
ok(!pkg.keywords?.some((k) => k.startsWith("opencode")), "keywords 不再宣称自己是 OpenCode 插件")
ok(pkg.files?.includes("LICENSE") && pkg.files?.includes("NOTICE.md"), "发布清单包含 LICENSE 与 NOTICE")
ok(!pkg.files?.some((f) => f.startsWith("tests") || f.startsWith("scripts")), "发布清单不包含测试与开发脚本")
ok(!existsSync(join(ROOT, "src/context.mjs")), "模板遗留 src/context.mjs 已删除")

console.log("语义测试")
const testDir = join(ROOT, "tests")
const files = readdirSync(testDir).filter((name) => name.endsWith(".test.mjs")).sort().map((name) => join(testDir, name))
const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...files], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`
const pass = Number(/# pass (\d+)/.exec(output)?.[1] ?? 0)
const fail = Number(/# fail (\d+)/.exec(output)?.[1] ?? 0)
if (run.status !== 0 || fail > 0) {
  const matched = output.split(/\r?\n/).filter((line) => /^not ok|error:|AssertionError|# fail/.test(line)).slice(0, 30)
  console.error((matched.length ? matched : output.split(/\r?\n/).filter(Boolean).slice(-30)).join("\n"))
  failed += 1
  console.error(`  ✗ 语义测试失败：pass ${pass} / fail ${fail}`)
} else {
  passed += 1
  console.log(`  ✓ 语义测试 ${pass} 项全部通过`)
}

console.log(`\n通过 ${passed} · 失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
