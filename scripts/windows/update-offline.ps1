param([string]$InstallDir, [switch]$EnableCursorHooks)
$ErrorActionPreference = "Stop"
$package = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")).Path
$version = (Get-Content -LiteralPath (Join-Path $package "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
. (Join-Path $PSScriptRoot "watch-control.ps1")

# On successful startup the supervisor runs launch-background.ps1, which
# refreshes a stale tray for offline, in-app and tray-initiated updates.

# The supervisor can be launched either by start-courier or by a previous
# verified update. Validate the recorded PID and start time before using it.
if (!$InstallDir) {
  $found = @(foreach ($proc in (Get-CimInstance Win32_Process -Filter "Name = 'node.exe'")) {
    $arguments = $proc.CommandLine -replace '^\s*(?:"[^"]+"|\S+)\s+', ''
    if ($arguments -match '(?i)(?:^|[\s"])([A-Z]:\\[^"]+?)\\(?:scripts\\windows\\courier-watch\.cjs|dist\\index\.js|src\\index\.ts)"?\s*$') {
      $candidate = $Matches[1]
      if ($candidate -match 'node\.exe\s+') { continue }
      $root = $candidate
      $watch = Get-CourierWatch
      if ($watch -and $watch.pid -eq $proc.ProcessId) { $candidate }
    }
  })
  if ($found.Count -eq 1) { $InstallDir = $found[0] }
  else { $InstallDir = (Read-Host "请输入正在运行的 Courier 原安装目录（含 package.json）").Trim().Trim('"') }
}
if (!$InstallDir) { throw "未选择安装目录。" }
$root = (Resolve-Path -LiteralPath $InstallDir).Path
Set-Location -LiteralPath $root
$watch = Get-CourierWatch
if (!$watch -or $watch.state -ne "running") { throw "未找到此目录下正常运行的 Courier，请先启动原服务再更新。" }
$node = (Get-Process -Id $watch.pid).Path
if (!$node) { throw "找不到原服务使用的 Node.js。" }
$old = Get-Content -LiteralPath "package.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($old.name -ne "courier" -or $root -eq $package) { throw "请先将更新包解压到单独的目录。" }
Write-Host "Courier $($old.version) -> $version"
Write-Host "若托盘菜单有变化，将在更新后刷新托盘并取消其空闲预约。"
Write-Host "原安装目录  $root"
if ($EnableCursorHooks) {
  Write-Host "更新成功后将为当前用户启用 Cursor Hooks，保留已有钩子。只在本机保存事件状态与摘要。"
}
Write-Host "服务短暂重启，保留配对、配置和队列。无需关闭 Cursor。"
if (Test-Path -LiteralPath ".git") { Write-Host "检测到 Git 工作区。更新将作为未提交的本地代码变更保留。" }
if ((Read-Host "核对目录后输入 Y 更新，其他键取消") -ne "Y") { exit 0 }
foreach ($file in @(".env",".env.cursor",".env.codex",".env.windsurf",".env.vscode")) {
  if (Test-Path -LiteralPath $file) { $env:DOTENV_CONFIG_PATH = Join-Path $root $file; break }
}
$env:COURIER_LOG_FILE = Join-Path $root "tmp\courier-autostart.log"
& $node (Join-Path $PSScriptRoot "offline-update.cjs") $root $watch.id
if ($LASTEXITCODE) { exit $LASTEXITCODE }
if ($EnableCursorHooks) {
  & $node (Join-Path $root "scripts\windows\cursor-hooks.cjs") --install
  if ($LASTEXITCODE) { throw "Courier 已更新，Cursor Hooks 安装失败，仍可用原有方式同步。" }
}
exit 0
