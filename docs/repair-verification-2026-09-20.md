# 2026-09-20 修復、測試與部署交接

## 已完成

- 調查與歷史比對先獨立提交：`4c344d8`。
- 修復程式與目前版本的回歸測試提交：`9a25743`。
- 新增明確確認按鈕別名，以網址、可見標題及按鈕文字區分步驟；隱藏的前一步按鈕不再阻擋後續動作，相同語意狀態重新渲染不重複點擊。多個確認按鈕仍轉人工審核。
- 成功／失敗改為明確句子匹配，優先取 main 區域；一般說明中的 `unable to` 不再覆蓋成功證據。成功與失敗證據衝突時仍不宣告成功。
- Windows 啟動前檢查必要檔案及 Gmail 設定；Node 與 PowerShell 使用相同的 `CREDENTIAL_DIR`，支援程序環境與 `.env`。
- 缺檔／憑證不可讀時寫入 `logs/startup-status.json` 與 `[startup:FATAL]` 日誌，降低重試頻率。supervisor 重啟前也查缺檔，反覆退出會標示 degraded。
- 保留防毒設定，不新增排除，不重新執行 dead_letter / needs_review 工作。

## 備份與測試

- 部署前備份：`data/investigation-backups/repair-20260920-113120/`，含原程式、設定、憑證、登入狀態與 SQLite 線上備份；限制為目前使用者與 SYSTEM 存取，Git 忽略此目錄。
- SQLite 完整性為 `ok`，28 筆工作。
- `npm test` 通過：parser / sender+SQLite / AI 脫敏檢查，以及 17 項可靠性測試、27 項歷史與修復測試，共 44 個 node:test 案例。
- 最後一次模擬端到端耗時 550 ms；所有驗證網頁由 fixture 攔截，這不是 Gmail / Netflix 真實端到端結果。
- 對當時待推送的 4 筆 commit 每個檔案執行已設定憑證比對，未發現實際 IMAP 密碼、AI 金鑰或不該追蹤的 `.env`、`data/`、`logs/`。

## 尚未完成的部署與驗收

自動重啟指令遭執行環境安全政策拒絕，整段指令沒有執行。未改用其他方式規避；不能宣稱已完成正式重啟／載入全部新版。

拒絕後唯讀檢查：現有 watcher PID 14252，`ok=true`、`connected=true`、`activeJob=null`。佇列為 completed 25、dead_letter 1、needs_review 2；completed 含略過的通知信，不等於成功驗證數。`verifiedSamples=0`，尚無新版真實成功／5 秒驗收資料。

使用者下一步：儲存工作後登出再登入 Windows，讓既有登入啟動捷徑載入新版；然後回覆「已重新登入」。只再次雙擊啟動器可能因已有 supervisor 而退出，不代表完成換版。

重新登入後應檢查：

1. 只有一個 supervisor / watcher、健康端點掃描持續更新，startup-status 可達 ready。
2. 舊待審核工作沒有被自動重試，佇列與游標保留。
3. 由使用者在原装置觸發一封新的有效驗證信，核對實際成功頁面與收信至完成耗時。

防毒觸發的具體指令仍未定位。本修復不代表廠商已確認誤判，也不保證未來不再攔截或每次都在 5 秒內完成。本機狀態檔／日誌告警不能替代服務完全無法啟動時的外部監控。
