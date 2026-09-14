# Gmail 事件觸發 → Netflix Household 自動確認

當 Gmail 收到新信時自動觸發（**事件觸發，無定時 polling**）：取信 HTML → 解析 Netflix Household 更新信中的候選 `<a href>` → 以 Playwright 開啟並自動點擊確認按鈕。

支援兩種觸發模式：

| 模式 | 路徑 | 前置設定 | 維護 |
|---|---|---|---|
| **🟢 IMAP IDLE（推薦）** | Gmail IMAP 伺服器直連本機常駐腳本 | 應用程式密碼（約 3 分鐘） | 無，斷線自動重連 |
| Pub/Sub push（替代） | Gmail API `users.watch` → Pub/Sub → ngrok → 本機 webhook | GCP 專案/OAuth/topic/subscription/ngrok（約 30 分鐘） | watch 每 7 天續期、ngrok 常駐 |

---

## 🪟 Windows 部署（正式方式）

完全本機、零雲端設定。Gmail IMAP 直連本機常駐 watcher（預設 `WATCH_MODE=poll` 短連線輪詢，最穩；乾淨環境可改 `idle` 近即時）。

### 前置需求

- Windows 10/11，**該機器需保持登入桌面 session**（自動重登走有頭瀏覽器；排程任務設「僅使用者登入時執行」）
- Node.js **20.6+**（`--use-system-ca` 旗標需要）：`winget install OpenJS.NodeJS.LTS`，裝完**重開終端機**
- 一組 Gmail（開兩步驟驗證）+ 同一使用者的 Netflix 帳號

### 部署步驟（依序）

1. **取得專案**：`git clone` 或解壓到任意資料夾（腳本用 `%~dp0` / `$PSScriptRoot` 自動定位，路徑不限）。

