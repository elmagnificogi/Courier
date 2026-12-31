$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "autostart-common.ps1")
$existing = Get-CourierLoginTask
Set-CourierStartupLink
Set-CourierBackgroundOnly $false
if ($existing) {
  Unregister-ScheduledTask -TaskName "Courier" -TaskPath "\" -Confirm:$false -ErrorAction Stop
}
Write-Host "Courier logon startup removed. Existing processes are unchanged."
