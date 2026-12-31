# Keep the supplied icon intact and draw the service status in its lower-right corner.
Add-Type -AssemblyName System.Net.Http
if (!("CourierTrayIcons" -as [type])) {
  Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
public static class CourierTrayIcons {
  [DllImport("user32.dll")] private static extern bool DestroyIcon(IntPtr icon);
  public static Icon Create(Icon logo, string color) {
    using (var image = logo.ToBitmap())
    using (var g = Graphics.FromImage(image))
    using (var rim = new SolidBrush(Color.FromArgb(7,65,63)))
    using (var dot = new SolidBrush(ColorTranslator.FromHtml(color))) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.FillEllipse(rim,30,30,18,18);
      g.FillEllipse(dot,32,32,14,14);
      var handle = image.GetHicon();
      try { return (Icon)Icon.FromHandle(handle).Clone(); }
      finally { DestroyIcon(handle); }
    }
  }
}
'@
}

function New-TrayState {
  $handler = [Net.Http.HttpClientHandler]::new()
  $handler.UseProxy = $false
  $handler.AllowAutoRedirect = $false
  $client = [Net.Http.HttpClient]::new($handler)
  $client.Timeout = [TimeSpan]::FromSeconds(2)
  $client.MaxResponseContentBufferSize = 65536
  $brand = [Drawing.Icon]::new((Join-Path $PSScriptRoot "courier.ico"),48,48)
  return @{
    client=$client; pending=$null; idle=0; health=$null; watching=$false; loading=$true
    deviceJob=$null; deviceList=$null; nextCheck=0; reading=$null
    brand=$brand
    icons=@{ starting=[CourierTrayIcons]::Create($brand,"#ACB9C1"); offline=[CourierTrayIcons]::Create($brand,"#FF554D")
      running=[CourierTrayIcons]::Create($brand,"#38E884"); busy=[CourierTrayIcons]::Create($brand,"#FFBF24") }
  }
}
function Close-TrayState {
  $tray.client.Dispose()
  $tray.brand.Dispose()
  foreach ($value in $tray.icons.Values) { $value.Dispose() }
  if ($tray.deviceJob) { $tray.deviceJob.child.Dispose() }
}
function Start-DeviceRead {
  if ($tray.deviceJob) { return }
  try {
    $child = Start-TrayCommand "tray-list"
    $tray.deviceJob = @{ child=$child; output=$child.StandardOutput.ReadToEndAsync()
      errors=$child.StandardError.ReadToEndAsync(); deadline=[DateTime]::UtcNow.AddSeconds(8) }
  } catch { Set-DeviceRows -failed }
}
function Complete-DeviceRead {
  $job = $tray.deviceJob
  if (!$job) { return }
  try {
    if (!$job.child.HasExited -or !$job.output.IsCompleted) {
      if ([DateTime]::UtcNow -lt $job.deadline) { return }
      if (!$job.child.HasExited) { $job.child.Kill() }
      throw "Timeout"
    }
    if ($job.child.ExitCode -ne 0) { throw "Unavailable" }
    $list = @((ConvertFrom-Json -InputObject $job.output.Result).devices)
    if ($tray.deviceList -cne $job.output.Result) {
      Set-DeviceRows -list $list
      $tray.deviceList = $job.output.Result
    }
  } catch { Set-DeviceRows -failed }
  $job.child.Dispose()
  $tray.deviceJob = $null
}

function Set-IdleAction([string]$action, [string]$token = "") {
  $tray.idle = 0
  $tray.pending = if ($action) { @{action=$action;token=$token} } else { $null }
  Update-CourierMenu
}
function Update-CourierVersion($health) {
  # Prefer the loaded worker. A file can already be staged while the old
  # service is still running, or can temporarily disappear during rollback.
  $current = [string]$health.version
  if ($current -notmatch '^\d{1,6}\.\d{1,6}\.\d{1,6}$') {
    try {
      $current = (Get-Content -LiteralPath (Join-Path $root "package.json") -Encoding UTF8 -Raw -ErrorAction Stop | ConvertFrom-Json).version
    } catch { return }
  }
  if ($current -match '^\d{1,6}\.\d{1,6}\.\d{1,6}$') { $script:version = $current }
}
function Receive-TrayHealth($health) {
  Update-CourierVersion $health
  $tray.loading = $false
  $tray.health = $health
  try { $tray.watching = [bool](Get-CourierWatch) } catch { $tray.watching = $false }
  Update-CourierMenu
  # Require two consecutive idle samples. Unreachable never counts as idle.
  if (!$tray.pending -or !$menu.Enabled -or $menu.Visible -or !$health -or $health.busy -ne $false) {
    $tray.idle = 0
    return
  }
  $tray.idle++
  if ($tray.idle -lt 2) { return }
  $next = $tray.pending
  Set-IdleAction ""
  try {
    if ($next.action -eq "update") { Show-ServiceUpdate $next.token }
    elseif ($next.action -eq "restart") {
      if ((Get-CourierStatus).busy -ne $false) { throw "服务状态已变化，已取消重启。" }
      Stop-CourierService
      Start-CourierService
    }
  } catch { Show-Notice $_.Exception.Message }
}
function Update-TrayState {
  Complete-DeviceRead
  if ($tray.reading) {
    if (!$tray.reading.IsCompleted) { return }
    $health = $null
    try {
      $sample = ConvertFrom-Json -InputObject ($tray.reading.GetAwaiter().GetResult())
      if ($sample.service -eq "courier" -and $sample.ok -eq $true -and $sample.busy -is [bool]) { $health = $sample }
    } catch {}
    $tray.reading = $null
    $tray.nextCheck = [DateTime]::UtcNow.AddSeconds(5).Ticks
    Receive-TrayHealth $health
  } elseif ([DateTime]::UtcNow.Ticks -ge $tray.nextCheck) {
    $tray.reading = $tray.client.GetStringAsync("http://127.0.0.1:$port/health")
  }
}
