$ErrorActionPreference = 'Stop'
if (Get-Process CodexPacer,PacerEngine -ErrorAction SilentlyContinue) {
    throw '请先退出 Codex Pacer。'
}
$file = Join-Path $env:LOCALAPPDATA 'CodexPacer/preferences-v1.json'
$original = [IO.File]::ReadAllText($file)
$prefs = $original | ConvertFrom-Json -AsHashtable -DateKind String
$prefs['providerModule.codex'] = 'enabled'
$prefs['providerModule.openchamber'] = 'enabled'
foreach ($name in 'compactBarConfiguration','taskbarConfiguration') {
    if (!$prefs[$name]) { continue }
    $layout = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($prefs[$name])) | ConvertFrom-Json -AsHashtable
    if ($layout.version -ne 1) { throw "无法识别布局：$name" }
    $key = 'quota:' + [guid]::NewGuid().ToString('D')
    $layout.quotas = @{
        $key = @{
            first = @{provider='codex'; period='7d'}
            show='ringAndNumber'; number='remaining'; numberFrom='alternate'
        }
    }
    foreach ($lane in 'leading','trailing') {
        $layout[$lane] = @($layout[$lane] | Where-Object {$_ -notlike 'quota:*' -and $_ -ne 'priceClock'})
    }
    $layout.trailing += $key
    $prefs[$name] = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($layout | ConvertTo-Json -Depth 25 -Compress)))
}
$next = $prefs | ConvertTo-Json -Depth 50
$check = $next | ConvertFrom-Json -AsHashtable -DateKind String
if ($check['providerModule.codex'] -ne 'enabled' -or $check['providerModule.openchamber'] -ne 'enabled') {
    throw '模块配置校验失败。'
}
if ([IO.File]::ReadAllText($file) -cne $original) { throw '配置已变更，请重新运行。' }
$backup = "$file.$(Get-Date -Format yyyyMMdd-HHmmss).bak"
[IO.File]::WriteAllText("$file.new", $next)
[IO.File]::Replace("$file.new", $file, $backup)
Write-Output "备份：$backup"
