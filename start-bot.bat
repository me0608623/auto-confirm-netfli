@echo off
REM Locate this project relative to the batch file.
REM Start the IMAP watcher with an automatic restart loop.
REM Restart the watcher after any exit.

cd /d "%~dp0"
if not exist logs mkdir logs
REM Each launcher owns its log; an old process must not lock out a new launch.
set "LOG=logs\supervisor-%RANDOM%-%RANDOM%.log"

REM Resolve Node from PATH or the standard installation directory.
set "NODE=node"
where node >nul 2>&1
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
)

:loop
echo [%date% %time%] starting supervisor (NODE=%NODE%) >> "%LOG%"
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0start-service.ps1" -NodePath "%NODE%" >> "%LOG%" 2>&1
if errorlevel 78 goto blocked
if not errorlevel 1 exit /b 0
echo [%date% %time%] supervisor exited, restarting in 3s >> "%LOG%"
powershell.exe -NoLogo -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 3"
goto loop

:blocked
echo [%date% %time%] FATAL startup blocked; check logs\startup-status.json. Retry in 60s; manual repair may be required. >> "%LOG%"
powershell.exe -NoLogo -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 60"
goto loop
