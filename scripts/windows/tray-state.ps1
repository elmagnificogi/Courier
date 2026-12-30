# Paper plane from ic_courier.xml. Clone before releasing the native HICON.
Add-Type -AssemblyName System.Net.Http
if (!("CourierTrayIcons" -as [type])) {
  Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
public static class CourierTrayIcons {
  [DllImport("user32.dll")] private static extern bool DestroyIcon(IntPtr icon);
  public static Icon Create(string color) {
    using (var image = new Bitmap(48,48))
    using (var g = Graphics.FromImage(image))
    using (var baseColor = new SolidBrush(Color.FromArgb(18,74,67)))
    using (var plane = new SolidBrush(Color.FromArgb(160,247,212)))
    using (var dot = new SolidBrush(ColorTranslator.FromHtml(color))) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.FillEllipse(baseColor,0,0,46,46);
      g.FillPolygon(plane, new[]{new Point(5,21),new Point(37,9),new Point(26,38),new Point(20,26)});
      g.FillPolygon(baseColor, new[]{new Point(18,27),new Point(31,15),new Point(23,28)});
      g.FillEllipse(baseColor,27,27,21,21);
      g.FillEllipse(dot,30,30,16,16);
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
  return @{
    client=$client; pending=$null; idle=0; health=$null; watching=$false; loading=$true
    deviceJob=$null; deviceList=$null; nextCheck=0; reading=$null
    icons=@{ starting=[CourierTrayIcons]::Create("#ACB9C1"); offline=[CourierTrayIcons]::Create("#FF554D")
      running=[CourierTrayIcons]::Create("#38E884"); busy=[CourierTrayIcons]::Create("#FFBF24") }
  }
}
function Close-TrayState {
  $tray.client.Dispose()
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
