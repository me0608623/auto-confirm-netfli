# Gmail 事件觸發 → Netflix Household 自動確認

當 Gmail 收到新信時自動處理：IMAP 取得信件 → 原文與收信進度原子寫入 SQLite → 驗證寄件者（可設定停用）及連結規則 → Playwright → 確認頁面成功證據 → 獨立通知佇列。使用常駐連線、新信事件與每秒補掃，斷線自動重連。

2026-09-19：可靠性與延遲改版，完整操作與限制見 [可靠性說明](docs/reliability.md)。5 秒是從 Gmail INTERNALDATE 到成功頁面的量測目標，不是外部服務的保證；未知結果不算成功。AI 只寫診斷建議。

支援兩種觸發模式：

| 模式 | 路徑 | 前置設定 | 維護 |
|---|---|---|---|
| **🟢 IMAP（推薦）** | Gmail IMAP 伺服器直連本機常駐腳本 | 應用程式密碼（約 3 分鐘） | 常駐連線、每秒補掃、自動重連 |
| Pub/Sub push（替代） | Gmail API `users.watch` → Pub/Sub → ngrok → 本機 webhook | GCP 專案/OAuth/topic/subscription/ngrok（約 30 分鐘） | watch 每 7 天續期、ngrok 常駐 |

---

## 🟢 IMAP 模式（推薦）— 快速開始

完全本機、零雲端設定。`MAIL_BACKSTOP_MS=1000` 控制常駐連線補掃間隔。舊 `WATCH_MODE`、`POLL_INTERVAL_MS` 與人為等待設定不再用於此 IMAP 執行器。

### 設定步驟

1. **開啟兩步驟驗證**：<https://myaccount.google.com/security> → 兩步驟驗證
2. **產生應用程式密碼**：<https://myaccount.google.com/apppasswords> → 名稱隨意（如 `netflix-bot`）→ 複製 16 碼密碼
3. **填 `.env`**：
   ```ini
   IMAP_USER=you@gmail.com
   IMAP_APP_PASSWORD=xxxx xxxx xxxx xxxx
   HEADLESS=true
   ```
4. **登入 Netflix（必要，只需一次）**：
   ```powershell
   npm run netflix-login
   ```
   會開啟瀏覽器，請**手動登入 Netflix**，登入後回終端機按 Enter，登入狀態存到 `data/netflix-state.json`。
   > 為何需要：Netflix 的 household 確認連結要求瀏覽器已登入該帳號，否則會被導向登入頁而無法點確認。
   > 此狀態會過期（數週～數月），watcher log 若出現「被導向登入頁」就重跑本指令。
5. **啟動**：
   ```powershell
   cd C:\Users\me060\Documents\gmail-netflix-household
   npm install
   npx playwright install chromium
   npm run imap
   ```

看到以下訊息即全自動運作中：

