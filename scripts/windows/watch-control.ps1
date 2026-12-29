# Stop only the supervisor from this installation. Its per-run marker also works
# between retries, when there is no child PID or listening port.
function Get-CourierWatch {
  $file = Join-Path $root "tmp\courier-watch.json"
  if (!(Test-Path -LiteralPath $file)) { return }
  $info = Get-Content -LiteralPath $file -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
  if ($info.id -notmatch '^[a-f0-9-]{36}$') { throw "Invalid Courier watch record." }
  $p = Get-Process -Id ([int]$info.pid) -ErrorAction SilentlyContinue
  if (!$p) { return }
  try {
    if ($p.ProcessName -ne "node" -or [math]::Abs(([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() - [double]$info.started) -gt 3000) { return }
    return $info
  } finally { $p.Dispose() }
}

function Stop-CourierWatch {
  $info = Get-CourierWatch
  if (!$info) { return $false }
  $marker = Join-Path $root ("tmp\stop-" + $info.id)
  [IO.File]::WriteAllText($marker, "")
  $deadline = (Get-Date).AddSeconds(10)
  do {
    Start-Sleep -Milliseconds 150
    $watch = Get-CourierWatch
    if (!$watch -or $watch.id -ne $info.id) { return $true }
  } while ((Get-Date) -lt $deadline)
  throw "Courier watch did not confirm stop."
}
