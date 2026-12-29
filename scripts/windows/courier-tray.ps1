param([switch]$SelfTest)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location -LiteralPath $root
. (Join-Path $PSScriptRoot "watch-control.ps1")
$version = (Get-Content -LiteralPath "package.json" -Encoding UTF8 -Raw | ConvertFrom-Json).version
$launcher = Join-Path $PSScriptRoot "start-courier.ps1"
$node = $env:COURIER_NODE
if (!$node) { $node = Join-Path $root "runtime\node.exe" }
if (!(Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source }
if (!$env:DOTENV_CONFIG_PATH) {
  foreach ($file in @(".env",".env.cursor",".env.codex",".env.windsurf",".env.vscode")) {
    if (Test-Path -LiteralPath $file) { $env:DOTENV_CONFIG_PATH = Join-Path $root $file; break }
  }
}
$port = 8787
if ($env:DOTENV_CONFIG_PATH) {
  $line = Select-String -LiteralPath $env:DOTENV_CONFIG_PATH -Pattern '^\s*PORT\s*=\s*["'']?(\d+)' | Select-Object -First 1
  if ($line) { $port = [int]$line.Matches[0].Groups[1].Value }
}
if ($env:PORT) { $port = [int]$env:PORT }

function Show-Notice([string]$message) {
  [void][Windows.Forms.MessageBox]::Show($message, "Courier")
}
function Confirm-Choice([string]$message) {
  return [Windows.Forms.MessageBox]::Show($message,"Courier","YesNo","Question","Button2") -eq "Yes"
}
function Start-MobileCommand([string]$action) {
  if ($action -cnotmatch '^(tray-list|tray-pair|revoke [a-f0-9]{64}|cursor-review [a-f0-9]{64} (on|off) [0-9]{1,16})$') { throw "设备操作无效。" }
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $node
  $info.WorkingDirectory = $root
  $info.Arguments = "--import tsx src/mobile/cli.ts " + $action
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
  $info.StandardOutputEncoding = $info.StandardErrorEncoding = [Text.Encoding]::UTF8
  $info.EnvironmentVariables["DOTENV_CONFIG_QUIET"] = "true"
  $info.EnvironmentVariables["NODE_NO_WARNINGS"] = "1"
  return [Diagnostics.Process]::Start($info)
}
function Invoke-MobileCommand([string]$action) {
  $child = Start-MobileCommand $action
  try {
    $out = $child.StandardOutput.ReadToEndAsync()
    $err = $child.StandardError.ReadToEndAsync()
    if (!$child.WaitForExit(8000)) { $child.Kill(); throw "设备操作超时。" }
    if ($child.ExitCode) { throw "设备操作失败，请检查本机配置。" }
    return $out.Result.Trim()
  } finally { $child.Dispose() }
}
function Get-CourierStatus {
  try {
    if (@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port) -notcontains $port) { return }
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2 -MaximumRedirection 0
    if ($health.service -eq "courier" -and $health.ok) { return $health }
  } catch {}
}
function Start-CourierService {
  if (Get-CourierStatus) { return }
  if (@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port) -contains $port) {
    throw "端口 $port 已被占用，未重复启动。"
  }
  Start-Process -FilePath "powershell.exe" -WindowStyle Hidden -WorkingDirectory $root -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $launcher + '"')
}
function Stop-CourierService {
  $watch = Get-CourierWatch
  if ($watch) {
    $health = Get-CourierStatus
    if (!$health -and $watch.state -eq "running") { throw "暂时无法核对任务状态，请稍后再试。" }
    if ($health -and ($health.busy -ne $false -or (Invoke-MobileCommand "tray-list" | ConvertFrom-Json).active -gt 0)) {
      throw "服务忙或仍有任务，请稍后重试。"
    }
    if (!(Stop-CourierWatch)) { throw "看护进程已退出，请刷新托盘菜单。" }
    return
  }
  # Never stop a process identified only by port, name, or a stale pid file.
  $record = Get-Content -LiteralPath "tmp\courier-service.json" -Raw | ConvertFrom-Json
  $ownerId = [int]$record.pid
  $proc = Get-Process -Id $ownerId
  try {
    $started = ([DateTimeOffset]$proc.StartTime).ToUnixTimeMilliseconds()
    $cmdline = (Get-CimInstance Win32_Process -Filter "ProcessId = $ownerId").CommandLine
    $entry = [regex]::Escape($root) + '\\(?:src\\index\.ts|dist\\index\.js)'
    if ($record.port -ne $port -or $proc.ProcessName -ne "node" -or [Math]::Abs($started - $record.started) -gt 3000 -or
        $cmdline -notmatch ('(?:^|[\s"])' + $entry + '(?:$|[\s"])') -or
        !(Get-NetTCPConnection -LocalPort $port -State Listen -OwningProcess $ownerId -ErrorAction SilentlyContinue)) {
      throw "无法核对本目录的服务进程，已取消。"
    }
    $health = Get-CourierStatus
    if (!$health -or $health.busy -ne $false -or (Invoke-MobileCommand "tray-list" | ConvertFrom-Json).active -gt 0) {
      throw "服务忙或仍有任务，请稍后重试。"
    }
    if ($proc.HasExited) { throw "服务已退出。" }
    $proc.Kill()
    if (!$proc.WaitForExit(5000)) { throw "等待退出超时。" }
  } finally { $proc.Dispose() }
}
function Show-Pairing {
  if (!(Get-CourierStatus)) { throw "请先启动 Courier 服务。" }
  $form = [Windows.Forms.Form]::new()
  $form.Text = "Courier · 添加手机"
  $form.ClientSize = [Drawing.Size]::new(400,470)
  $form.StartPosition = "CenterScreen"
  $form.MaximizeBox = $false
  $pic = [Windows.Forms.PictureBox]::new()
  $pic.SetBounds(20,4,360,360)
  $tip = [Windows.Forms.Label]::new()
  $tip.SetBounds(20,370,360,50)
  $tip.Text = "正在生成二维码…"
  $code = [Windows.Forms.TextBox]::new()
  $code.SetBounds(20,425,180,30)
  $code.MaxLength = 6
  $allow = [Windows.Forms.Button]::new()
  $allow.SetBounds(220,422,160,30)
  $allow.Text = "确认授权"
  $allow.Enabled = $code.Enabled = $false
  $form.Controls.AddRange(@($pic,$tip,$code,$allow))
  $timer = [Windows.Forms.Timer]::new()
  $timer.Interval = 150
  $pair = Start-MobileCommand "tray-pair"
  $errors = $pair.StandardError.ReadToEndAsync()
  $state = @{ line = $pair.StandardOutput.ReadLineAsync(); image = $null }
  $allow.Add_Click({
    if ($code.Text -notmatch '^[0-9]{6}$') { Show-Notice "请输入手机显示的六位数字。"; return }
    $allow.Enabled = $false
    try { $pair.StandardInput.WriteLine($code.Text) } catch { $form.Close() }
  })
  $timer.Add_Tick({
    if (!$state.line.IsCompleted) { return }
    try {
      $raw = $state.line.Result
      if (!$raw) {
        $timer.Stop()
        $tip.Text = if ($errors.IsCompleted -and $errors.Result -match "ZeroTier") { "请连接 ZeroTier 或配置中转后重试。" } else { "配对已过期或不可用，请关闭后重试。" }
        $pic.Image = $null
        $allow.Enabled = $false
        return
      }
      $eventData = $raw | ConvertFrom-Json
      if ($eventData.qr) {
        $state.image = [IO.MemoryStream]::new([Convert]::FromBase64String($eventData.qr))
        $pic.Image = [Drawing.Image]::FromStream($state.image)
        $tip.Text = "请用 Courier 扫码，三分钟内有效。请勿转发。"
      } elseif ($null -ne $eventData.device) {
        $tip.Text = "申请设备 $($eventData.device) ，请核对后输入手机上的六位确认码。"
        $allow.Enabled = $code.Enabled = $true
        [void]$code.Focus()
      } else {
        $timer.Stop()
        $form.Close()
        if ($eventData.approved) { Show-Notice "已授权。" } else { Show-Notice "未授权，确认码错误或配对已过期。" }
        return
      }
      $state.line = $pair.StandardOutput.ReadLineAsync()
    } catch { $timer.Stop(); $form.Close(); Show-Notice "无法读取配对信息。" }
  })
  try { $timer.Start(); [void]$form.ShowDialog() }
  finally {
    $timer.Dispose()
    $pair.StandardInput.Close()
    if (!$pair.WaitForExit(2000)) { $pair.Kill() }
    $pair.Dispose()
    if ($pic.Image) { $pic.Image.Dispose() }
    if ($state.image) { $state.image.Dispose() }
    $form.Dispose()
  }
}

