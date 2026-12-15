@echo off
setlocal
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  py -3 scripts\project.py ingest
) else (
  python scripts\project.py ingest
)
if errorlevel 1 (
  echo Ingestion needs attention. Read reports\ingestion-summary.json and the output above.
  pause
  exit /b 1
)
echo Open the local URL shown below in your browser. Press Ctrl+C to stop.
call npm.cmd run dev
