# 一鍵安裝（在新電腦上執行一次）
#   1. 檢查 Node.js
#   2. npm install
#   3. 安裝 Playwright Chromium
#   4. 在「啟動」資料夾建立開機自動啟動捷徑（指向本專案的 start-hidden.vbs）
#   5. 註冊「NetflixBotHealthcheck」排程任務（每 10 分鐘跑 healthcheck.ps1，三層保險第三層）
#
# 用法（在專案資料夾按右鍵「以 PowerShell 執行」，或）：
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1
#
# 注意：本腳本不處理登入。安裝後請依 CLAUDE.md 確認 .env，並執行 npm run netflix-login。

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root
Write-Host "專案資料夾：$root" -ForegroundColor Cyan

# 1. 檢查 Node.js
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host "找不到 Node.js。請先安裝（winget install OpenJS.NodeJS.LTS）後重開終端機再執行本腳本。" -ForegroundColor Red
  exit 1
}
Write-Host ("Node.js: " + (node --version)) -ForegroundColor Green

# 2. 安裝依賴
Write-Host "`n[1/4] npm install ..." -ForegroundColor Cyan
npm install

# 3. 安裝 Playwright Chromium
Write-Host "`n[2/4] 安裝 Playwright Chromium ..." -ForegroundColor Cyan
npx playwright install chromium

# 4. 建立開機自動啟動捷徑
Write-Host "`n[3/4] 建立開機自動啟動 ..." -ForegroundColor Cyan
$startup = [Environment]::GetFolderPath('Startup')
$lnkPath = Join-Path $startup 'NetflixHouseholdBot.lnk'
$target  = Join-Path $root 'start-hidden.vbs'
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnkPath)
$sc.TargetPath = 'wscript.exe'
$sc.Arguments  = '"' + $target + '"'
$sc.WorkingDirectory = $root
$sc.Description = 'Netflix Household / Travel-OTP IMAP watcher'
$sc.Save()
Write-Host "已建立開機捷徑：$lnkPath" -ForegroundColor Green

# 5. 註冊健康檢查排程任務（每 10 分鐘；僅使用者登入時執行，重登需要桌面 session）
Write-Host "`n[4/4] 註冊健康檢查排程任務 ..." -ForegroundColor Cyan
$hcVbs = Join-Path $root 'healthcheck-hidden.vbs'
$action  = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $hcVbs + '"') -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 10)
Register-ScheduledTask -TaskName 'NetflixBotHealthcheck' -Action $action -Trigger $trigger `
  -Description 'Netflix bot 健康檢查：watcher 掛掉自動拉起、session 過舊主動重登（healthcheck.ps1）' -Force | Out-Null
Write-Host "已註冊排程任務：NetflixBotHealthcheck（每 10 分鐘）" -ForegroundColor Green

Write-Host "`n=== 安裝完成 ===" -ForegroundColor Green
Write-Host "後續步驟（見 CLAUDE.md）：" -ForegroundColor Yellow
Write-Host "  1. 確認 .env 內的 IMAP_USER / IMAP_APP_PASSWORD 正確（同一個 Gmail/Netflix 使用者）"
Write-Host "  2. 執行一次登入：  npm run netflix-login"
Write-Host "  3. 啟動：  npm run imap   （或雙擊 start-hidden.vbs，或重新登入 Windows 由開機捷徑啟動）"
Write-Host "`n注意：本機若裝 Kaspersky 等會攔截 TLS 的防毒，npm scripts 已內建 --use-system-ca 處理。" -ForegroundColor DarkGray
