param([switch]$TrayOnly)
$ErrorActionPreference = "Stop"
# Detached powershell.exe can exit successfully before executing -File.
# Start-Process gives the long-lived script its own Windows process lifetime.
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")).Path
$file = "start-courier.ps1"
if ($TrayOnly) {
  if (Test-Path -LiteralPath (Join-Path $root "artifacts\windows\background-only")) { return }
  $file = "courier-tray.ps1"
  # The tray itself acquires this mutex atomically. Avoid loading WinForms
  # again on routine upgrades when the current tray already has it.
  $existing = $null
  if ([Threading.Mutex]::TryOpenExisting(("Local\CourierTray-" + $root.ToLowerInvariant().Replace('\','_')), [ref]$existing)) {
    $existing.Dispose()
    . (Join-Path $PSScriptRoot "tray-refresh.ps1")
    Restart-LegacyCourierTray $root (Get-Date)
    return
  }
}
$scriptPath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot $file)).Path
$arguments = '-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '"'
if ($TrayOnly) { $arguments += ' -TrayOnly' }
Start-Process -FilePath (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe") `
  -WindowStyle Hidden -WorkingDirectory $root -ArgumentList $arguments
