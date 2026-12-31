# The worker version can advance while the WinForms menu remains in memory.
# Use a session-local marker for the actual menu and state scripts, not the service.
function Get-CourierTrayMenuMarker([string]$directory) {
  $folder = Join-Path $directory "scripts\windows"
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $key = $directory.ToLowerInvariant()
    foreach ($file in "courier-tray.ps1","tray-state.ps1","courier.ico") {
      $bytes = [IO.File]::ReadAllBytes((Join-Path $folder $file))
      $key += "|" + [BitConverter]::ToString($sha.ComputeHash($bytes))
    }
    return "Local\CourierTrayMenu-" + [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($key)))
  } finally { $sha.Dispose() }
}

function Test-CourierTrayMenu([string]$directory) {
  $handle = $null
  if (![Threading.Mutex]::TryOpenExisting((Get-CourierTrayMenuMarker $directory), [ref]$handle)) { return $false }
  $handle.Dispose()
  return $true
}

# Only the dedicated hidden PowerShell tray from this installation and session.
function Restart-LegacyCourierTray([string]$root, [datetime]$updateStarted) {
  if (Test-CourierTrayMenu $root) { return }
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
  if (!("CourierTrayExit" -as [type])) {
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
  }
  # An in-tray update can still be showing its result. Never close a visible dialog.
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    if ($tray.HasExited -or (Test-CourierTrayMenu $root)) { return }
    if ([CourierTrayExit]::Request($tray.Id)) { break }
    Start-Sleep -Milliseconds 500
  }
  if ($attempt -eq 30 -or !$tray.WaitForExit(5000)) {
    throw "旧托盘未退出。"
  }
  $arguments = '-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '" -TrayOnly'
  Start-Process -FilePath (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe") -WindowStyle Hidden -WorkingDirectory $root -ArgumentList $arguments
  Write-Host "已重新启动本目录的托盘。"
}
