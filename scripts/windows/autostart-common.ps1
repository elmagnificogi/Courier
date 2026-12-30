# Only manage startup entries owned by this installation.
function Get-CourierLoginMode([string]$executable, [string]$arguments) {
  if ([IO.Path]::GetFileName($executable) -ine "powershell.exe") { return }
  foreach ($file in "courier-tray.ps1","start-courier.ps1") {
    $script = Join-Path $PSScriptRoot $file
    if ($arguments -match ('(?i)(?:^|\s)-File\s+"' + [regex]::Escape($script) + '"\s*$')) { return $file }
  }
}
function Set-CourierLauncherTray([bool]$enabled, [string]$project = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path) {
  $dir = Join-Path $project "artifacts\windows"
  $flag = Join-Path $dir "start-with-tray"
  if ($enabled) {
    [void][IO.Directory]::CreateDirectory($dir)
    [IO.File]::WriteAllText($flag, "1")
  } elseif (Test-Path -LiteralPath $flag -PathType Leaf) { Remove-Item -LiteralPath $flag -ErrorAction Stop }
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
  $name = "Courier " + [char]0x6258 + [char]0x76D8 + ".lnk"
  return Join-Path $folder $name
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
  $link.Save()
}