```
[imap] persistent connection, events + 1s backstop; durable queue; target 5000ms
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

兩種狀況共用同一條 IMAP 處理鏈路；皆需先 `npm run netflix-login` 取得登入狀態。只有通過寄件者白名單與 Gmail SPF/DKIM/DMARC 驗證的信件才會進入工作佇列。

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

### 開機自動啟動（已設定：啟動資料夾 + 隱藏視窗）

本專案已採用「啟動資料夾」方式（不需系統管理員權限），登入 Windows 時自動隱藏視窗啟動：

- `start-bot.bat`（專案根目錄）：用 `--use-system-ca` 啟動 watcher，含自動重啟迴圈，輸出寫入 `logs\bot.log`
- `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\NetflixHouseholdBot.vbs`：登入時隱藏視窗執行上面的 bat

**查看運作狀態**：開啟 `logs\bot.log`
**手動啟動一次**：直接雙擊 `NetflixHouseholdBot.vbs`，或 `npm run imap`
**停用開機自動啟動**：刪除啟動資料夾裡的 `NetflixHouseholdBot.vbs`
**停止運作中的 watcher**：工作管理員結束 `node.exe`（或登出）

> ⚠️ TLS 重點：本機 Kaspersky 防毒會掃描加密連線（攔截 TLS），Node 預設不信任其憑證，
> 故啟動指令一律帶 `--use-system-ca` 讓 Node 改用 Windows 憑證庫。`npm run imap` 已內建此旗標。

> 若要改用工作排程器且有系統管理員權限，亦可：
> `schtasks /Create /TN "NetflixHouseholdBot" /SC ONLOGON /TR "wscript \"%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\NetflixHouseholdBot.vbs\""`

---

## Pub/Sub push 模式（替代方案）

由 **Gmail API `users.watch` + Google Cloud Pub/Sub push subscription** 推播到本機 webhook。Webhook 解析 `emailAddress` / `historyId` → `users.history.list` 找新增 `messageId` → `users.messages.get` 取 HTML，後續解析與點擊流程相同。以下第 1–9 節為此模式的完整設定。

## 安全限制（程式內建）

- ❌ 不使用 Gmail 網頁 XPath（信件內容全部走 Gmail REST API）
- ❌ 不使用座標點擊（Playwright 僅以 `getByRole('button', { name: ... })` 定位）
- 🔒 所有 log 經 `maskUrl()` 遮蔽，**絕不輸出完整 `nftoken`**
- 🛑 候選 Netflix 連結**不是剛好 1 個**時立即停止，不做任何點擊
- ✅ 第二頁出現 `Confirm Update` / `Confirm` / `確認` / `更新` 按鈕時自動點擊
- ✅ Gmail `Authentication-Results` 預設要求 SPF、DKIM、DMARC 均為 pass
- ✅ 信件工作以 SQLite 加密保存，瀏覽器執行失敗可重試，完成前不會標記成功
- ✅ SQLite 服務鎖避免同一台電腦同時啟動多個 watcher
- ✅ AI 診斷預設關閉；即使開啟，也只收到脫敏事件，不能授權點擊或修改規則
- ✅ AI 與主佇列解耦：逾時或服務故障不會卡住工作，連續失敗會熔斷；回應必須符合 JSON advisory schema
- ✅ Windows 憑證優先使用 DPAPI 加密檔，不把 IMAP 密碼或 AI key 送進佇列
- ✅ dead-letter 可由本機 `/review` 人工重試或標記已審核，AI 不會直接執行建議

### SQLite 工作佇列與 AI 診斷

`data/queue.sqlite3` 保存待處理、完成、失敗及 dead-letter 工作。信件原文使用 AES-256-GCM 加密；建議在 `.env` 設定獨立的 `QUEUE_ENCRYPTION_KEY`，未設定時會由 IMAP 應用程式密碼衍生。

寄件者白名單與驗證可由下列設定調整。若設定 `SENDER_VERIFICATION_ENABLED=false`，任何寄件者都會進入後續解析，風險較高；仍會保留 HTTPS、Netflix 網域／路徑、唯一候選與 Playwright 元素定位等規則。

```ini
REQUIRE_EMAIL_AUTH=true
SENDER_VERIFICATION_ENABLED=true
ALLOWED_SENDER_DOMAINS=account.netflix.com
ALLOWED_SENDER_ADDRESSES=
JOB_MAX_ATTEMPTS=5
```

低延遲模式已將 IMAP 輪詢設為 5 秒、佇列輪詢 250ms，並縮短瀏覽器等待；正常網路下目標為收信後約 5–10 秒開始驗證，但 Gmail、DNS、Netflix 回應時間可能使實際時間更長。

AI 僅用於錯誤分類、Netflix 信件版型變更建議與狀態摘要。若要接入受控的 AI endpoint，需明確設定 `AI_ENABLED=true` 和 `AI_ENDPOINT`；AI 回應永遠只會寫入診斷資料，不會直接呼叫 Playwright。

首次在 Windows 部署後，執行 `npm run credentials:migrate` 將 `.env` 中的 `IMAP_APP_PASSWORD` 與 `AI_API_KEY` 保存至目前使用者的 DPAPI 憑證檔；程式會優先讀取 DPAPI。健康檢查與人工審核介面只綁定 `127.0.0.1`：`http://127.0.0.1:3001/health`、`/api/queue`、`/api/dead-letter`、`/review`。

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
│  └─ auth.js            # 一次性 OAuth，取得 refresh token（Pub/Sub 模式）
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
# 2026-09-20 修復與啟動診斷

- 頁面確認採用明確按鈕別名及成功句子；不同步驟可繼續點擊，相同頁面狀態重新渲染不會再次點擊。模糊、多按鈕或結果不明時仍需人工審核。
- Windows 啟動前檢查必要檔案與 Gmail 設定；`CREDENTIAL_DIR` 可設定於程序環境或 `.env`，相對路徑一律以專案根目錄為基準。
- 查看 `logs/startup-status.json`：`blocked` 表示缺檔／設定／解密失敗，`degraded` 表示工作程序反覆退出，`ready` 表示曾收到已連線心跳。持續健康狀態仍以 `http://127.0.0.1:3001/health` 為準。
- 啟動失敗會在日誌寫入 `[startup:FATAL]`；永久性啟動錯誤每 60 秒重新檢查，不會高速重啟 watcher。這是本機狀態檔與日誌告警，不是服務無法啟動時仍能保證寄出通知信。
- `npm test` 包含固定歷史版本的特徵測試與目前工作版本的修復測試；需保留 Git 歷史。歷史案例通過表示重現舊問題，不表示那個舊版本已修正。
- 不需關閉防毒或設定整個專案排除。防毒攔截的具體觸發原因仍待確認，不能保證永不再攔截；真實 5 秒驗收仍需新鮮有效請求。

## 結果通知格式

- 影片上線、推薦等資訊性 Netflix 郵件會標記為 `informational-netflix-message` 並略過，不寄人工審核誤報；疑似驗證信但版型未知時仍保留審核。
- 成功、取得存取碼、需人工審核、點擊後結果不明，以及多次重試失敗的通知，都會列出繁體中文結果／錯誤原因。
- 通知列出「收到信件至取得結果」、「排隊／等待重試」、「本次程式處理」與台北時區結果時間。這些是程式依郵件伺服器時間及本機時鐘計算的觀測值；不代表外部服務在所有情況下都能於 5 秒內完成。
