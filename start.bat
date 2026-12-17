@echo off
setlocal
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  py -3 scripts\project.py launch
) else (
  python scripts\project.py launch
)
if errorlevel 1 (
  echo Startup failed. Check the output above and reports\ingestion-summary.json.
  pause
  exit /b 1
)
