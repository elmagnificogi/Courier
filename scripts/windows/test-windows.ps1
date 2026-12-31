# Windows PowerShell 5.1 integration tests. Never touch the user's logon task,
# Startup folder, IDE session, mobile database or current service.
$ErrorActionPreference = "Stop"
$dir = Join-Path ([IO.Path]::GetTempPath()) ("courier-test-" + [Guid]::NewGuid())
[void][IO.Directory]::CreateDirectory($dir)
try {
  . (Join-Path $PSScriptRoot "autostart-common.ps1")
  $install = Join-Path $PSScriptRoot "install-autostart.ps1"
  foreach ($switches in @(@{},@{Tray=$true},@{BackgroundOnly=$true})) {
    $preview = & $install -Preview @switches
    $expected = if ($switches.BackgroundOnly) { "start-courier.ps1" } else { "courier-tray.ps1" }
    $action = $preview.Actions[0]
    if ($preview.Triggers.Count -ne 1 -or $action.Arguments -notmatch ' -STA ' -or
        (Get-CourierLoginMode $action.Execute $action.Arguments) -ne $expected) { throw "Logon mode" }
  }
  try { & $install -Preview -Tray -BackgroundOnly; throw "Conflict accepted" }
  catch { if ($_.Exception.Message -notmatch "Choose either") { throw } }
  $flag = Join-Path $dir "artifacts\windows\background-only"
  $oldFlag = Join-Path $dir "artifacts\windows\start-with-tray"
  [void][IO.Directory]::CreateDirectory((Split-Path $flag -Parent))
  [IO.File]::WriteAllText($oldFlag, "1")
  Set-CourierBackgroundOnly $true $dir
  if (!(Test-Path -LiteralPath $flag) -or (Test-Path -LiteralPath $oldFlag)) { throw "Background mode not saved" }
  Set-CourierBackgroundOnly $false $dir
  if (Test-Path -LiteralPath $flag) { throw "Default mode must not require a flag" }
  [IO.Directory]::Delete((Join-Path $dir "artifacts\windows"))
  [IO.Directory]::Delete((Join-Path $dir "artifacts"))
  $trayFile = Join-Path $PSScriptRoot "courier-tray.ps1"
  $testLink = Get-CourierStartupPath $dir
  if ((Split-Path $testLink -Leaf) -ne "Courier Tray.lnk") { throw "Unexpected startup link name" }
  $legacyLink = Join-Path $dir ("Courier " + [char]0x6258 + [char]0x76D8 + ".lnk")
  try {
    [IO.File]::WriteAllText($legacyLink, "")
    if ((Get-CourierStartupPath $dir) -ne $legacyLink) { throw "Existing startup link not recognized" }
  } finally { [IO.File]::Delete($legacyLink) }
  Set-CourierStartupLink $trayFile $dir
  if (!(Test-Path -LiteralPath $testLink)) { throw "Missing shortcut" }
  $startupLink = (New-Object -ComObject WScript.Shell).CreateShortcut($testLink)
  if ($startupLink.IconLocation -notmatch 'courier\.ico,\s*0$') { throw "Startup icon missing" }
  Set-CourierStartupLink -folder $dir
  if (Test-Path -LiteralPath $testLink) { throw "Stale shortcut" }
  $foreign = (New-Object -ComObject WScript.Shell).CreateShortcut($testLink)
  $foreign.TargetPath = Join-Path $env:WINDIR "notepad.exe"
  $foreign.Save()
  Set-CourierStartupLink -folder $dir
  if (!(Test-Path -LiteralPath $testLink)) { throw "Removed unrelated shortcut" }
  $framework = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"
  $refs = @("UIAutomationClient","UIAutomationTypes","WindowsBase") | ForEach-Object { "/reference:$framework\WPF\$_.dll" }
  & "$framework\csc.exe" /nologo /target:exe /platform:x64 /reference:System.Web.Extensions.dll @refs "/out:$dir\test.exe" "$PSScriptRoot\CursorWindow.cs"
  if ($LASTEXITCODE) { throw "Cursor UI Automation build failed" }
  # A stale tray can display the current service version and still keep its old menu.
  . (Join-Path $PSScriptRoot "tray-refresh.ps1")
  $folder = Join-Path $dir "scripts\windows"
  [void][IO.Directory]::CreateDirectory($folder)
  $menuFile = Join-Path $folder "courier-tray.ps1"
  $stateFile = Join-Path $folder "tray-state.ps1"
  $iconFile = Join-Path $folder "courier.ico"
  $marker = $null
  try {
    [IO.File]::WriteAllText($menuFile,"menu 1")
    [IO.File]::WriteAllText($stateFile,"state 1")
    [IO.File]::WriteAllText($iconFile,"icon 1")
    $marker = [Threading.Mutex]::new($false, (Get-CourierTrayMenuMarker $dir))
    if (!(Test-CourierTrayMenu $dir)) { throw "Matching tray not detected" }
    [IO.File]::WriteAllText($menuFile,"menu 2")
    if (Test-CourierTrayMenu $dir) { throw "Stale menu accepted" }
    [IO.File]::WriteAllText($menuFile,"menu 1")
    [IO.File]::WriteAllText($stateFile,"state 2")
    if (Test-CourierTrayMenu $dir) { throw "Stale tray state accepted" }
    [IO.File]::WriteAllText($stateFile,"state 1")
    [IO.File]::WriteAllText($iconFile,"icon 2")
    if (Test-CourierTrayMenu $dir) { throw "Stale tray icon accepted" }
  } finally {
    if ($marker) { $marker.Dispose() }
    [IO.File]::Delete($menuFile)
    [IO.File]::Delete($stateFile)
    [IO.File]::Delete($iconFile)
    [IO.Directory]::Delete($folder)
    [IO.Directory]::Delete((Join-Path $dir "scripts"))
  }
  & $trayFile -SelfTest
  Write-Output "Windows logon, shortcut migration, native helper, tray and idle actions passed"
} finally {
  foreach ($name in @("test.exe", (Split-Path (Get-CourierStartupPath $dir) -Leaf))) {
    $file = Join-Path $dir $name
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
  }
  [IO.Directory]::Delete($dir)
}
