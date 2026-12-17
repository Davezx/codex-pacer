$ErrorActionPreference = 'Stop'
$plugin = Join-Path $HOME '.config/opencode/plugins/openchamber-pacer/index.ts'
$expected = Join-Path $PSScriptRoot 'plugin/index.ts'
$log = Join-Path $env:APPDATA 'OpenChamber/logs/server.log'
$snapshot = Join-Path $HOME '.pacer-openchamber/local.json'
if ((Get-FileHash $plugin).Hash -ne (Get-FileHash $expected).Hash) { throw '插件与当前源码不一致' }
$process = @(Get-Process OpenCode)
if ($process.Count -ne 1) { throw '需要唯一的 OpenCode 进程以确认启动时间' }
$installed = (Get-Item $plugin).LastWriteTimeUtc
if ($process[0].StartTime.ToUniversalTime() -gt $installed) { throw '热重载后 OpenCode 进程发生变化' }
$current = @(Get-Content $snapshot -Raw | ConvertFrom-Json | Where-Object id -eq $env:OPENCODE_SESSION_ID)
if ($current.Count -ne 1) { throw '快照中未发现当前会话' }
$row = $current[0]
$seen = [DateTimeOffset]::FromUnixTimeMilliseconds($row.updated)
if ($seen.UtcDateTime -lt $installed -or ([DateTimeOffset]::UtcNow - $seen).TotalSeconds -gt 90) { throw '没有新鲜的会话事件' }
if (!$row.title -or !$row.model -or !$row.step -or !$row.capacity -or $null -eq $row.percent) { throw '会话、模型或进度字段缺失' }
$diagnostics = Get-Content $log | Select-String 'managed OpenCode restart diagnostics' -Context 0,35
$crashes = @($diagnostics | Where-Object {
    $block = $_.Context.PostContext -join "`n"
    if ($block -notmatch "at: '([^']+)'") { throw '无法确认重启时间' }
    ([DateTimeOffset]$Matches[1]).UtcDateTime -ge $installed -and $block -match 'periodic-process-exited|models\.find'
})
if ($crashes.Count) { throw '热重载后检测到重启' }
[pscustomobject]@{
    PID = $process[0].Id
    LoadedAfter = $installed.ToLocalTime()
    EventAt = $seen.LocalDateTime
    Status = $row.state
    Capacity = $row.capacity
    Progress = $row.percent
    Restarts = $crashes.Count
}