2. **一鍵安裝**（在專案資料夾）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\setup.ps1
   ```
   自動完成 4 件事：`npm install` → `npx playwright install chromium` → 「啟動」資料夾建立開機自啟捷徑 `NetflixHouseholdBot.lnk` → 註冊 `NetflixBotHealthcheck` 排程任務（每 10 分鐘健康檢查）。

3. **建立 `.env`**（機密不在 git 裡，clone 後必須自建）：
   ```powershell
   copy .env.example .env
   ```
   ```ini
   IMAP_USER=you@gmail.com
   IMAP_APP_PASSWORD=xxxx xxxx xxxx xxxx   # 16 碼「應用程式密碼」，非登入密碼
   HEADLESS=true
   ```
   應用程式密碼：<https://myaccount.google.com/apppasswords>（需先開兩步驟驗證）。

4. **登入 Netflix（只需一次）**：
   ```powershell
   npm run netflix-login
   ```
   開瀏覽器**手動登入** Netflix，偵測到進入 `/browse` 自動存 `data/netflix-state.json`。
   > 為何需要：household 確認連結要求瀏覽器已登入，否則被導向登入頁。
   > 之後 session 過期不用管：watcher 內建 email 登入碼**自動重登**（`AUTO_RELOGIN`，預設開）。

5. **驗證**：
   ```powershell
   npm test                                   # parser / token 遮蔽煙霧測試
   node --use-system-ca test\verify-login.js  # Netflix 登入狀態是否有效
   npm run imap                               # 前景試跑，看到「輪詢模式」或「IDLE 監聽中」即成功
   ```
   確認 OK 後 Ctrl+C 結束前景試跑；日後由開機捷徑背景啟動（或雙擊 `start-hidden.vbs` 立即背景啟動）。

### 三層保險（部署完成後自動生效）

| 層 | 機制 | 對應檔案 |
|---|---|---|
| 1 | Netflix session 過期 → watcher 內建 email 登入碼自動重登 | `src/netflix-login-auto.js`（`AUTO_RELOGIN=true`） |
| 2 | 開機自啟 + 程序掛掉自動重啟（10 秒迴圈） | 啟動捷徑 → `start-hidden.vbs` → `start-bot.bat` |
| 3 | 每 10 分鐘健康檢查：watcher 死了拉起、session ≥24h 主動重登 | 排程任務 `NetflixBotHealthcheck` → `healthcheck.ps1`（記錄在 `logs\healthcheck.log`） |

### ⚠️ Windows 注意事項

- **Kaspersky 等防毒攔截 TLS**：會以自簽憑證攔截 Node 對外連線（`self-signed certificate in certificate chain`）。所有 npm scripts 與 `start-bot.bat` 已內建 `--use-system-ca`（改用 Windows 憑證庫）；**手動跑 `node src\...` 時務必自己帶這個旗標**。
- **Kaspersky 掃描長連線會殺 IMAP IDLE**：反覆 `Socket timeout`。因此預設 `WATCH_MODE=poll`（短連線輪詢，每 12 秒）。要近即時可在 Kaspersky 把 `node.exe` 設為信任應用程式（不掃網路流量）或排除 `imap.gmail.com`/`smtp.gmail.com` 後改 `WATCH_MODE=idle`（詳見 CLAUDE.md「環境地雷」）。
- **同一信箱只能跑一個 watcher**：兩個程序會互搶 Gmail 連線、互寫 `data\state.json`，造成偵測延遲數小時。健康檢查已確保單實例，不要再手動多開。
- **機密不進 git**：`.env` 與 `data\`（Netflix session）被 `.gitignore` 排除；換機遷移請走安全管道傳輸，外洩時撤銷應用程式密碼、改 Netflix 密碼。
- **改 `src\*.js` 或 `.env` 後必須重啟 watcher** 才生效（工作管理員結束 `node.exe`，bat 迴圈 10 秒內自動重啟）。
- **PowerShell 腳本編碼**：`setup.ps1` / `healthcheck.ps1` 為 UTF-8 **with BOM**（Windows PowerShell 5.1 中文相容）；編輯時請保留 BOM。
- **完整停止**：先 `Unregister-ScheduledTask -TaskName NetflixBotHealthcheck -Confirm:$false`、刪「啟動」資料夾的 `NetflixHouseholdBot.lnk`，再結束 `node.exe`——只殺程序會被健康檢查拉回來。

看到以下訊息即全自動運作中（poll 模式）：

```
[imap] 短連線輪詢模式，每 12s 檢查一次 (you@gmail.com)
```

### 測試

從另一個信箱寄一封信給自己，數秒內應出現：

```
[imap] 收到新信事件: 123 -> 124
[imap] 新信 imap:...:456 from="..." subject="..."
```

收到真實 Netflix Household 信時，會列出候選連結（token 已遮蔽）；恰好 1 個候選 → Playwright 自動開啟並點擊確認按鈕；不是 1 個 → 停止不點擊。

### 兩種狀況與通知信

| 狀況 | 觸發信 | 動作 | 回報 |
|---|---|---|---|
| **一** household-confirm | 「更新主要位置 / 同戶裝置」 | 多步驟點「確認更新」（含跳轉頁，最多 4 步） | 完成後回寄自己一封通知信，標題「自動腳本已經協助更新同戶裝置確認」（登入過期/找不到按鈕會用不同標題） |
| **二** travel-otp | 「取得存取碼 / 暫時存取碼」 | 開連結讀取頁面 OTP 代碼 | 以**代碼為標題**回寄自己 |

兩種狀況共用同一條 IMAP IDLE 觸發鏈路；皆需先 `npm run netflix-login` 取得登入狀態。

### 擬真延遲（降低被判定為機器人）

開連結後不會立刻點擊，而是插入隨機的人性化延遲，並以正常瀏覽器特徵開頁：

- **載入後閱讀延遲**：頁面載入後隨機停 `DELAY_MIN_MS`–`DELAY_MAX_MS`（預設 1–2 秒）
- **點擊前猶豫**：點按鈕前隨機停 `CLICK_PAUSE_MIN_MS`–`CLICK_PAUSE_MAX_MS`（預設 0.4–1 秒）
- **多步驟之間**：跳轉頁載入後再讀一次、再猶豫，才點下一個按鈕；點擊採先 hover 再 click
- **擬真 context**：`zh-TW` 語系、`Asia/Taipei` 時區、1280×800 視窗、正常 Chrome UA（不含 HeadlessChrome 特徵）

於 `.env` 調整（毫秒）：

```ini
DELAY_MIN_MS=1000
DELAY_MAX_MS=2000
CLICK_PAUSE_MIN_MS=400
CLICK_PAUSE_MAX_MS=1000
# 如需覆寫 User-Agent
# BROWSER_UA=Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... Chrome/148.0.0.0 Safari/537.36
```

> 想更保守可把延遲再拉長（例如 5000–12000）。延遲越長越像真人，但處理一封信的總時間也越久。

### 日常維運（Windows）

啟動鏈（登入 Windows 後全自動，不需系統管理員權限）：
「啟動」資料夾 `NetflixHouseholdBot.lnk` → `start-hidden.vbs`（隱藏視窗）→ `start-bot.bat`（`--use-system-ca` + 自動重啟迴圈）→ `src\imap-watch.js`。

- **查看運作狀態**：`logs\bot.log`（watcher）、`logs\healthcheck.log`（健康檢查）
- **手動啟動**：雙擊 `start-hidden.vbs`（背景），或 `npm run imap`（前景除錯）
- **重啟**（改完 `src\*.js` / `.env` 後）：工作管理員結束 `node.exe`，bat 迴圈 10 秒內自動重啟
- **完整停止**：見上方「Windows 注意事項」最後一條（要先解除健康檢查排程任務，否則會被拉回來）

---

## Pub/Sub push 模式（替代方案）

由 **Gmail API `users.watch` + Google Cloud Pub/Sub push subscription** 推播到本機 webhook。Webhook 解析 `emailAddress` / `historyId` → `users.history.list` 找新增 `messageId` → `users.messages.get` 取 HTML，後續解析與點擊流程相同。以下第 1–9 節為此模式的完整設定。

## 安全限制（程式內建）

- ❌ 不使用 Gmail 網頁 XPath（信件內容全部走 Gmail REST API）
- ❌ 不使用座標點擊（Playwright 僅以 `getByRole('button', { name: ... })` 定位）
- 🔒 所有 log 經 `maskUrl()` 遮蔽，**絕不輸出完整 `nftoken`**
- 🛑 候選 Netflix 連結**不是剛好 1 個**時立即停止，不做任何點擊
- ✅ 第二頁出現 `Confirm Update` / `Confirm` / `確認` / `更新` 按鈕時自動點擊

## 候選連結條件（全部須符合）

| 項目 | 條件 |
|---|---|
| 連結文字 | `是，這是我本人` 或 `Yes, This Was Me` / `Confirm Update` |
| protocol | `https:` |
| hostname | `www.netflix.com` 或 `netflix.com` |
| pathname | `/account/update-primary-location` |
| query | `operation=update` |
| query | `lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA` |

## 專案結構

```
gmail-netflix-household/
├─ package.json
├─ .env.example          # 複製為 .env 後填值
├─ src/
│  ├─ imap-watch.js      # 🟢 IMAP IDLE 常駐腳本（推薦模式的入口）
│  ├─ server.js          # Express webhook（POST /gmail/push，Pub/Sub 模式）
│  ├─ watch.js           # 建立 / 更新 / 停止 Gmail users.watch（Pub/Sub 模式）
│  ├─ gmail.js           # OAuth2、history.list、messages.get、maskUrl、狀態檔
│  ├─ parser.js          # cheerio 解析候選 <a href>（兩種模式共用）
│  ├─ browser.js         # Playwright 開啟連結 + 自動確認（兩種模式共用）
│  ├─ netflix-login.js   # 一次性手動登入 Netflix，存 data/netflix-state.json
│  ├─ netflix-login-auto.js # email 登入碼全自動重登（AUTO_RELOGIN / 健康檢查用）
│  └─ auth.js            # 一次性 OAuth，取得 refresh token（Pub/Sub 模式）
├─ setup.ps1             # 🪟 一鍵安裝（依賴 + Chromium + 自啟捷徑 + 健康檢查排程）
├─ start-bot.bat         # 🪟 啟動器：--use-system-ca + 自動重啟迴圈 → logs\bot.log
├─ start-hidden.vbs      # 🪟 隱藏視窗啟動 start-bot.bat（開機捷徑指向此檔）
├─ healthcheck.ps1       # 🪟 健康檢查（排程任務每 10 分鐘）：拉起 watcher / 主動重登
├─ healthcheck-hidden.vbs# 🪟 無視窗執行 healthcheck.ps1（排程任務指向此檔）
├─ healthcheck.sh        # 🐧 Linux 版健康檢查（cron；Linux 常駐機用）
├─ test/smoke.js         # parser / 遮蔽 煙霧測試（npm test）
└─ data/state.json       # 自動產生：lastHistoryId、已處理信件 key
```

---

## 1. Google Cloud 建立 Project

1. 開啟 <https://console.cloud.google.com/projectcreate>
2. 輸入專案名稱（例如 `gmail-netflix-watch`）→ **Create**
3. 記下 **Project ID**（之後 `PUBSUB_TOPIC` 會用到）

## 2. 啟用 Gmail API 與 Pub/Sub API

1. 左上選單 → **APIs & Services → Library**
2. 搜尋 **Gmail API** → **Enable**
3. 搜尋 **Cloud Pub/Sub API** → **Enable**

接著建立 OAuth 憑證：

1. **APIs & Services → OAuth consent screen**：選 External，填 App 名稱與你的 Email，Test users 加入自己的 Gmail
2. **APIs & Services → Credentials → Create Credentials → OAuth client ID**
   - Application type：**Web application**
   - Authorized redirect URIs：`http://localhost:3000/oauth2callback`
