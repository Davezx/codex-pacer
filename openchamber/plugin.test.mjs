import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, renameSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const base = fileURLToPath(new URL("../output/", import.meta.url))
mkdirSync(base, { recursive: true })
const sandbox = mkdtempSync(join(base, "pacer-test-"))
process.env.USERPROFILE = process.env.HOME = sandbox
assert.equal(homedir(), sandbox)
const { background, modelCapacity, flush } = await import("./plugin/index.ts")

test("模型列表支持带 data 的响应、数组及无效输入", () => {
  const data = [null, { providerID: "p", id: "m", limit: { context: 128000 } }]
  for (const result of [data, { data }]) {
    assert.equal(modelCapacity(result, "p", "m"), 128000)
    assert.equal(modelCapacity(result, "other", "m"), undefined)
  }
  for (const result of [null, {}, { data: {} }, { data: "invalid" }]) {
    assert.equal(modelCapacity(result, "p", "m"), undefined)
  }
})

test("同步抛错、异步拒绝、成功回调内部异常均不逃出后台任务", async () => {
  await background("同步异常", () => JSON.parse("{"))
  await background("异步拒绝", async () => JSON.parse("{"))
  await background("回调异常", async () => {
    const response = await Promise.resolve(Object.freeze({ data: [] }))
    response.data = null
  })
  assert.equal(await background("后续任务", () => 42), 42)
})

test("目录缺失、目标被目录占用后可恢复写入", () => {
  const folder = join(sandbox, ".pacer-openchamber")
  const path = join(folder, "local.json")
  flush()
  mkdirSync(path, { recursive: true })
  flush()
  renameSync(path, join(folder, "blocked"))
  flush()
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), [])
})
