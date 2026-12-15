@echo off
powershell.exe -NoProfile -File "%~dp0Connect-DshbOT.ps1"
if errorlevel 1 pause
