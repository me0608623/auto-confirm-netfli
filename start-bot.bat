@echo off
REM 可攜版：用 %~dp0 自動定位本專案資料夾，不寫死路徑。
REM 開機/登入時啟動 IMAP IDLE watcher，含自動重啟迴圈，輸出寫入 logs\bot.log。
REM 認證失敗時 imap-watch.js 會以 exit code 1 結束，這裡會持續重試（請改正 .env 後重登入）。

cd /d "%~dp0"
if not exist logs mkdir logs

REM 解析 node：優先用 PATH 上的 node，找不到則退回預設安裝路徑
set "NODE=node"
where node >nul 2>&1
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
)

:loop
echo [%date% %time%] starting watcher (NODE=%NODE%) >> logs\bot.log
"%NODE%" --use-system-ca src\imap-watch.js >> logs\bot.log 2>&1
echo [%date% %time%] watcher exited, restarting in 10s >> logs\bot.log
timeout /t 10 /nobreak >nul
goto loop
