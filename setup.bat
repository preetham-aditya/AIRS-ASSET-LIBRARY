@echo off
setlocal
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  py -3 scripts\project.py setup
) else (
  python scripts\project.py setup
)
if errorlevel 1 (
  echo Setup failed. Read the error above before continuing.
  pause
  exit /b 1
)
echo Setup complete. Run start.bat to open the library.
pause