3. 把 Client ID / Client Secret 填入 `.env`

## 3. 建立 Pub/Sub topic

1. 左上選單 → **Pub/Sub → Topics → Create Topic**
2. Topic ID：`gmail-new-mail` → **Create**
3. **重要**：在該 topic 的 **Permissions** 加入成員
   `gmail-api-push@system.gserviceaccount.com`，角色 **Pub/Sub Publisher**
   （否則 `users.watch` 會回 403）
4. `.env` 設定：`PUBSUB_TOPIC=projects/<PROJECT_ID>/topics/gmail-new-mail`

## 4. 建立 push subscription（endpoint 用 ngrok HTTPS URL）

先啟動 ngrok（見第 8 節）取得 HTTPS URL，例如 `https://abcd1234.ngrok-free.app`。

1. **Pub/Sub → Subscriptions → Create Subscription**
2. Subscription ID：`gmail-new-mail-push`
3. Topic：選 `gmail-new-mail`
4. Delivery type：**Push**
5. Endpoint URL：
   ```
   https://abcd1234.ngrok-free.app/gmail/push?token=<你在 .env 設的 PUSH_VERIFICATION_TOKEN>
   ```
6. **Create**

> ⚠️ 免費版 ngrok 每次重啟 URL 會變，必須回來 **Edit subscription** 更新 endpoint。

