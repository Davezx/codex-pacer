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
const { background, modelCapacity, flush, quotaURL, quotaReading, updateQuota } = await import("./plugin/index.ts")

test("额度请求只使用 OpenChamber 本机端口，不携带宿主路径和查询参数", () => {
  assert.equal(quotaURL("http://127.0.0.1:12345/host?x=y").href, "http://127.0.0.1:12345/api/quota/codex")
  for (const input of [null, "", "invalid", "http://example.com:12345", "http://user@127.0.0.1:12345", "file:///a"]) {
    assert.equal(quotaURL(input), undefined)
  }
})

test("只保存有效的订阅窗口，保留 0% 和 100%，过滤过期、重复以及非订阅数据", () => {
  const now = Date.now()
  const weekly = { windowSeconds: 604800, usedPercent: 100, resetAt: now + 300000 }
  const short = { windowSeconds: 18000, usedPercent: 0, resetAt: now + 5000 }
  const windows = {weekly, short, extra: {...weekly, usedPercent: 50}, credits_balance: {valueLabel: "5"}}
  const reply = {providerId:"codex", ok:true, configured:true, fetchedAt:now, usage:{windows}, accountLabel:"private"}
  assert.deepEqual(quotaReading(reply, now), {fetchedAt:now, windows:[weekly, short]})
  assert.deepEqual(quotaReading(reply, now + 5000).windows, [weekly])
  for (const change of [{ok:false}, {configured:false}, {providerId:"other"}, {fetchedAt:now-600001}]) {
    assert.equal(quotaReading({...reply, ...change}, now), undefined)
  }
  for (const usedPercent of [NaN, null, -1, 101, "0"]) {
    assert.deepEqual(quotaReading({...reply, usage:{windows:{weekly:{...weekly, usedPercent}}}}, now).windows, [])
  }
})

test("取消请求不会向宿主抛出异常", async () => {
  const signal = AbortSignal.abort()
  assert.equal(await background("取消额度请求", () => updateQuota(quotaURL("http://127.0.0.1:12345"), signal)), undefined)
})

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
