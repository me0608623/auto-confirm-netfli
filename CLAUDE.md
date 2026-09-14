# CLAUDE.md — gmail-netflix-household

給 Claude / 開發者 的專案說明與**遷移到新電腦**的完整指南。
此專案為 Windows 本機常駐工具：以 Gmail IMAP IDLE 事件觸發（非 polling），自動處理兩種 Netflix 信件。

---

## 🤖 給「git clone 後接手的 Claude」的操作手冊

> 若你是在**新電腦 git clone 後**被叫來設定本專案，請直接照下面做。**先讀完這段再動手。**

### 重要：祕密不在 repo 裡
`.env`（Gmail 應用程式密碼）與 `data/`（Netflix 登入 session）已被 `.gitignore` 排除，**不會隨 git clone 下來**。這是刻意的安全設計。你必須在新機重建它們：

- **`.env`**：向使用者索取以下值並寫入專案根目錄的 `.env`（內容同一個 Gmail/Netflix 使用者，不會變動）：
  - `IMAP_USER`（Gmail 信箱，例如 `me0608624@gmail.com`）
  - `IMAP_APP_PASSWORD`（16 碼 Gmail 應用程式密碼；**問使用者拿**，不要自己編）
  - 其餘可用預設：`HEADLESS=true`、`DELAY_MIN_MS=1000`、`DELAY_MAX_MS=2000`、`CLICK_PAUSE_MIN_MS=400`、`CLICK_PAUSE_MAX_MS=1000`
  - 可直接 `copy .env.example .env` 後填值。
- **Netflix 登入**：跑 `npm run netflix-login`，請使用者在開啟的瀏覽器手動登入**同一個** Netflix 帳號（偵測到進 `/browse` 自動存 `data/netflix-state.json`）。你（Claude）不可代輸入帳密。

### 設定步驟（依序執行）
1. 確認 Node.js 18+：`node --version`（沒有就請使用者 `winget install OpenJS.NodeJS.LTS` 後重開終端機）。
2. 一鍵安裝：`powershell -ExecutionPolicy Bypass -File .\setup.ps1`（= `npm install` + `npx playwright install chromium` + 建立開機自啟捷徑 + 註冊每 10 分鐘的 `NetflixBotHealthcheck` 排程任務）。
3. 建立 `.env`（向使用者要 `IMAP_APP_PASSWORD`，見上）。
4. `npm run netflix-login`（使用者手動登入 Netflix）。
5. 驗證：
   - `npm test`（parser/遮蔽煙霧測試）
   - `node --use-system-ca test\verify-login.js`（登入狀態是否有效）
   - `npm run imap` → 看到「IDLE 監聽中」即成功。

### 你必須沿用、不要改動的設計
- **不碰 Gmail 網頁 XPath、不用座標點擊**（信走 IMAP，Playwright 只用 `getByRole` + hover + click）。
- **log 一律遮蔽 nftoken**（`maskUrl`）。
- **候選連結 ≠ 1 個就停止**，不點任何東西。
- **所有對外 Node TLS 加 `--use-system-ca`**（繞過 Kaspersky 類防毒攔截；npm scripts 已內建）。
- 改 `src/*.js` 或 `.env` 後**務必重啟 watcher** 才生效。

### 常見狀況
- watcher log 出現「被導向登入頁」→ 登入 session 失效（換機/IP 常見）→ 重跑 `npm run netflix-login`。
- `self-signed certificate in certificate chain` → 沒帶 `--use-system-ca`（用 `npm run imap` 而非直接 `node src/...`）。
- 認證失敗 `Invalid credentials` → `IMAP_USER` 或應用程式密碼不對；確認是「應用程式密碼」而非登入密碼。

---

## 這個專案在做什麼

Gmail 一收到新信，IMAP 伺服器即時推送 → 本機 watcher 解析信件 → 若是特定 Netflix 信就用 Playwright（已登入 Netflix）自動操作：

