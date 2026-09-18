@echo off
REM Locate this project relative to the batch file.
REM Start the IMAP watcher with an automatic restart loop.
REM Restart the watcher after any exit.

cd /d "%~dp0"
if not exist logs mkdir logs

REM 解析 node：優先用 PATH 上的 node，找不到則退回預設安裝路徑
set "NODE=node"
where node >nul 2>&1
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
)

:loop
echo [%date% %time%] starting watcher (NODE=%NODE%) >> logs\bot-supervisor-2.log
"%NODE%" --use-system-ca src\imap-watch.js >> logs\bot-supervisor-2.log 2>&1
echo [%date% %time%] watcher exited, restarting in 10s >> logs\bot-supervisor-2.log
timeout /t 10 /nobreak >nul
goto loop
