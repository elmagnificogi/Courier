param([switch]$Tray, [switch]$BackgroundOnly, [switch]$Preview)
$ErrorActionPreference = "Stop"
if ($Tray -and $BackgroundOnly) { throw "Choose either -Tray or -BackgroundOnly." }
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$startScript = Join-Path $PSScriptRoot "courier-tray.ps1"
if ($BackgroundOnly) { $startScript = Join-Path $PSScriptRoot "start-courier.ps1" }
$taskName = "Courier"
. (Join-Path $PSScriptRoot "autostart-common.ps1")

$action = New-ScheduledTaskAction `
  -Execute "powershell.exe" `
  -Argument ('-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}"' -f $startScript) `
  -WorkingDirectory $root

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

if ($Preview) {
  return New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings
}
$existing = Get-CourierLoginTask
$useLink = $false
$launcherTray = $false
if (!$existing -or $existing.State -eq "Disabled" -or
    (Get-CourierLoginMode $existing.Actions.Execute $existing.Actions.Arguments) -ne (Split-Path $startScript -Leaf)) {
  try {
    Register-ScheduledTask -TaskName $taskName -TaskPath "\" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  } catch {
    if ($_.Exception.HResult -ne -2147024891 -and $_.CategoryInfo.Category -ne 'PermissionDenied' -and
        $_.FullyQualifiedErrorId -notmatch '0x80070005') { throw }
    if ($existing -and $existing.State -ne "Disabled") {
      # Preserve a protected task as the only login entry. The existing
      # launcher can start its companion tray without launching two services.
      if ($BackgroundOnly) { throw }
      $launcherTray = $true
    } else { $useLink = $true }
  }
}
Set-CourierBackgroundOnly ([bool]$BackgroundOnly)
if ($useLink) {
  Set-CourierStartupLink $startScript
  Write-Host "Courier will start from the current user's Startup folder."
} else {
  Set-CourierStartupLink
  if ($launcherTray) { Write-Host "Existing Courier login task retained. Launcher will also show the tray." }
  else { Write-Host "Courier will start from the logon task." }
}

$uninstall = Join-Path $PSScriptRoot "uninstall-autostart.ps1"
Write-Host ("Startup script: {0}" -f $startScript)
Write-Host ("Working directory: {0}" -f $root)
Write-Host ("Log: {0}" -f (Join-Path $root "tmp\courier-autostart.log"))
Write-Host ("Uninstall: powershell -File {0}" -f $uninstall)
