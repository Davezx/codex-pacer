import { homedir } from "node:os"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const folder = join(homedir(), ".pacer-openchamber")
const target = join(folder, "local.json")
const terminal = new Set(["done", "failed", "interrupted"])
const phases = {
  "session.execution.started": "starting",
  "session.execution.succeeded": "done",
  "session.execution.failed": "failed",
  "session.execution.interrupted": "interrupted",
  "session.step.started": "thinking",
  "session.reasoning.started": "thinking",
  "session.text.started": "responding",
  "session.tool.called": "tool",
  "session.tool.success": "thinking",
  "session.tool.failed": "thinking",
}
const types = [...Object.keys(phases), "session.step.first-token", "session.step.ended",
  "session.deleted", "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled"]

// 每个位置都会加载插件，整个服务只需要一个事件订阅。
const key = Symbol.for("pacer.openchamber.v3")
const shared = globalThis[key] ??= { clients: new Set(), rows: new Map(), pending: new Map() }
const { rows, pending } = shared

// 只记录出错的环节，避免把会话内容或 API 响应写入宿主日志。
const warned = new Set()
function warn(stage) {
  if (warned.has(stage)) return
  warned.add(stage)
  console.warn(`[openchamber-pacer] ${stage}`)
}

// 同时覆盖 API 同步抛错、Promise 拒绝以及成功回调内的异常。
export function background(stage, operation) {
  return Promise.resolve().then(operation).catch(() => warn(stage))
}

// 只取桌面宿主的回环地址。请求无需代理、凭据或会话标识。
export function quotaURL(endpoint) {
  if (!endpoint || !URL.canParse(endpoint)) return
  const url = new URL(endpoint)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) return
  return new URL("/api/quota/codex", url.origin)
}

export function quotaReading(reply, now) {
  if (reply?.providerId !== "codex" || reply.ok !== true || reply.configured !== true ||
      !Number.isSafeInteger(reply.fetchedAt) || reply.fetchedAt > now + 30000 || now - reply.fetchedAt > 600000) return
  const windows = []
  for (const value of Object.values(reply.usage?.windows ?? {})) {
    const { windowSeconds, usedPercent, resetAt } = value ?? {}
    if (![18000, 604800].includes(windowSeconds) || !Number.isFinite(usedPercent) ||
        usedPercent < 0 || usedPercent > 100 || !Number.isSafeInteger(resetAt) ||
        resetAt <= now || resetAt - reply.fetchedAt > windowSeconds * 1000 + 60000 ||
        windows.some(item => item.windowSeconds === windowSeconds)) continue
    windows.push({ windowSeconds, usedPercent, resetAt })
  }
  return { fetchedAt: reply.fetchedAt, windows }
}

export async function updateQuota(url, signal) {
  const response = await fetch(url, { redirect: "error", credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) throw Error("quota")
  const data = quotaReading(await response.json(), Date.now())
  if (signal.aborted) return
  const path = join(folder, "quota.json")
  const tmp = `${path}.${process.pid}.new`
  writeFileSync(tmp, JSON.stringify(data ?? { fetchedAt: Date.now(), windows: [] }), { mode: 0o600 })
  renameSync(tmp, path)
}

function startQuota() {
  if (process.platform !== "win32" || shared.quota) return
  const url = quotaURL(process.env.OPENCHAMBER_AGENT_TOOL_URL)
  if (!url) return
  const controller = shared.quota = new AbortController()
  const refresh = () => void background("OpenChamber 额度读取失败", () => updateQuota(url, controller.signal))
  shared.quotaTimer = setInterval(refresh, 60000)
  refresh()
}

export function modelCapacity(result, providerID, id) {
  const models = Array.isArray(result) ? result : result?.data
  if (!Array.isArray(models)) return
  const info = models.find(item => item?.providerID === providerID && item?.id === id)
  const capacity = info?.limit?.context
  if (Number.isSafeInteger(capacity) && capacity > 0) return capacity
}

export function flush() {
  try {
    writeSnapshot()
  } catch {
    warn("无法写入任务快照")
  }
}

function writeSnapshot() {
  const now = Date.now()
  for (const [id, row] of rows) {
    if (terminal.has(row.state) && now - row.updated > 900000) rows.delete(id)
  }
  const snapshot = [...rows.values()].sort((a, b) =>
    Number(terminal.has(a.state)) - Number(terminal.has(b.state)) || b.updated - a.updated).slice(0, 128)
  const tmp = `${target}.${process.pid}.new`
  writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 })
  renameSync(tmp, target)
}

function changed() {
  if (shared.owner && !shared.timer) shared.timer = setTimeout(() => {
    shared.timer = undefined
    flush()
  }, 120)
}