| 狀況 | 觸發信 | 動作 | 回報 |
|---|---|---|---|
| **一** household-confirm | 「更新主要位置 / 同戶裝置」 | 多步驟點「確認更新」（含跳轉頁，最多 4 步） | 回寄自己標題「自動腳本已經協助更新同戶裝置確認」 |
| **二** travel-otp | 「取得存取碼 / 暫時存取碼」 | 開連結讀取頁面 OTP 代碼 | 以**代碼為標題**回寄自己 |

**完全事件觸發、無定時 polling、無 Gmail 網頁 XPath、無座標點擊、log 全程遮蔽 nftoken、候選連結 ≠ 1 個即停止不點擊。**

---

## 流程（端到端）

```
Windows 登入 → 啟動捷徑 → start-hidden.vbs（隱藏）→ start-bot.bat（自動重啟迴圈，寫 logs\bot.log）
  → node --use-system-ca src/imap-watch.js
  → 連 imap.gmail.com（IMAP_USER），進入 IDLE 待命

Gmail 新信 ──IDLE 推送──▶ watcher
  → 抓原文 → mailparser 取 HTML → parser 規則表分類（標 type）→ token 遮蔽
  → 候選=0 略過 / 候選≠1 停止 / 候選=1 依 type 分流：
      household-confirm → 開連結(已登入+擬真延遲) → 多步驟點「確認更新」→ 回寄通知信
      travel-otp        → 開連結(已登入+擬真延遲) → 讀 [data-uia="travel-verification-otp"] → 代碼為標題回寄
  → 用 uidValidity:uid 去重（data/state.json）
```

---

## 檔案地圖

```
src/
  imap-watch.js     IMAP IDLE 監聽 + 分流 + 通知信（主入口；npm run imap）
  parser.js         cheerio 規則表分類兩種狀況、token 遮蔽、候選去重
  browser.js        Playwright 開頁、多步驟點擊、讀 OTP、擬真延遲/語系/UA
  mailer.js         Gmail SMTP 回寄（中文標題 RFC2047 編碼）
  gmail.js          maskUrl(token 遮蔽)、data/state.json 狀態、OAuth(僅 Pub/Sub 模式用)
  netflix-login.js  一次性 Netflix 登入，存 data/netflix-state.json（npm run netflix-login）
  watch.js server.js auth.js   ← 替代方案（Gmail API + Pub/Sub），IMAP 模式用不到
start-bot.bat       可攜啟動器（%~dp0 自動定位）+ 自動重啟 + log
start-hidden.vbs    可攜隱藏啟動器（自動定位，雙擊即背景執行）
setup.ps1           新電腦一鍵安裝（依賴 + Playwright + 開機捷徑）
.env                實際設定（含憑證，敏感，勿外流）
.env.example        設定範本
data/
  netflix-state.json  Netflix 登入 session（敏感）
  state.json          已處理信件去重、lastHistoryId
logs/bot.log        執行記錄
test/               煙霧測試與工具（npm test）
```

---

## 🚚 遷移到新電腦（重點）

> Netflix / Gmail **使用者不變**：沿用同一組 `.env`（IMAP 應用程式密碼）與 `data/netflix-state.json`。
> 不要搬 `node_modules/`（換平台會壞）與 Playwright 瀏覽器（裝在使用者 AppData，需重裝）。

### 步驟

1. **裝 Node.js 18+**（建議 LTS）：
   ```powershell
   winget install OpenJS.NodeJS.LTS
   ```
   裝完**重開終端機**讓 PATH 生效。

2. **解壓專案**到任意資料夾（路徑不限，腳本會自動定位）。

