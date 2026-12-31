param([switch]$SelfTest, [switch]$TrayOnly)
$ErrorActionPreference = "Stop"
# A scheduled task in session 0 has no notification area. Don't keep an
# invisible companion running there or claim a desktop user's tray.
if ($TrayOnly -and (-not [Environment]::UserInteractive -or (Get-Process -Id $PID).SessionId -eq 0)) { return }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
if (!$SelfTest -and !$TrayOnly) {
  . (Join-Path $PSScriptRoot "autostart-common.ps1")
  $installedTray = Get-CourierDesktopScript $root "courier-tray.ps1"
  if ($installedTray) { & $installedTray; return }
}
Set-Location -LiteralPath $root
. (Join-Path $PSScriptRoot "watch-control.ps1")
. (Join-Path $PSScriptRoot "tray-state.ps1")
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
function Start-TrayCommand([string]$action) {
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $node
  $info.WorkingDirectory = $root
  if ($action -ceq "update") {
    $info.Arguments = "scripts/windows/tray-update.cjs"
    $info.EnvironmentVariables["COURIER_LOG_FILE"] = Join-Path $root "tmp\courier-autostart.log"
    $github = [uri]"https://github.com/"
    $proxy = [Net.WebRequest]::DefaultWebProxy
    if ($proxy -and !$proxy.IsBypassed($github)) {
      $address = $proxy.GetProxy($github)
      if ($address.Scheme -in "http","https" -and !$address.UserInfo) {
        $info.EnvironmentVariables["COURIER_TRAY_PROXY"] = $address.AbsoluteUri
      }
    }
  } else {
    if ($action -cnotmatch '^(tray-list|tray-pair|revoke [a-f0-9]{64}|(?:cursor|codex)-review [a-f0-9]{64} (on|off) [0-9]{1,16})$') { throw "设备操作无效。" }
    if (!(Test-Path -LiteralPath (Join-Path $root ".git")) -and (Test-Path -LiteralPath (Join-Path $root "dist\mobile\cli.js"))) {
      $info.Arguments = "dist/mobile/cli.js " + $action
    } else {
      $info.Arguments = "--import tsx src/mobile/cli.ts " + $action
    }
  }
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
  $info.StandardOutputEncoding = $info.StandardErrorEncoding = [Text.Encoding]::UTF8
  $info.EnvironmentVariables["DOTENV_CONFIG_QUIET"] = "true"
  $info.EnvironmentVariables["NODE_NO_WARNINGS"] = "1"
  return [Diagnostics.Process]::Start($info)
}
function Invoke-MobileCommand([string]$action) {
  $child = Start-TrayCommand $action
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
  Start-Process -FilePath "powershell.exe" -WindowStyle Hidden -WorkingDirectory $root -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $launcher + '" -ServiceOnly')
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
function Show-ServiceUpdate([string]$approvedToken = "") {
  $worker = Start-TrayCommand "update"
  $errors = $worker.StandardError.ReadToEndAsync()
  $state = @{ line = $worker.StandardOutput.ReadLineAsync(); stopped = $false; installing = $false; token = ""; defer = $false }
  $form = [Windows.Forms.Form]::new()
  $form.Text = "Courier · 更新服务"
  $form.ClientSize = [Drawing.Size]::new(450,165)
  $form.StartPosition = "CenterScreen"
  $form.FormBorderStyle = "FixedDialog"
  $form.MaximizeBox = $form.MinimizeBox = $false
  $tip = [Windows.Forms.Label]::new()
  $tip.SetBounds(18,18,414,86)
  $tip.Text = "当前版本 v$version，正在检查更新…"
  $install = [Windows.Forms.Button]::new()
  $install.SetBounds(202,115,130,32)
  $install.Text = "更新并重启"
  $install.Visible = $false
  $close = [Windows.Forms.Button]::new()
  $close.SetBounds(342,115,90,32)
  $close.Text = "关闭"
  $close.DialogResult = "Cancel"
  $form.CancelButton = $close
  $form.Controls.AddRange(@($tip,$install,$close))
  $timer = [Windows.Forms.Timer]::new()
  $timer.Interval = 160
  $form.Add_FormClosing({ param($sender,$eventArgs) $eventArgs.Cancel = $state.installing })
  $finish = {
    param($text)
    $timer.Stop()
    $state.installing = $false
    $close.Enabled = $true
    $install.Visible = $false
    $tip.Text = $text
    $worker.StandardInput.Close()
    if ($state.stopped) {
      try {
        Start-CourierService
        $tip.Text += " 正在重新启动服务。"
      } catch { $tip.Text += " 请检查启动日志。" }
    }
  }
  $install.Add_Click({
    try {
      $health = Get-CourierStatus
      if (!$health) { throw "请先启动本机 Courier 服务再更新。" }
      if ($state.defer -or $health.busy -ne $false) {
        if (!$state.token) { throw "无法核对目标版本，请重新检查。" }
        if (!$state.defer -and !$approvedToken -and !(Confirm-Choice "服务正在使用，改为空闲后更新？")) { return }
        Set-IdleAction "update" $state.token
        & $finish "已安排空闲后更新。可在托盘菜单取消，退出托盘后自动取消。"
        return
      }
      $install.Visible = $false
      $worker.StandardInput.WriteLine("prepare")
    } catch { & $finish $_.Exception.Message }
  })
  $timer.Add_Tick({
    if (!$state.line.IsCompleted) { return }
    try {
      $raw = $state.line.Result
      if (!$raw) { throw "更新程序已退出，请检查启动日志。" }
      $eventData = $raw | ConvertFrom-Json
      $tip.Text = $eventData.text
      switch ($eventData.type) {
        "confirm" {
          $tip.Text += [Environment]::NewLine + "确认更新后会短暂断开手机和 IM 连接。"
          $state.token = [string]$eventData.token
          $state.defer = [bool]$tray.health.busy
          if ($state.defer) { $install.Text = "空闲后更新" }
          $install.Visible = $true
          if ($approvedToken) {
            if ($state.token -cne $approvedToken) { & $finish "目标版本已变化，已取消预约。请重新检查更新。"; return }
            $install.PerformClick()
          }
        }
        "progress" {}
        "prepared" {
          $state.installing = $true
          $close.Enabled = $false
          $tip.Refresh()
          if (!(Get-CourierStatus)) { throw "服务已断开，已取消更新。" }
          Stop-CourierService
          $state.stopped = $true
          $worker.StandardInput.WriteLine("install")
        }
        "updated" {
          $state.stopped = $false
          Update-CourierVersion (Get-CourierStatus)
          $icon.Text = "Courier $version"
          & $finish $eventData.text
          return
        }
        "recovery" { $state.stopped = $false; & $finish $eventData.text; return }
        default { & $finish $eventData.text; return }
      }
      $state.line = $worker.StandardOutput.ReadLineAsync()
    } catch { & $finish $_.Exception.Message }
  })
  try {
    $menu.Enabled = $false
    $timer.Start()
    [void]$form.ShowDialog()
  } finally {
    $menu.Enabled = $true
    $timer.Dispose()
    $worker.StandardInput.Close()
    $worker.Dispose()
    $form.Dispose()
  }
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
  $pair = Start-TrayCommand "tray-pair"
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

function Set-DeviceRows($list, [switch]$failed) {
  $devices.DropDownItems.Clear()
  if ($failed) {
    $tray.deviceList = $null
    $devices.DropDownItems.Add("无法读取设备，请重新打开菜单").Enabled = $false
    return
  }
  try {
    foreach ($phone in $list) {
      $row = $devices.DropDownItems.Add(("$($phone.label) · $($phone.pin.Substring(0,8))").Replace("&","&&"))
      foreach ($ide in "Cursor","Codex") {
        $review = $row.DropDownItems.Add("$ide 逐条审批")
        $review.Checked = [bool]$phone.($ide + "Review")
        $review.Tag = @{ device=$phone; ide=$ide }
        $review.Add_Click({
          $device = $this.Tag.device
          $name = $this.Tag.ide
          $mode = if ($this.Checked) { "off" } else { "on" }
          $question = if ($this.Checked) { "关闭这台手机的 $name 逐条审批？" } else {
            "允许这台手机查看 $name 当前待审批的终端命令，并逐条选择仅允许一次或跳过？授权持续到关闭或重新配对。"
          }
          if (Confirm-Choice "$question`n$($device.label)`n$($device.pin)") {
            try { Show-Notice (Invoke-MobileCommand ($name.ToLowerInvariant() + "-review " + $device.pin + " " + $mode + " " + $device.created)) }
            catch { Show-Notice $_.Exception.Message }
            Start-DeviceRead
          }
        })
      }
      [void]$row.DropDownItems.Add("-")
      $revoke = $row.DropDownItems.Add("撤销配对")
      $revoke.Tag = $phone
      $revoke.Add_Click({
        $device = $this.Tag
        if (Confirm-Choice "确认撤销 $($device.label)（$($device.pin.Substring(0,8))）的访问权限？") {
          try { Show-Notice (Invoke-MobileCommand ("revoke " + $device.pin)); Start-DeviceRead } catch { Show-Notice $_.Exception.Message }
        }
      })
    }
    if (!$list) { $devices.DropDownItems.Add("暂无配对手机").Enabled = $false }
  } catch { $devices.DropDownItems.Add("无法读取设备").Enabled = $false }
}
function Update-CourierMenu {
  $health = $tray.health
  $watching = $tray.watching
  $status.Text = if (!$health -and $watching) { "看护中 · 等待服务启动" } elseif (!$health) { "服务未连接" } elseif ($health.busy) { "服务运行中 · 有任务" } else { "服务运行中 · 端口 $port" }
  if ($tray.loading) { $status.Text = "正在连接服务…" }
  $kind = if ($tray.loading) { "starting" } elseif (!$health) { "offline" } elseif ($health.busy) { "busy" } else { "running" }
  if ($tray.kind -ne $kind) { $icon.Icon = $tray.icons[$kind]; $tray.kind = $kind }
  $status.Text = "Courier v$version · $($status.Text)"
  $icon.Text = $status.Text
  $startItem.Enabled = !$tray.loading -and !$health -and !$watching
  $restart.Enabled = $stopItem.Enabled = !$tray.pending -and (($health -and $health.busy -eq $false) -or (!$health -and $watching))
  $updateItem.Enabled = !$tray.pending
  $deferred.Visible = [bool]$tray.pending -or [bool]$health.busy
  $deferred.Text = if (!$tray.pending) { "空闲后重启服务" } elseif ($tray.pending.action -eq "update") { "取消空闲后更新" } else { "取消空闲后重启" }
  $pairItem.Enabled = [bool]$health
}
$mutex = [Threading.Mutex]::new($false,("Local\CourierTray-" + $root.ToLowerInvariant().Replace('\','_')))
$icon = [Windows.Forms.NotifyIcon]::new()
$menu = [Windows.Forms.ContextMenuStrip]::new()
try {
  $tray = New-TrayState
  $pulse = [Windows.Forms.Timer]::new()
  $pulse.Interval = 300
  $pulse.Add_Tick({ Update-TrayState })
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
  $updateItem = $menu.Items.Add("更新服务")
  $updateItem.Add_Click({ try { Show-ServiceUpdate } catch { Show-Notice $_.Exception.Message } })
  $deferred = $menu.Items.Add("空闲后重启服务")
  $deferred.Add_Click({
    if ($tray.pending) { Set-IdleAction ""; return }
    if (Confirm-Choice "当前任务结束后自动重启服务？退出托盘会取消预约。") { Set-IdleAction "restart" }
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
  $devices.Add_DropDownOpening({ Start-DeviceRead })
  $logs = $menu.Items.Add("查看日志")
  foreach ($log in @(
    @{title="服务与同步日志"; file="courier-autostart.log"},
    @{title="看护与重启日志"; file="courier-watch.log"}
  )) {
    $item = $logs.DropDownItems.Add($log.title)
    $item.Tag = Join-Path $root ("tmp\" + $log.file)
    $item.Add_Click({
      $path = $this.Tag
      if (Test-Path -LiteralPath $path -PathType Leaf) {
        Start-Process -FilePath notepad.exe -ArgumentList ('"' + $path + '"') -WindowStyle Normal
      } else { Show-Notice "尚未生成这份日志。" }
    })
  }
  [void]$menu.Items.Add("-")
  $quit = $menu.Items.Add("仅退出托盘")
  $quit.Add_Click({ [Windows.Forms.Application]::ExitThread() })
  $menu.Add_Opening({ Update-CourierMenu; $tray.nextCheck = 0 })
  Update-CourierMenu
  if ($SelfTest) {
    if (!(Test-Path -LiteralPath $launcher) -or !(Test-Path -LiteralPath "scripts\windows\tray-update.cjs") -or
        $menu.Items.Count -ne 12 -or $updateItem.Text -ne "更新服务") { throw "托盘初始化失败。" }
    & {
      # Only the test scope sees these service doubles.
      $test = @{ restart=0; update=0; reads=0 }
      function Get-CourierWatch { return $null }
      function Get-CourierStatus { return @{ busy=$false } }
      function Stop-CourierService { $test.restart++ }
      function Start-CourierService {}
      function Show-ServiceUpdate($token) { if ($token -ne "example") { throw "wrong target" }; $test.update++ }
      $idle = @{ busy=$false }
      if ($logs.DropDownItems.Count -ne 2 -or $logs.DropDownItems[1].Tag -ne (Join-Path $root "tmp\courier-watch.log")) { throw "log menu" }
      Receive-TrayHealth @{busy=$false;version="12.34.56"}
      if ($icon.Text -notlike "Courier v12.34.56 *" -or $status.Text -ne $icon.Text) { throw "live version" }
      Receive-TrayHealth @{busy=$false;version="1.0.0"}
      if ($icon.Text -notlike "Courier v1.0.0 *") { throw "rollback version" }
      Receive-TrayHealth @{busy=$true}
      if ($version -ne (Get-Content -LiteralPath "package.json" -Encoding UTF8 -Raw | ConvertFrom-Json).version) { throw "legacy version" }
      if ($tray.kind -ne "busy" -or !$deferred.Available -or $restart.Enabled) { throw "busy menu" }
      Set-IdleAction "restart"
      Receive-TrayHealth $idle
      Receive-TrayHealth $null
      Receive-TrayHealth $idle
      if ($test.restart) { throw "premature restart" }
      Receive-TrayHealth $idle
      Receive-TrayHealth $idle
      if ($test.restart -ne 1 -or $tray.pending) { throw "restart count" }
      Set-IdleAction "update" "example"
      Set-IdleAction ""
      Receive-TrayHealth $idle
      Receive-TrayHealth $idle
      if ($test.update) { throw "cancel failed" }
      Set-IdleAction "update" "example"
      Receive-TrayHealth $idle
      Receive-TrayHealth $idle
      if ($test.update -ne 1 -or $tray.pending) { throw "update count" }
      Set-DeviceRows -list @(@{label="test";pin=("a"*64);created=1;cursorReview=$true;codexReview=$false})
      if ($devices.DropDownItems[0].DropDownItems.Count -ne 4) { throw "device menu" }
    }
    Write-Output "Courier tray self-test OK"
    return
  }
  try { $acquired = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired = $true }
  if (!$acquired) { return }
  $icon.Text = "Courier $version"
  $icon.Visible = $true
  $pulse.Start()
  if (!$TrayOnly) { try { Start-CourierService } catch { Show-Notice $_.Exception.Message } }
  [Windows.Forms.Application]::Run()
} finally {
  if ($pulse) { $pulse.Dispose() }
  $icon.Visible = $false
  $icon.Dispose()
  $menu.Dispose()
  if ($tray) { Close-TrayState }
  if ($acquired) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