function observe(ctx, event) {
  const { type, data } = event
  const id = data?.sessionID ?? data?.form?.sessionID
  if (typeof id !== "string" || !/^ses_[A-Za-z0-9_-]{1,240}$/.test(id)) return
  if (type === "session.deleted") {
    rows.delete(id)
    pending.delete(id)
    return changed()
  }
  const now = Date.now()
  let row = rows.get(id)
  if (type === "session.execution.started" || !row || terminal.has(row.state)) {
    if (!["session.execution.started", "session.step.started", "permission.asked", "form.created"].includes(type)) return
    row = { id, started: now, updated: now, state: "starting" }
    rows.set(id, row)
    pending.set(id, new Map())
    void background("无法获取会话标题", async () => {
      const session = await ctx.session.get({ sessionID: id })
      if (rows.get(id) !== row || typeof session?.title !== "string") return
      row.title = session.title.slice(0, 180)
      changed()
    })
  }
  const requests = pending.get(id)
  if (type === "permission.asked") requests.set(data.id ?? data.requestID, "approval")
  if (type === "permission.replied") requests.delete(data.requestID)
  if (type === "form.created") requests.set(data.form.id, "input")
  if (type === "form.replied" || type === "form.cancelled") requests.delete(data.id)
  if (type === "session.step.started") {
    if (typeof data.model?.id !== "string") return
    row.model = data.model.id.slice(0, 160)
    delete row.used
    delete row.capacity
    delete row.first
    delete row.end
    delete row.output
    const step = data.assistantMessageID
    row.step = step
    void background("无法获取模型上下文容量", async () => {
      const result = await ctx.model.list()
      if (rows.get(id) !== row || row.step !== step) return
      row.capacity = modelCapacity(result, data.model.providerID, data.model.id)
      changed()
    })
  }
  if (type === "session.step.first-token") row.first = now
  if (type === "session.step.ended") {
    const t = data.tokens
    if (![t?.input, t?.cache?.read, t?.cache?.write, t?.output, t?.reasoning]
      .every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9)) return
    row.used = t.input + t.cache.read + t.cache.write + t.output + t.reasoning
    row.output = t.output + t.reasoning
    row.end = now
  }
  row.updated = now
  row.state = phases[type] ?? row.state
  if (terminal.has(row.state)) pending.delete(id)
  else if (requests.size) [row.request, row.state] = requests.entries().next().value
  else if (row.request) {
    delete row.request
    row.state = "thinking"
  }
  changed()
}

function subscribe(ctx) {
  const controller = new AbortController()
  shared.controller = controller
  shared.owner = ctx
  void background("订阅恢复失败", async () => {
    try {
      for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
        if (controller.signal.aborted) return
        try {
          observe(ctx, event)
        } catch {
          warn("已跳过异常事件")
        }
      }
    } finally {
      if (!controller.signal.aborted) {
        controller.abort()
        shared.retry = setTimeout(() => {
          if (shared.controller === controller && shared.owner === ctx) subscribe(ctx)
        }, 3000)
      }
    }
  })
}

export default {
  id: "openchamber-pacer",
  async setup(ctx) {
    if (!process.env.OPENCHAMBER_RUNTIME && !process.env.OPENCHAMBER_AGENT_TOOL_URL) return
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
    } catch {
      warn("无法创建快照目录，暂停监控")
      return
    }
    await background("进度工具注册失败", () => ctx.tool.transform(editor => editor.add({
      name: "pacer_report_progress",
      description: "用户启用了任务进度环。多步工作开始、取得进展和暂停等待时，随其他工具一起报告当前请求的预计完成百分比。无需工具的回复跳过。",
      input: { type: "object", properties: { percent: { type: "integer", minimum: 0, maximum: 100 } },
        required: ["percent"], additionalProperties: false },
      execute: async ({ percent }, context) => {
        const row = rows.get(context.sessionID)
        if (!row || !Number.isInteger(percent) || percent < 0 || percent > 100) return { content: "无活动任务或百分比无效" }
        row.percent = percent
        row.updated = Date.now()
        changed()
        return { content: "进度已记录" }
      },
    })))
    shared.clients.add(ctx)
    if (!shared.owner) {
      subscribe(ctx)
      flush()
      void background("额度同步启动失败", startQuota)
      shared.heartbeat = setInterval(() => {
        if (!rows.size || shared.controller.signal.aborted) return
        for (const row of rows.values()) if (!terminal.has(row.state)) row.updated = Date.now()
        flush()
      }, 20000)
    }
    return () => {
      shared.clients.delete(ctx)
      if (shared.owner !== ctx) return
      shared.owner = undefined
      clearTimeout(shared.retry)
      shared.controller.abort()
      if (shared.clients.size) return subscribe(shared.clients.values().next().value)
      clearInterval(shared.heartbeat)
      clearInterval(shared.quotaTimer)
      shared.quota?.abort()
      shared.quota = undefined
      clearTimeout(shared.timer)
      shared.timer = undefined
    }
  },
}