3. **一鍵安裝**（在專案資料夾）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\setup.ps1
   ```
   會做：`npm install` → `npx playwright install chromium` → 建立開機自動啟動捷徑。

4. **確認 `.env`**（隨包帶來的就是同一使用者，通常不用改）：
   ```ini
   IMAP_USER=me0608624@gmail.com
   IMAP_APP_PASSWORD=（16 碼 Gmail 應用程式密碼）
   HEADLESS=true
   DELAY_MIN_MS=1000
   DELAY_MAX_MS=2000
   CLICK_PAUSE_MIN_MS=400
   CLICK_PAUSE_MAX_MS=1000
   ```

5. **Netflix 登入狀態**：
   - 若 `data/netflix-state.json` 一起搬過來且仍有效 → 直接可用。
   - Netflix 常因換裝置/IP 使舊 session 失效；若 watcher log 出現「被導向登入頁」，重跑：
     ```powershell
     npm run netflix-login
     ```
     （開瀏覽器手動登入同一個 Netflix 帳號，偵測到進入 /browse 後自動存檔。）

6. **啟動 / 驗證**：
   ```powershell
   npm run imap        # 前景測試，看到「IDLE 監聽中」即成功
   ```
   日後由開機捷徑自動背景啟動；也可雙擊 `start-hidden.vbs`。

### 遷移後自我檢查
```powershell
npm test                                   # parser/遮蔽 煙霧測試
node --use-system-ca test\verify-login.js  # 驗證 Netflix 登入狀態是否有效
```

---

## ⚠️ 環境地雷（務必知道）

- **三層保險（兩平台對照）**：第一層 = watcher 內建自動重登（`AUTO_RELOGIN`，跨平台）；第二層 = 自啟 + 掛掉自動重啟（Windows：啟動捷徑 → `start-hidden.vbs` → `start-bot.bat` 重啟迴圈｜Linux：systemd `netflix-bot.service`）；第三層 = 每 10 分鐘健康檢查，watcher 死了拉起、session ≥24h 主動重登（Windows：`NetflixBotHealthcheck` 排程任務 → `healthcheck.ps1`｜Linux：cron → `healthcheck.sh`）。Windows 的重登走有頭瀏覽器，排程任務設「僅使用者登入時執行」，機器需保持登入桌面 session。

- **【Linux 本機】只能跑一個 watcher 服務**：`netflix-bot.service`（systemd --user）是唯一正式服務；`netflix-imap-bot.service` 是重複的舊服務，已於 2026-07-15 停用。**不要再啟用**——兩條 IMAP 連線會互搶 Gmail 連線、互寫 `data/state.json` 與 `logs/bot.log`，造成偵測延遲數小時。改 `src/*.js` 或 `.env` 後用 `systemctl --user restart netflix-bot.service` 重啟。

- **Gmail IMAP 不會對 SEARCH 公佈新信**：同一條 session 中，Gmail 只在 **NOOP 或 IDLE 推送**時才向 client 公佈新到的信；單發 `UID SEARCH` 永遠看不到未公佈的新信。因此 `scanNewMail` 的定時補掃**必須先 `client.noop()` 再 SEARCH**（2026-07-15 修正；也不可用 `mailbox.uidNext` 短路判斷——IDLE 期間該值不更新）。此修正後實測端到端偵測延遲 ~5s（BACKSTOP_MS=5000）。

- **防毒攔截 TLS（如 Kaspersky）**：會以自簽憑證（CN=invalid2.invalid）攔截 Node 對外 TLS，造成 `self-signed certificate in certificate chain`。
  解法：Node 連線一律加 **`--use-system-ca`**（讓 Node 改用 Windows 憑證庫）。**所有 npm scripts 與 start-bot.bat 已內建此旗標**。新機若沒有這類防毒，加著也無害。

- **Kaspersky 掃描長連線 → IMAP 反覆 `Socket timeout`、IDLE 變慢**：Kaspersky 的「加密連線掃描」會代理/攔截長時間的 IMAP IDLE 連線，造成連線反覆斷線（log 出現 `連線錯誤: Socket timeout`）、IDLE 推送延遲。程式已能自動重連＋補掃不漏信（最慢約 20s），但**要讓觸發每次都快（~5s），需在 Kaspersky 排除掃描**。三種做法擇一（建議用「信任應用程式」最精準）：

  **做法 A（推薦）：把 node.exe 設為信任應用程式，不掃描其網路流量**
  1. 開 Kaspersky 主畫面 → 左下 **設定（齒輪 ⚙）**
  2. **安全性設定 → 排除項目與信任的應用程式**（Exclusions and trusted applications）
  3. 「**指定信任的應用程式**」→ **新增** → 選 `C:\Program Files\nodejs\node.exe`
  4. 勾選 **不掃描網路流量**（或「不掃描加密的網路流量」）→ 儲存

  **做法 B：把 Gmail 伺服器加入加密連線掃描的排除/信任網址**
  1. 設定（⚙）→ **安全性設定 → 網路設定**（Network settings）
  2. 找到「**掃描加密連線**」→ **管理排除項目 / 信任的網址**（Manage exclusions / Trusted addresses）
  3. 新增：`imap.gmail.com`、`smtp.gmail.com`（或 `*.gmail.com`）→ 儲存

  **做法 C（最快驗證是不是 Kaspersky 害的）：暫時關閉加密連線掃描**
  1. 設定（⚙）→ 網路設定 → 「掃描加密連線」→ 選 **不掃描加密連線**
  2. 重啟 watcher，觀察 `logs\bot.log` 是否不再出現 `Socket timeout`；確認後改用 A 或 B 永久排除，再把掃描開回來。

  > 改完設定後**重啟 watcher**（結束 `node.exe`，由捷徑或 `npm run imap` 重啟）。
  > 新電腦若也裝 Kaspersky，會遇到完全一樣的問題，照上面做即可。
- **Node 版本**：需要支援 `--use-system-ca` 的版本（Node 20.6+ / 22 / 24 皆可）。
- **Playwright 瀏覽器**：務必跑過 `npx playwright install chromium`，否則開頁會失敗。
- **應用程式密碼**：需在 Gmail 帳號開「兩步驟驗證」後於 <https://myaccount.google.com/apppasswords> 產生；**非** Gmail 登入密碼。

---

## 日常操作

```powershell
npm run imap            # 啟動 watcher（前景）
npm run netflix-login   # 重新取得 Netflix 登入狀態
npm test                # 跑煙霧測試
```
- 看狀態：`logs\bot.log`；健康檢查記錄在 `logs\healthcheck.log`
- 停止：工作管理員結束 `node.exe`，或登出（注意：健康檢查任務會把 watcher 拉回來，要真正停用見下兩行）
- 停用開機自啟：刪除「啟動」資料夾的 `NetflixHouseholdBot.lnk`
- 停用健康檢查：`Unregister-ScheduledTask -TaskName NetflixBotHealthcheck -Confirm:$false`
- 調整擬真延遲：改 `.env` 的 `DELAY_*` / `CLICK_PAUSE_*` 後**重啟 watcher**才生效
- 觸發模式 `WATCH_MODE`（改後重啟）：
  - `poll`（預設）：短連線輪詢，每 `POLL_INTERVAL_MS`（預設 12s）連一次就斷。**最穩**，能繞過 Kaspersky 等 TLS 攔截防毒對長連線的掐斷。本機請用此模式。
  - `idle`：IMAP IDLE 常駐，近即時觸發。**僅建議用在沒有 TLS 攔截防毒、網路穩的常駐機**；在會殺長連線的環境會反覆 Socket timeout。

---

## 安全注意

- `.env` 與 `data/`（含 `netflix-state.json`）= 憑證等級敏感資料，已被 `.gitignore` 排除；遷移壓縮檔請走安全管道，勿上傳公開空間。
- 萬一外洩：Gmail 撤銷該應用程式密碼並重新產生；Netflix 改密碼會使 `netflix-state.json` 失效。
- 真實 nftoken 一律只在記憶體與遮蔽後的 log 出現，不寫入檔案。

---

## 修改程式後的注意事項

- watcher 是長駐程序，**改 `src/*.js` 或 `.env` 後必須重啟** watcher 才會載入（結束 `node.exe`，由 bat 迴圈或捷徑重啟）。
- 改按鈕文字比對：`src/browser.js` 的 `CONFIRM_BUTTON_RE`。
- 改候選連結規則：`src/parser.js` 的 `RULES`。
- 改 OTP 取值選擇器：`src/browser.js` 的 `[data-uia="travel-verification-otp"]`。
