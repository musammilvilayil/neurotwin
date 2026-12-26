@echo off
rem Installs everything NeuroTwin needs, then starts it. setup.ps1 explains the steps.
title NeuroTwin setup
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
if errorlevel 1 (
  echo.
  echo The setup did not finish. The reason is above. You can run setup.bat again.
  if not defined NO_PAUSE pause
  exit /b 1
)