## 5. 設定 Gmail users.watch

```powershell
cd C:\Users\me060\Documents\gmail-netflix-household
npm install
npx playwright install chromium

copy .env.example .env     # 填入 Client ID/Secret、PUBSUB_TOPIC 等
npm run auth               # 瀏覽器授權，把印出的 GOOGLE_REFRESH_TOKEN 貼回 .env
npm run watch              # 建立 watch，輸出 historyId 與 expiration
```

成功會看到：

```
[watch] Gmail watch 建立成功
[watch]   topic      : projects/xxx/topics/gmail-new-mail
[watch]   historyId  : 1234567
[watch]   expiration : 2026-06-12T...（約 7 天）
```

## 6. Gmail watch 到期前要更新 watch

`users.watch` **最長 7 天到期**，Google 官方建議**每天重新呼叫一次**。重新執行即可（冪等）：

```powershell
npm run watch
```

Windows 可用工作排程器自動化（每天 09:00）：

```powershell
schtasks /Create /TN "GmailWatchRenew" /SC DAILY /ST 09:00 `
  /TR "cmd /c cd /d C:\Users\me060\Documents\gmail-netflix-household && npm run watch"
```

停止 watch：`npm run watch:stop`

## 7. Windows 本機如何啟動 server

```powershell
cd C:\Users\me060\Documents\gmail-netflix-household
npm start
```

看到以下訊息即啟動成功：

```
[server] listening on http://localhost:3000
[server] Pub/Sub push endpoint: POST /gmail/push
```

健康檢查：瀏覽器開 `http://localhost:3000/healthz` 應回 `{"ok":true}`。