function Update-DeviceMenu {
  $devices.DropDownItems.Clear()
  try {
    $list = (Invoke-MobileCommand "tray-list" | ConvertFrom-Json).devices
    foreach ($phone in $list) {
      $row = $devices.DropDownItems.Add(("$($phone.label) · $($phone.pin.Substring(0,8))").Replace("&","&&"))
      $review = $row.DropDownItems.Add("Cursor 逐条审批")
      $review.Checked = [bool]$phone.cursorReview
      $review.Tag = $phone
      $review.Add_Click({
        $device = $this.Tag
        $mode = if ($device.cursorReview) { "off" } else { "on" }
        $question = if ($device.cursorReview) { "关闭这台手机的 Cursor 逐条审批？" } else {
          "允许这台手机查看当前待审批的 Cursor 终端命令，并逐条选择仅允许一次或跳过？授权持续到关闭或重新配对。"
        }
        if (Confirm-Choice "$question`n$($device.label)`n$($device.pin)") {
          try { Show-Notice (Invoke-MobileCommand ("cursor-review " + $device.pin + " " + $mode + " " + $device.created)) }
          catch { Show-Notice $_.Exception.Message }
        }
      })
      [void]$row.DropDownItems.Add("-")
      $revoke = $row.DropDownItems.Add("撤销配对")
      $revoke.Tag = $phone
      $revoke.Add_Click({
        $device = $this.Tag
        if (Confirm-Choice "确认撤销 $($device.label)（$($device.pin.Substring(0,8))）的访问权限？") {
          try { Show-Notice (Invoke-MobileCommand ("revoke " + $device.pin)) } catch { Show-Notice $_.Exception.Message }
        }
      })
    }
    if (!$list) { $devices.DropDownItems.Add("暂无配对手机").Enabled = $false }
  } catch { $devices.DropDownItems.Add("无法读取设备").Enabled = $false }
}
function Update-CourierMenu {
  $health = Get-CourierStatus
  $watching = [bool](Get-CourierWatch)
  $status.Text = if (!$health -and $watching) { "看护中 · 等待服务启动" } elseif (!$health) { "服务未连接" } elseif ($health.busy) { "服务运行中 · 有任务" } else { "服务运行中 · 端口 $port" }
  $icon.Text = "Courier $version · $($status.Text)"
  $startItem.Enabled = !$health -and !$watching
  $restart.Enabled = $stopItem.Enabled = ($health -and $health.busy -eq $false) -or (!$health -and $watching)
  $pairItem.Enabled = [bool]$health
}
$mutex = [Threading.Mutex]::new($false,("Local\CourierTray-" + $root.ToLowerInvariant().Replace('\','_')))
$icon = [Windows.Forms.NotifyIcon]::new()
$menu = [Windows.Forms.ContextMenuStrip]::new()
try {
  $icon.Icon = [Drawing.SystemIcons]::Application
  $icon.ContextMenuStrip = $menu
  $status = $menu.Items.Add("Courier $version")
  $status.Enabled = $false
  $startItem = $menu.Items.Add("启动服务")
  $startItem.Add_Click({ try { Start-CourierService } catch { Show-Notice $_.Exception.Message } })
  $restart = $menu.Items.Add("重启服务")
  $restart.Add_Click({
    if (Confirm-Choice "重启本机 Courier？已连接的手机将短暂断开。") {
      try { Stop-CourierService; Start-CourierService } catch { Show-Notice $_.Exception.Message }
    }
  })
  $stopItem = $menu.Items.Add("停止服务")
  $stopItem.Add_Click({
    if (Confirm-Choice "停止本机 Courier？手机和 IM 将断开。") {
      try { Stop-CourierService } catch { Show-Notice $_.Exception.Message }
    }
  })
  [void]$menu.Items.Add("-")
  $pairItem = $menu.Items.Add("配对二维码")
  $pairItem.Add_Click({ try { Show-Pairing } catch { Show-Notice $_.Exception.Message } })
  $devices = $menu.Items.Add("管理配对设备")
  [void]$devices.DropDownItems.Add("正在读取…")
  $devices.Add_DropDownOpening({ Update-DeviceMenu })
  $logs = $menu.Items.Add("查看日志")
  $logs.Add_Click({
    $path = Join-Path $root "tmp\courier-autostart.log"
    if (Test-Path -LiteralPath $path) { Start-Process -FilePath notepad.exe -ArgumentList ('"' + $path + '"') -WindowStyle Normal }
    else { Show-Notice "尚未生成启动日志。" }
  })
  [void]$menu.Items.Add("-")
  $quit = $menu.Items.Add("仅退出托盘")
  $quit.Add_Click({ [Windows.Forms.Application]::ExitThread() })
  $menu.Add_Opening({ Update-CourierMenu })
  if ($SelfTest) {
    if (!(Test-Path -LiteralPath $launcher) -or $menu.Items.Count -ne 10) { throw "托盘初始化失败。" }
    Write-Output "Courier tray self-test OK"
    return
  }
  try { $acquired = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired = $true }
  if (!$acquired) { return }
  $icon.Text = "Courier $version"
  $icon.Visible = $true
  try { Start-CourierService } catch { Show-Notice $_.Exception.Message }
  [Windows.Forms.Application]::Run()
} finally {
  $icon.Visible = $false
  $icon.Dispose()
  $menu.Dispose()
  if ($acquired) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
