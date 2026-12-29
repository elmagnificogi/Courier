$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
. (Join-Path $PSScriptRoot "watch-control.ps1")
if (Stop-CourierWatch) {
  Write-Host "Courier and its watchdog stopped."
  exit 0
}

# Older installations have no supervisor. Do not stop an arbitrary process
# just because it is listening on the configured port.
$file = Join-Path $root "tmp\courier-service.json"
if (!(Test-Path -LiteralPath $file)) {
  Write-Host "No recorded Courier process."
  exit 0
}
$record = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
$ownerId = [int]$record.pid
$p = Get-Process -Id $ownerId -ErrorAction SilentlyContinue
if (!$p) { exit 0 }
try {
  $started = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()
  if ([math]::Abs($started - $record.started) -gt 3000) { exit 0 }
  $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId = $ownerId").CommandLine
  $entry = [regex]::Escape($root) + '\\(?:src\\index\.ts|dist\\index\.js)'
  if ($p.ProcessName -ne "node" -or $cmd -notmatch ('(?:^|[\s"])' + $entry + '(?:$|[\s"])') -or
      !(Get-NetTCPConnection -LocalPort $record.port -State Listen -OwningProcess $ownerId -ErrorAction SilentlyContinue)) {
    throw "Cannot confirm the Courier process for this installation."
  }
  if (!$p.HasExited) { $p.Kill() }
  if (!$p.WaitForExit(5000)) { throw "Timed out waiting for Courier to exit." }
  Write-Host "Stopped legacy Courier process $ownerId."
} finally { $p.Dispose() }
