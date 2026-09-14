# Netflix Bot 健康檢查（Windows）— 由工作排程器每 10 分鐘執行（setup.ps1 會自動註冊）
# 對應 Linux 版 healthcheck.sh：watcher 掛了就拉起來；session 太舊就主動重登。
# 手動執行：powershell -ExecutionPolicy Bypass -File .\healthcheck.ps1

$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$logDir = Join-Path $root 'logs'
$log = Join-Path $logDir 'healthcheck.log'
$stateFile = Join-Path $root 'data\netflix-state.json'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }

function Write-Log($msg) {
  ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg) | Add-Content -Path $log
}

# watcher = 命令列含 imap-watch.js 的 node 程序
function Get-WatcherProcess {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'imap-watch\.js' }
}

# 1. watcher 沒在跑 → 用 start-hidden.vbs 重新啟動（背景無視窗，帶自動重啟迴圈）
if (-not (Get-WatcherProcess)) {
  Write-Log '⚠ watcher 未運行，重新啟動...'
  Start-Process -FilePath 'wscript.exe' `
    -ArgumentList ('"' + (Join-Path $root 'start-hidden.vbs') + '"') `
    -WorkingDirectory $root
  Write-Log '✅ 已透過 start-hidden.vbs 重新啟動'
  exit 0
}

# 2. session state 超過 24 小時未更新（或不存在）→ 主動重登，成功後重啟 watcher
$needRelogin = $false
if (-not (Test-Path $stateFile)) {
  Write-Log '⚠ session file 不存在，觸發重登...'
  $needRelogin = $true
} else {
  $ageHours = ((Get-Date) - (Get-Item $stateFile).LastWriteTime).TotalHours
  if ($ageHours -ge 24) {
    Write-Log ("⚠ Netflix session 已 {0:N0} 小時未更新，主動觸發重登..." -f $ageHours)
    $needRelogin = $true
  } else {
    Write-Log ("✅ 一切正常（session {0:N0}h old, watcher active）" -f $ageHours)
  }
}

if ($needRelogin) {
  Set-Location $root
  # 有頭模式需要桌面 session；排程任務設定為「僅使用者登入時執行」，符合此前提
  & node --use-system-ca src\netflix-login-auto.js *>> $log
  if ($LASTEXITCODE -eq 0) {
    Write-Log '✅ 主動重登成功，重啟 watcher（載入新 session）'
    # 只殺 watcher 的 node；start-bot.bat 的自動重啟迴圈會在 10 秒內把它帶回來
    Get-WatcherProcess | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  } else {
    Write-Log '❌ 主動重登失敗，下次健康檢查會再試'
  }
}
