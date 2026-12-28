@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
if exist "runtime\node.exe" set "PATH=%CD%\runtime;%PATH%"
node.exe -e "const [v,m]=process.versions.node.split('.').map(Number);process.exit(v>22||v===22&&m>=13?0:1)" 2>nul
if errorlevel 1 (
  echo 请安装 Node.js 22.13 或更新版本，或使用 Courier Windows 离线包。
  goto fail
)
if not exist "node_modules\tsx\dist\cli.mjs" (
  echo 正在安装 Courier 依赖…
  call npm.cmd ci --include=dev --no-audit --no-fund
  if errorlevel 1 goto fail
)
if exist "artifacts\mobile\relay.json" (
  echo 已有中转配置，将保留原线路并启动 Courier。
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "scripts\windows\start-courier.ps1"
) else (
  node.exe --disable-warning=ExperimentalWarning "scripts\windows\open-invite.cjs"
)
if errorlevel 1 goto fail
pause
exit /b 0
:fail
pause
exit /b 1
