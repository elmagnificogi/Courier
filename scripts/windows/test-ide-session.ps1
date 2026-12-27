# Exercise the actual script with in-memory process and network fixtures only.
$ErrorActionPreference = 'Stop'
$desktop = [PSCustomObject]@{
  Id = 1900000101; SessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
  Path = 'C:\Mock\WindowsApps\OpenAI.Codex_1_x64__2p2nqsd0c76g0\app\ChatGPT.exe'
  StartTime = [DateTime]::UtcNow; MainWindowHandle = [IntPtr]1; Handle = 1
  HasExited = $false; AllowExit = $false; Requests = 0; Forced = 0
}
$desktop | Add-Member ScriptMethod Refresh {}
$desktop | Add-Member ScriptMethod CloseMainWindow {
  $this.Requests++
  $this.HasExited = $this.AllowExit
  return $this.AllowExit
}
$desktop | Add-Member ScriptMethod WaitForExit { return $this.HasExited }
$desktop | Add-Member ScriptMethod Kill { $this.Forced++; $this.HasExited = $true }

$listener = $null
$mockRows = @()
function Get-CimInstance { return $mockRows }
function Get-Process {
  param($Id)
  if ($Id -ne $desktop.Id) { throw "Unexpected process lookup $Id" }
  return $desktop
}
function Get-NetTCPConnection {
  if ($listener) { [PSCustomObject]@{ LocalPort = 9225; OwningProcess = $listener } }
}
function Assert-DesktopState([string]$Expected, [string]$Target = 'codex', [string]$Token = '', [switch]$Force) {
  $result = & "$PSScriptRoot\ide-session.ps1" -Ide $Target -Port 9225 -CloseIdentity $Token -ForceClose:$Force | ConvertFrom-Json
  if ($result.state -ne $Expected) { throw "Expected $Expected, got $($result.state)" }
  if ($Expected -in 'plain', 'blocked', 'closed' -and $result.identity -ne $identity) { throw 'Identity changed' }
}
$identity = "$($desktop.Id)-$($desktop.StartTime.Ticks)"
$mockRows = @(
  [PSCustomObject]@{ ProcessId = 1900000102; ExecutablePath = 'C:\Mock\ChatGPT.exe'; CommandLine = 'ChatGPT.exe' }
  [PSCustomObject]@{ ProcessId = 1900000103; ExecutablePath = 'C:\Mock\bin\codex.exe'; CommandLine = 'codex.exe' }
  [PSCustomObject]@{ ProcessId = 1900000104; ExecutablePath = $desktop.Path; CommandLine = 'ChatGPT.exe --type=renderer' }
)
Assert-DesktopState absent
$mockRows += [PSCustomObject]@{ ProcessId = $desktop.Id; ExecutablePath = $desktop.Path; CommandLine = 'ChatGPT.exe' }
Assert-DesktopState plain
$desktop.MainWindowHandle = [IntPtr]::Zero
Assert-DesktopState plain
$desktop.MainWindowHandle = [IntPtr]1
Assert-DesktopState changed -Token "$($desktop.Id)-1" -Force
$listener = $desktop.Id
Assert-DesktopState debug -Token $identity -Force
$listener = 1900000105
Assert-DesktopState conflict -Token $identity -Force
$listener = $null
Assert-DesktopState blocked -Token $identity
if ($desktop.Forced -or $desktop.Requests -ne 1) { throw 'Unexpected shutdown' }
Assert-DesktopState closed -Token $identity -Force
if ($desktop.Forced -ne 1) { throw 'Expected one confirmed termination' }

$desktop.Path = 'C:\Mock\Cursor.exe'
$desktop.HasExited = $false
$desktop.AllowExit = $true
$mockRows = @([PSCustomObject]@{ ProcessId = $desktop.Id; ExecutablePath = $desktop.Path; CommandLine = 'Cursor.exe' })
Assert-DesktopState closed cursor $identity
if ($desktop.Forced -ne 1 -or $desktop.Requests -ne 2) { throw 'Normal shutdown failed' }
