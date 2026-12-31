param([string]$InstallDir, [switch]$EnableCursorHooks)
$ErrorActionPreference = "Stop"
$package = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")).Path
$version = (Get-Content -LiteralPath (Join-Path $package "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
. (Join-Path $PSScriptRoot "watch-control.ps1")

# Older tray scripts only read package.json at process startup. Refresh the
# dedicated hidden tray from this installation once, never a user shell,
# another session or a visible dialog. New trays follow the worker directly.
function Restart-LegacyCourierTray {
  $scriptPath = Join-Path $root "scripts\windows\courier-tray.ps1"
  $session = (Get-Process -Id $PID).SessionId
  $pattern = '^(?:"[^"]+"|\S+)\s+-NoProfile\s+-STA\s+-WindowStyle\s+Hidden\s+-ExecutionPolicy\s+Bypass\s+-File\s+"' +
      [regex]::Escape($scriptPath) + '"(?:\s+-TrayOnly)?\s*$'
  $trays = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' AND SessionId=$session" |
    Where-Object { $_.CreationDate -lt $updateStarted -and $_.CommandLine -match $pattern })
  if ($trays.Count -eq 0) { return }
  if ($trays.Count -ne 1 -or (Invoke-CimMethod -InputObject $trays[0] -MethodName GetOwnerSid).Sid -ne
      [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw "无法核对托盘进程。" }
  $tray = Get-Process -Id $trays[0].ProcessId
  if ($tray.StartTime -lt $trays[0].CreationDate.AddSeconds(-1) -or
      $tray.StartTime -gt $trays[0].CreationDate.AddSeconds(1)) { throw "托盘已变化。" }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CourierTrayExit {
  private delegate bool Visitor(IntPtr window, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visitor callback, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int count);
  [DllImport("user32.dll")] static extern bool PostThreadMessage(uint thread, uint message, IntPtr w, IntPtr l);
  public static bool Request(uint process) {
    uint thread = 0;
    bool busy = false;
    EnumWindows(delegate(IntPtr window, IntPtr unused) {
      uint owner;
      uint id = GetWindowThreadProcessId(window, out owner);
      if (owner != process) return true;
      if (IsWindowVisible(window)) busy = true;
      var name = new StringBuilder(256);
      GetClassName(window, name, name.Capacity);
      if (name.ToString().StartsWith("WindowsForms10.")) {
        if (thread != 0 && id != thread) busy = true;
        thread = id;
      }
      return true;
    }, IntPtr.Zero);
    // WM_QUIT lets Application.Run return and dispose the notification icon.
    return !busy && thread != 0 && PostThreadMessage(thread, 0x12, IntPtr.Zero, IntPtr.Zero);
  }
}
'@
  if ($tray.HasExited -or ![CourierTrayExit]::Request($tray.Id) -or !$tray.WaitForExit(5000)) {
    throw "旧托盘未退出。"
  }
  $arguments = '-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '" -TrayOnly'
  Start-Process -FilePath (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe") -WindowStyle Hidden -WorkingDirectory $root -ArgumentList $arguments
  Write-Host "已重新启动本目录的托盘。"
}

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
$stateScript = Join-Path $root "scripts\windows\tray-state.ps1"
$legacyTray = !(Test-Path -LiteralPath $stateScript) -or !(Select-String -LiteralPath $stateScript -SimpleMatch "function Update-CourierVersion(" -Quiet)
Write-Host "Courier $($old.version) -> $version"
if ($legacyTray) { Write-Host "如检测到本目录的旧托盘，将一并重启托盘并取消其空闲预约。" }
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
$updateStarted = Get-Date
& $node (Join-Path $PSScriptRoot "offline-update.cjs") $root $watch.id
if ($LASTEXITCODE) { exit $LASTEXITCODE }
if ($EnableCursorHooks) {
  & $node (Join-Path $root "scripts\windows\cursor-hooks.cjs") --install
  if ($LASTEXITCODE) { throw "Courier 已更新，Cursor Hooks 安装失败，仍可用原有方式同步。" }
}
if ($legacyTray) {
  try { Restart-LegacyCourierTray }
  catch { Write-Warning "服务已更新。托盘未能自动刷新，请在托盘选择「仅退出托盘」，然后从原目录重新打开托盘。" }
}
exit 0
