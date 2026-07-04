#!/usr/bin/env bash
# Linux 替代 start-bot.bat：自動重啟迴圈，log 寫到 logs/bot.log
# 用法：./start-bot.sh            （前景，Ctrl+C 停止）
#       nohup ./start-bot.sh &    （背景常駐）

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG="$SCRIPT_DIR/logs/bot.log"
mkdir -p "$SCRIPT_DIR/logs"

echo "[start-bot] 啟動 Netflix IMAP watcher（PID $$），log → $LOG"

while true; do
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] 啟動 node..." >> "$LOG"
    node --use-system-ca "$SCRIPT_DIR/src/imap-watch.js" >> "$LOG" 2>&1
    EXIT_CODE=$?
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] node 結束 exit=$EXIT_CODE，5s 後重啟..." >> "$LOG"
    sleep 5
done