## 8. ngrok 如何啟動

1. 到 <https://ngrok.com/download> 下載 Windows 版，或 `winget install ngrok.ngrok`
2. 註冊帳號後設定 authtoken：
   ```powershell
   ngrok config add-authtoken <YOUR_AUTHTOKEN>
   ```
3. 另開一個終端機，轉發本機 3000 port：
   ```powershell
   ngrok http 3000
   ```
4. 複製顯示的 `Forwarding https://xxxx.ngrok-free.app` URL，填入第 4 節的 push subscription endpoint
   （加上路徑 `/gmail/push?token=...`）

> 若需要固定網址，可使用 ngrok 免費方案提供的 1 組 static domain：
> `ngrok http --url=your-name.ngrok-free.app 3000`，subscription endpoint 就不用每次改。

## 9. 如何測試 Pub/Sub push 是否有打到 /gmail/push

**方法 A：手動模擬 Pub/Sub push（本機直打）**

```powershell
$data = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"emailAddress":"you@gmail.com","historyId":"1234567"}'))
$body = @{ message = @{ data = $data; messageId = "test-1" }; subscription = "test" } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/gmail/push?token=<PUSH_VERIFICATION_TOKEN>" -ContentType "application/json" -Body $body
```

server 終端機應出現 `[server] 通知: emailAddress=... historyId=...`。
（第一次會記錄基準點；historyId 過舊會看到重設訊息，皆屬正常。）

**方法 B：從 GCP Console 發測試訊息**

1. **Pub/Sub → Topics → gmail-new-mail → Messages → Publish message**
2. Message body 填：`{"emailAddress":"you@gmail.com","historyId":"1234567"}`
3. 觀察 ngrok 視窗出現 `POST /gmail/push 204`，server log 出現通知訊息

**方法 C：端對端真實測試**

1. 確認 server、ngrok、watch 都在運作
2. 從另一個信箱寄一封信給自己 → 數秒內 server log 應出現
   `[server] 新增訊息: 1 封`
3. 收到真實 Netflix Household 信時，log 會顯示候選連結（token 已遮蔽），
   恰好 1 個候選 → Playwright 自動開啟並點擊確認按鈕

## 流程備註

- **第一次通知只記基準點**：收到第一個 push 時尚無 `startHistoryId` 可比對，程式會先記錄基準，從第二封新信開始正常處理。執行 `npm run watch` 也會把 watch 回傳的 `historyId` 寫入 `data/state.json` 當基準。
- **重複通知去重**：Pub/Sub 是 at-least-once，已處理的 `messageId` 記在 `data/state.json`，不會重複開瀏覽器。
- **historyId 過期（404）**：Gmail history 只保留約一週，過期會自動重設基準點。
- `.env` 與 `data/` 含敏感資訊，請勿提交到版本控制。
