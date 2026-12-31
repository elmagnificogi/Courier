# Only manage startup entries owned by this installation.
function Get-CourierLoginMode([string]$executable, [string]$arguments) {
  if ([IO.Path]::GetFileName($executable) -ine "powershell.exe") { return }
  foreach ($file in "courier-tray.ps1","start-courier.ps1") {
    $script = Join-Path $PSScriptRoot $file
    if ($arguments -match ('(?i)(?:^|\s)-File\s+"' + [regex]::Escape($script) + '"\s*$')) { return $file }
  }
}
function Set-CourierBackgroundOnly([bool]$enabled, [string]$project = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path) {
  $dir = Join-Path $project "artifacts\windows"
  $flag = Join-Path $dir "background-only"
  if ($enabled) {
    [void][IO.Directory]::CreateDirectory($dir)
    [IO.File]::WriteAllText($flag, "1")
  } elseif (Test-Path -LiteralPath $flag -PathType Leaf) { Remove-Item -LiteralPath $flag -ErrorAction Stop }
  # Older protected logon tasks needed an opt-in file. Default is now on.
  $legacy = Join-Path $dir "start-with-tray"
  if (Test-Path -LiteralPath $legacy -PathType Leaf) { Remove-Item -LiteralPath $legacy -ErrorAction Stop }
}
# A protected login task may point at the checkout while the installed
# desktop release runs the service. Both entry points need the same root
# for version checks, control files and the per-installation tray mutex.
function Get-CourierDesktopScript([string]$project, [ValidateSet("courier-tray.ps1", "start-courier.ps1")][string]$name) {
  if (!(Test-Path -LiteralPath (Join-Path $project ".git")) -or
      !(Test-Path -LiteralPath (Join-Path $project "artifacts\windows\start-desktop-release") -PathType Leaf)) { return }
  $desktop = Join-Path (Split-Path $project -Parent) "Courier-Desktop"
  $data = Get-Item -LiteralPath (Join-Path $desktop "artifacts") -Force -ErrorAction SilentlyContinue
  $launcher = Join-Path $desktop ("scripts\windows\" + $name)
  if ($desktop -ne $project -and $data.LinkType -eq "Junction" -and
      @($data.Target) -contains (Join-Path $project "artifacts") -and
      !(Test-Path -LiteralPath (Join-Path $desktop ".git")) -and
      (Test-Path -LiteralPath (Join-Path $desktop "dist\index.js") -PathType Leaf) -and
      (Test-Path -LiteralPath $launcher -PathType Leaf)) { return $launcher }
}
function Get-CourierLoginTask {
  $task = Get-ScheduledTask -TaskName "Courier" -TaskPath "\" -ErrorAction SilentlyContinue
  if (!$task) { return }
  if ($task.Actions.Count -ne 1 -or !(Get-CourierLoginMode $task.Actions.Execute $task.Actions.Arguments)) {
    throw "Another installation owns the Courier task. No changes made."
  }
  return $task
}
function Get-CourierStartupPath([string]$folder = [Environment]::GetFolderPath("Startup")) {
  # WScript.Shell can replace non-ANSI characters with '?' when saving.
  # Reuse the old link when present so upgrades do not add a second launcher.
  $legacy = Join-Path $folder ("Courier " + [char]0x6258 + [char]0x76D8 + ".lnk")
  if (Test-Path -LiteralPath $legacy -PathType Leaf) { return $legacy }
  return Join-Path $folder "Courier Tray.lnk"
}
function Set-CourierStartupLink([string]$scriptPath = "", [string]$folder = [Environment]::GetFolderPath("Startup")) {
  $path = Get-CourierStartupPath $folder
  $exists = Test-Path -LiteralPath $path
  if (!$exists -and !$scriptPath) { return }
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
  if ($exists -and !(Get-CourierLoginMode $link.TargetPath $link.Arguments)) {
    if ($scriptPath) { throw "Another installation owns the startup shortcut." }
    return
  }
  if (!$scriptPath) {
    Remove-Item -LiteralPath $path -ErrorAction Stop
    return
  }
  $link.TargetPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $link.Arguments = '-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '"'
  $link.WorkingDirectory = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
  $link.IconLocation = (Join-Path $PSScriptRoot "courier.ico") + ",0"
  $link.Save()
}
