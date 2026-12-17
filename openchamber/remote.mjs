import { spawn } from "node:child_process"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"

const host = process.argv[2]
if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,200}$/.test(host ?? "")) throw Error("请指定 SSH 主机别名")
const folder = join(homedir(), ".pacer-openchamber")
mkdirSync(folder, { recursive: true, mode: 0o700 })
const target = join(folder, "remote.json")
const reader = `python3 -u -c '
import pathlib, time
p = pathlib.Path.home() / ".pacer-openchamber" / "local.json"
previous = None
while True:
    if p.is_file() and p.stat().st_size <= 524288:
        raw = p.read_bytes()
        if raw != previous:
            print(raw.decode("utf-8"), flush=True)
            previous = raw
    time.sleep(0.6)
'`
let backoff = 1000
for (;;) {
  const ssh = spawn("ssh", ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=8",
    "-oServerAliveInterval=10", "-oServerAliveCountMax=2", host, reader], { stdio: ["ignore", "pipe", "inherit"] })
  const closed = new Promise(resolve => ssh.once("close", resolve))
  for await (const line of createInterface({ input: ssh.stdout })) {
    if (Buffer.byteLength(line) > 524288 || !line.startsWith("[")) continue
    const rows = JSON.parse(line)
    if (!Array.isArray(rows) || rows.length > 128) throw Error("远端快照无效")
    const tmp = `${target}.${process.pid}.new`
    writeFileSync(tmp, line, { mode: 0o600 })
    renameSync(tmp, target)
    backoff = 1000
  }
  await closed
  await delay(backoff)
  backoff = Math.min(30000, backoff * 2)
}
