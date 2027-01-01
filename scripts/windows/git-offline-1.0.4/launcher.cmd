@echo off
setlocal
chcp 65001 >nul
if "%~1"=="" (
    echo Drag the existing Courier Git folder onto this file.
    pause
    exit /b 2
)
set "node=node.exe"
if exist "%LOCALAPPDATA%\Courier\node-v24.24.0\node.exe" set "node=%LOCALAPPDATA%\Courier\node-v24.24.0\node.exe"
"%node%" "%~dp0upgrade.cjs" "%~f1" --__MODE__
set "result=%errorlevel%"
if not "%result%"=="0" echo Operation stopped.
pause
exit /b %result%
