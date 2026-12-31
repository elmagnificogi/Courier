@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\update-offline.ps1" -EnableCursorHooks
if errorlevel 1 echo Update did not finish. See details above.
pause
