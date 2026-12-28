param(
  [Parameter(Mandatory)][ValidateSet("cursor", "codex")][string]$Ide,
  [Parameter(Mandatory)][ValidateRange(1, 65535)][int]$Port,
  [string]$CloseIdentity = "",
  [switch]$ForceClose,
  [switch]$ProcessOnly
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId

if ($ForceClose -and !$CloseIdentity) { throw 'Missing confirmed process identity' }

# Electron can stay in the tray or have a disabled main window during shutdown.
# Match the desktop executable, never a standalone ChatGPT app or a CLI helper.
$filter = if ($Ide -eq 'cursor') { "Name='Cursor.exe'" } else { "Name='Codex.exe' OR Name='ChatGPT.exe'" }
$rows = @(Get-CimInstance -ClassName Win32_Process -Filter "SessionId=$session AND ($filter)")
$apps = @(foreach ($row in $rows) {
  $exe = $row.ExecutablePath
  if (!$exe -or !$row.CommandLine -or $row.CommandLine -match '(?:^|\s)"?--type(?:=|\s)') { continue }
  if ($Ide -eq 'cursor') {
    if ($exe -notmatch '\\Cursor\.exe$') { continue }
  } elseif ($exe -notmatch '\\WindowsApps\\OpenAI\.Codex_[^\\]+__2p2nqsd0c76g0\\app\\(ChatGPT|Codex)\.exe$') {
    if ($exe -notmatch '\\Codex\.exe$' -or
        ($exe -notmatch '\\Programs\\Codex\\Codex\.exe$' -and
         !(Test-Path -LiteralPath (Join-Path (Split-Path -Parent $exe) 'resources\app.asar')))) { continue }
  }
  $proc = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
  if (!$proc -or $proc.SessionId -ne $session -or $proc.Path -ne $exe) { continue }
  # Some Cursor helpers run as Node without an Electron --type flag.
  if (!$proc.MainWindowHandle.ToInt64() -and
      ($rows.ProcessId -contains $row.ParentProcessId -or $row.CommandLine -match '\.[cm]?js(?:"|\s|$)')) { continue }
  $proc
})
$owners = @(if (!$ProcessOnly) {
  Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $Port | Select-Object -ExpandProperty OwningProcess -Unique
})
function Write-State([string]$state, [string]$identity = "", [string]$exe = "") {
  [PSCustomObject]@{ state=$state; identity=$identity; exe=$exe } | ConvertTo-Json -Compress
}
if ($owners.Count) {
  if ($owners.Count -eq 1 -and $apps.Id -contains $owners[0]) {
    Write-State "debug" "" ($apps | Where-Object Id -eq $owners[0] | Select-Object -First 1).Path
  } else { Write-State "conflict" }
  exit 0
}
if ($apps.Count -eq 0) { Write-State "absent"; exit 0 }
if ($apps.Count -ne 1) { Write-State "ambiguous"; exit 0 }
$app = $apps[0]
# Pin the process handle before comparing its creation time and acting on it.
if ($CloseIdentity) { $null = $app.Handle }
$identity = "$($app.Id)-$($app.StartTime.ToUniversalTime().Ticks)"
if (!$CloseIdentity) { Write-State "plain" $identity $app.Path; exit 0 }
if ($CloseIdentity -ne $identity) { Write-State "changed"; exit 0 }

# The caller retries with this switch only after a confirmed normal exit was blocked.
if ($ForceClose) {
  if (!$app.HasExited) { $app.Kill() }
  if ($app.WaitForExit(5000)) { Write-State "closed" $identity }
  else { Write-State "blocked" $identity }
  exit 0
}

# Request normal shutdown. Never send keystrokes to a modal dialog.
$deadline = [DateTime]::UtcNow.AddSeconds(6)
$requested = @{}
while (!$app.HasExited -and [DateTime]::UtcNow -lt $deadline) {
  $app.Refresh()
  if ($app.HasExited) { break }
  $hwnd = $app.MainWindowHandle.ToInt64()
  if ($hwnd -and !$requested.ContainsKey($hwnd)) {
    $requested[$hwnd] = $true
    if (!$app.CloseMainWindow()) { break }
  }
  if ($app.WaitForExit(350)) { break }
}
if ($app.HasExited) { Write-State "closed" $identity }
else { Write-State "blocked" $identity }
