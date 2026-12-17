param([string]$PreferencesFile = (Join-Path $env:LOCALAPPDATA 'CodexPacer/preferences-v1.json'))
$ErrorActionPreference = 'Stop'
$file = (Get-Item -LiteralPath $PreferencesFile).FullName
if ($file -eq (Join-Path $env:LOCALAPPDATA 'CodexPacer/preferences-v1.json') -and
    (Get-Process CodexPacer,PacerEngine -ErrorAction SilentlyContinue)) {
    throw '请先退出 Codex Pacer。'
}
$original = [IO.File]::ReadAllText($file)
$prefs = $original | ConvertFrom-Json -AsHashtable -DateKind String
if ($prefs.schemaVersion -ne 2) { throw '不支持的设置版本。' }
$prefs['providerModule.codex'] = 'disabled'
$prefs['providerModule.openchamber'] = 'enabled'
foreach ($name in 'compactBarConfiguration','taskbarConfiguration') {
    if (!$prefs[$name]) { continue }
    $layout = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($prefs[$name])) | ConvertFrom-Json -AsHashtable
    if ($layout.version -ne 1 -or $layout.quotas -isnot [System.Collections.IDictionary]) { throw "无法识别布局：$name" }
    $placed = @($layout.leading) + @($layout.trailing)
    $found = $false
    foreach ($id in $placed) {
        if ($id -notlike 'quota:*') { continue }
        foreach ($slot in 'first','second') {
            $service = $layout.quotas[$id][$slot]
            if ($service.provider -eq 'codex') { $service.provider = 'openchamber' }
            if ($service.provider -eq 'openchamber') { $found = $true }
        }
    }
    if (!$found) {
        $key = 'quota:' + [guid]::NewGuid().ToString('D')
        $layout.quotas[$key] = @{
            first = @{provider='openchamber'; period='7d'}
            show='ringAndNumber'; number='remaining'; numberFrom='alternate'
        }
        $layout.trailing += $key
    }
    $json = $layout | ConvertTo-Json -Depth 25 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    if ($bytes.Length -gt 32768 -or $layout.quotas.Count -gt 64) { throw "布局超出限制：$name" }
    $prefs[$name] = [Convert]::ToBase64String($bytes)
}
$next = $prefs | ConvertTo-Json -Depth 50
$check = $next | ConvertFrom-Json -AsHashtable -DateKind String
if ($check['providerModule.codex'] -ne 'disabled' -or $check['providerModule.openchamber'] -ne 'enabled') {
    throw '模块配置校验失败。'
}
if ($next -ceq $original) { return }
if ([IO.File]::ReadAllText($file) -cne $original) { throw '配置已变更，请重新运行。' }
$backup = "$file.$(Get-Date -Format yyyyMMdd-HHmmssfff).bak"
[IO.File]::WriteAllText("$file.new", $next)
[IO.File]::Replace("$file.new", $file, $backup)
Write-Output "备份：$backup"
