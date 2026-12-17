import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { quotaURL } from "./plugin/index.ts"

const endpoint = quotaURL(process.env.OPENCHAMBER_AGENT_TOOL_URL)
assert.ok(endpoint, "请从 Windows OpenChamber 运行")
const app = join(process.env.LOCALAPPDATA, "Programs/@openchamberelectron")
const runtime = join(app, "resources/opencode-server/serve.mjs")
mkdirSync("output", {recursive:true})
const root = mkdtempSync(resolve("output/quota-check-"))
const config = join(root, ".config")
const dest = join(config, "opencode/plugins/openchamber-pacer")
mkdirSync(dest, {recursive:true})
copyFileSync("openchamber/plugin/index.ts", join(dest, "index.ts"))
const password = randomBytes(32).toString("hex")
const child = spawn(join(app, "OpenCode.exe"), ["--unhandled-rejections=strict", runtime, "serve", "--hostname", "127.0.0.1", "--port", "0"], {
  cwd:root, stdio:["ignore","pipe","pipe"],
  env:{ELECTRON_RUN_AS_NODE:"1", SystemRoot:process.env.SystemRoot, PATH:process.env.PATH, HOME:root, USERPROFILE:root,
    APPDATA:root, LOCALAPPDATA:root, TMP:root, TEMP:root, XDG_CONFIG_HOME:config, XDG_DATA_HOME:root,
    XDG_CACHE_HOME:root, XDG_STATE_HOME:root, OPENCHAMBER_RUNTIME:"desktop",
    OPENCHAMBER_AGENT_TOOL_URL:endpoint.origin, OPENCODE_DISABLE_MODELS_FETCH:"true", OPENCODE_SERVER_PASSWORD:password},
})
let log = ""
for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {log = (log + chunk).slice(-16384)})
try {
  for (let i=0; i<150 && !log.match(/127\.0\.0\.1:\d+/) && child.exitCode===null; i++) await delay(100)
  const host = log.match(/127\.0\.0\.1:\d+/)?.[0]
  assert.ok(host, `隔离服务未启动：${child.exitCode} ${log.slice(0,250)}`)
  const api = async (path, body) => {
    const response = await fetch(`http://${host}${path}`, {method:body ? "POST" : "GET", signal:AbortSignal.timeout(12000),
      headers:{"content-type":"application/json", authorization:"Basic "+Buffer.from("opencode:"+password).toString("base64")},
      body:JSON.stringify(body)})
    assert.ok(response.ok, `会话接口 ${response.status}`)
    const text = await response.text()
    return text ? JSON.parse(text) : null
  }
  const {data:session} = await api("/api/session", {title:"Pacer isolated"})
  const spec = await api("/openapi.json")
  for (const [path, methods] of Object.entries(spec.paths)) {
    if (methods.get && /\/(plugins?|tools?)$/.test(path) && !path.includes("{")) await api(path)
  }
  const file = name => join(root, ".pacer-openchamber", name+".json")
  const read = name => JSON.parse(readFileSync(file(name), "utf8"))
  async function until(ready, message) {
    for (let i=0; i<180 && child.exitCode===null; i++) {
      if (ready()) return
      await delay(100)
    }
    assert.fail(`${message}: ${log.match(/\[openchamber-pacer\][^\r\n]*/g)?.join("; ") ?? child.exitCode}`)
  }
  await until(() => existsSync(file("quota")) && existsSync(file("local")), "插件尚未发布额度")
  const {data:form} = await api(`/api/session/${session.id}/form`, {title:"Pacer",fields:[{key:"test",type:"string",title:"Test"}]})
  const row = () => read("local").find(item => item.id===session.id)
  await until(() => row()?.state==="input" && row().title==="Pacer isolated", "等待真实表单事件超时")
  await api(`/api/session/${session.id}/form/${form.id}/reply`, {answer:{test:"ok"}})
  const live = await fetch(endpoint, {redirect:"error", signal:AbortSignal.timeout(15000)})
  assert.ok(live.ok)
  const provider = await live.json()
  await until(() => row()?.state==="thinking", "等待表单响应超时")
  const result = read("quota")
  assert.deepEqual(Object.keys(result).sort(), ["fetchedAt","windows"])
  const expected = Object.values(provider.usage.windows).filter(w => [18000,604800].includes(w.windowSeconds))
  assert.ok(expected.length)
  assert.equal(result.windows.length, expected.length)
  for (const {windowSeconds, usedPercent, resetAt} of expected) {
    assert.deepEqual(result.windows.find(w => w.windowSeconds===windowSeconds), {windowSeconds, usedPercent, resetAt})
  }
  assert.equal(child.exitCode, null)
  assert.doesNotMatch(log, /\[openchamber-pacer\]|unhandledRejection|uncaughtException/)
  console.log("隔离表单、进程与 OpenChamber 额度校验通过", result.windows)
} finally {
  if (child.exitCode===null) {
    const exit = once(child, "exit")
    child.kill()
    await exit
  }
}
