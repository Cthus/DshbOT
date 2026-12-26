@echo off
rem Opens a private SSH tunnel to the DshbOT cloud API. DSH runs locally; this
rem script no longer opens a remote DSH login URL. Optional args are passed to
rem Connect-DshbOT.ps1, e.g. -LocalPort 13080 -DshUrl http://127.0.0.1:14586
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Connect-DshbOT.ps1" %*
if errorlevel 1 pause
