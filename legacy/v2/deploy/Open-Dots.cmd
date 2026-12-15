@echo off
powershell.exe -NoProfile -File "%~dp0Connect-Dots.ps1"
if errorlevel 1 pause
