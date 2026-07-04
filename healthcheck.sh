#!/usr/bin/env bash
# Netflix Bot 健康檢查 — 每 10 分鐘由 cron 執行
# 如果 bot 掛了或 session 過期沒被自動重登修復，強制重啟
set -euo pipefail

SERVICE="netflix-bot.service"
LOG="/home/aa/auto-confirm-netfli/logs/healthcheck.log"
STATE_FILE="/home/aa/auto-confirm-netfli/data/netflix-state.json"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG"; }

# 1. 確保 Xvfb 在跑（DISPLAY=:99）
if ! pgrep -x Xvfb >/dev/null 2>&1; then
    log "⚠ Xvfb 未運行，嘗試重啟..."
    systemctl --user restart xvfb.service 2>/dev/null || true
    sleep 2
fi

# 2. 確保 netflix-bot service 在跑
if ! systemctl --user is-active --quiet "$SERVICE"; then
    log "⚠ $SERVICE 未運行，重啟中..."
    systemctl --user restart "$SERVICE"
    sleep 5
    log "✅ $SERVICE 已重啟"
    exit 0
fi

# 3. 檢查 session state 是否太舊（超過 24 小時未更新 → 可能已過期）
if [ -f "$STATE_FILE" ]; then
    STATE_AGE=$(( $(date +%s) - $(stat -c %Y "$STATE_FILE") ))
    STATE_AGE_HOURS=$(( STATE_AGE / 3600 ))
    
    if [ $STATE_AGE_HOURS -ge 24 ]; then
        log "⚠ Netflix session 已 ${STATE_AGE_HOURS} 小時未更新，主動觸發重登..."
        cd /home/aa/auto-confirm-netfli
        export DISPLAY=:99
        if DISPLAY=:99 node --use-system-ca src/netflix-login-auto.js >> "$LOG" 2>&1; then
            log "✅ 主動重登成功"
            systemctl --user restart "$SERVICE"
            log "✅ $SERVICE 已重啟（載入新 session）"
        else
            log "❌ 主動重登失敗，下次健康檢查會再試"
        fi
    else
        log "✅ 一切正常（session ${STATE_AGE_HOURS}h old, bot active）"
    fi
else
    log "⚠ session file 不存在，觸發重登..."
    cd /home/aa/auto-confirm-netfli
    export DISPLAY=:99
    if DISPLAY=:99 node --use-system-ca src/netflix-login-auto.js >> "$LOG" 2>&1; then
        log "✅ 重登成功"
        systemctl --user restart "$SERVICE"
    else
        log "❌ 重登失敗"
    fi
fi
