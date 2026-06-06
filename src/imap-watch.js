'use strict';

/**
 * IMAP IDLE 模式（推薦）：完全本機、事件觸發、無 polling。
 *
 *   node src/imap-watch.js   （或 npm run imap）
 *
 * 流程：
 *   Gmail IMAP 伺服器 --IDLE 推送新信事件--> 本腳本
 *   → 抓取新信原文 → mailparser 取 HTML
 *   → parser 篩 Netflix Household 候選連結（6 條件）
 *   → 候選不是剛好 1 個 → 停止
 *   → 剛好 1 個 → Playwright（role 定位）開啟並自動點擊確認
 *
 * 不需要：Google Cloud、Pub/Sub、ngrok、OAuth、續 watch。
 * 只需要：.env 的 IMAP_USER + IMAP_APP_PASSWORD（Google 應用程式密碼）。
 *
 * 安全限制同主規格：無 Gmail 網頁 XPath、無座標點擊、log 遮蔽 token、
 * 候選 ≠1 即停止。斷線自動重連。
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { loadState, saveState, maskUrl } = require('./gmail');
const { findNetflixCandidates } = require('./parser');
const { openAndConfirm, openAndGetOtp } = require('./browser');
const { sendMail } = require('./mailer');

const IMAP_HOST = process.env.IMAP_HOST || 'imap.gmail.com';
const IMAP_PORT = Number(process.env.IMAP_PORT || 993);
// 定時補掃間隔（毫秒）；IDLE 仍為主要即時觸發，此為推送延遲時的後盾。0 = 關閉
const BACKSTOP_MS = Number(process.env.BACKSTOP_MS || 20000);
const IMAP_USER = process.env.IMAP_USER;
// 應用程式密碼可能帶空格，去除後使用
const IMAP_PASS = (process.env.IMAP_APP_PASSWORD || '').replace(/\s+/g, '');

if (!IMAP_USER || !IMAP_PASS) {
  console.error('[imap] 缺少 IMAP_USER 或 IMAP_APP_PASSWORD，請設定 .env（見 README「IMAP IDLE 模式」）');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 序列佇列：多封新信同時到達時逐一處理，避免同時開多個瀏覽器
// ---------------------------------------------------------------------------
let queue = Promise.resolve();
function enqueue(job) {
  queue = queue.then(job).catch((err) => {
    console.error('[imap] 處理失敗:', err.message);
  });
  return queue;
}

// ---------------------------------------------------------------------------
// 單封信處理：HTML → 候選連結 → 唯一候選才點擊
// ---------------------------------------------------------------------------
async function processMessage(dedupKey, source) {
  const parsed = await simpleParser(source);
  const subject = parsed.subject || '(無主旨)';
  const from = (parsed.from && parsed.from.text) || '(未知寄件者)';
  console.log(`[imap] 新信 ${dedupKey} from="${from}" subject="${subject}"`);

  const html = parsed.html;
  if (!html) {
    console.log('[imap] 此信無 HTML 內文，略過');
    return;
  }

  const candidates = findNetflixCandidates(html);

  if (candidates.length === 0) {
    console.log('[imap] 無符合條件的 Netflix 候選連結，略過此信');
    return;
  }

  // 安全限制：候選不是剛好 1 個 → 停止，不點擊
  if (candidates.length !== 1) {
    console.error(`[imap] 候選連結數量為 ${candidates.length}（≠1），依安全限制停止處理此信：`);
    candidates.forEach((c, i) => console.error(`  [${i + 1}] "${c.text}" ${maskUrl(c.href)}`));
    return;
  }

  const cand = candidates[0];
  console.log(`[imap] 唯一候選連結 type=${cand.type}，交給 Playwright: ${maskUrl(cand.href)}`);

  if (cand.type === 'household-confirm') {
    // 狀況一：點確認按鈕（含跳轉頁），完成後回傳通知信
    const result = await openAndConfirm(cand.href);
    console.log(`[imap] 完成(household-confirm): 點擊 ${result.clickCount || 0} 次 finalUrl=${result.finalUrl}`);

    let subject;
    if (result.needLogin) {
      subject = '自動腳本：Netflix 登入已過期，需重新執行 netflix-login';
    } else if ((result.clickCount || 0) > 0) {
      subject = '自動腳本已經協助更新同戶裝置確認';
    } else {
      subject = '自動腳本：未找到確認按鈕（可能連結已過期或已處理）';
    }
    try {
      await sendMail({
        subject,
        body:
          `處理信件：${dedupKey}\n` +
          `點擊次數：${result.clickCount || 0}\n` +
          `最終頁面：${result.finalUrl}`,
      });
      console.log(`[imap] 已回傳通知信，標題：「${subject}」`);
    } catch (e) {
      console.error('[imap] 回傳通知信失敗:', e.message);
    }
  } else if (cand.type === 'travel-otp') {
    // 狀況二：讀 OTP → 以代碼為標題寄信給自己
    const result = await openAndGetOtp(cand.href);
    if (!result.code) {
      console.error('[imap] 未取得 OTP 代碼（可能需重新登入），不寄信');
      return;
    }
    await sendMail({
      subject: result.code,
      body: `Netflix travel verification code: ${result.code}\n(自動擷取並寄出)`,
    });
    console.log(`[imap] 完成(travel-otp): 已將代碼 ${result.code} 以標題寄給自己`);
  } else {
    console.warn(`[imap] 未知候選 type=${cand.type}，不處理`);
  }
}

// ---------------------------------------------------------------------------
// 以 UID 高水位掃描：處理「lastUid 之後」的所有新信，以 uidValidity:uid 去重。
// 不論是 'exists' 事件或重連後補掃，都呼叫這支 → 重連期間到達的信不會漏接。
// 同一時間只允許一次掃描，避免事件與補掃互相重入。
// ---------------------------------------------------------------------------
let scanning = false;

async function scanNewMail(client, reason) {
  if (scanning) return; // 已有掃描進行中
  scanning = true;
  try {
    const uidValidity = String(client.mailbox.uidValidity);
    let state = loadState();

    // uidValidity 改變（信箱重建）→ 重設高水位
    if (state.uidValidity && state.uidValidity !== uidValidity) {
      console.warn('[imap] uidValidity 改變，重設 UID 高水位');
      state.lastUid = 0;
      state.uidValidity = uidValidity;
      saveState(state);
    }

    const sinceUid = Number(state.lastUid || 0);
    // 首次（無高水位）→ 以目前最大 UID 當基準，不回頭處理舊信
    if (!sinceUid) {
      const baseline = Math.max(0, Number(client.mailbox.uidNext || 1) - 1);
      state.uidValidity = uidValidity;
      state.lastUid = baseline;
      saveState(state);
      console.log(`[imap] 建立 UID 基準=${baseline}（不處理既有舊信）`);
      return;
    }

    const processed = new Set(state.processedMessageIds || []);
    let maxUid = sinceUid;
    let found = 0;

    // 先用 envelope（便宜）掃 UID 範圍，找出真正的新信，再針對新信抓 source。
    // 第 3 參數 {uid:true} 表示範圍以 UID 解讀；`N:*` 會重撈最後一封，靠下方條件略過。
    for await (const msg of client.fetch(`${sinceUid + 1}:*`, { uid: true, envelope: true, internalDate: true }, { uid: true })) {
      if (msg.uid > maxUid) maxUid = msg.uid;
      if (msg.uid <= sinceUid) continue; // N:* 重撈的舊信
      const dedupKey = `imap:${uidValidity}:${msg.uid}`;
      if (processed.has(dedupKey)) continue;

      processed.add(dedupKey);
      const s = loadState();
      s.processedMessageIds.push(dedupKey);
      s.uidValidity = uidValidity;
      s.lastUid = Math.max(Number(s.lastUid || 0), msg.uid);
      saveState(s);

      // 偵測延遲 = 現在 - 信件 internalDate（看是「信來得慢」還是「偵測慢」）
      const recv = msg.internalDate ? new Date(msg.internalDate).getTime() : null;
      if (recv) {
        const lagSec = Math.round((Date.now() - recv) / 1000);
        console.log(`[imap] UID ${msg.uid} 偵測延遲約 ${lagSec}s（信件時間 ${new Date(recv).toISOString()}）`);
      }

      found++;
      const full = await client.fetchOne(msg.uid, { source: true }, { uid: true });
      const source = full.source;
      enqueue(() => processMessage(dedupKey, source));
    }

    // 更新高水位（即使沒有新信也記錄目前最大）
    const s2 = loadState();
    s2.uidValidity = uidValidity;
    s2.lastUid = Math.max(Number(s2.lastUid || 0), maxUid);
    saveState(s2);

    if (found > 0) console.log(`[imap] ${reason}：補處理 ${found} 封新信（UID > ${sinceUid}）`);
  } finally {
    scanning = false;
  }
}

// ---------------------------------------------------------------------------
// 連線 + IDLE 常駐（imapflow 閒置時自動進入 IDLE，新信觸發 'exists' 事件）
// ---------------------------------------------------------------------------
async function runOnce() {
  const client = new ImapFlow({
    host: IMAP_HOST,
    port: IMAP_PORT,
    secure: true,
    auth: { user: IMAP_USER, pass: IMAP_PASS },
    logger: false,
    // 拉長 socket 閒置容忍，減少（Kaspersky 掃描長連線造成的）false「Socket timeout」
    socketTimeout: Number(process.env.IMAP_SOCKET_TIMEOUT_MS || 180000),
    // 較頻繁地重發 IDLE，維持連線活性
    maxIdleTime: Number(process.env.IMAP_MAX_IDLE_MS || 240000),
  });

  await client.connect();
  const lock = await client.getMailboxLock('INBOX');

  // 用一個 promise 控制本次連線生命週期；任何「該重連」的訊號都呼叫 finish()
  let finish;
  const lifecycle = new Promise((resolve) => { finish = resolve; });
  let done = false;
  const end = (why) => {
    if (done) return;
    done = true;
    console.log(`[imap] 結束本次連線並重連：${why}`);
    finish();
  };

  client.on('error', (err) => end('連線錯誤: ' + err.message));
  client.on('close', () => end('連線已關閉'));

  let timer = null;
  try {
    console.log(`[imap] 已連線 ${IMAP_HOST} (${IMAP_USER})，INBOX 現有 ${client.mailbox.exists} 封`);

    // 連線/重連後先補掃：處理斷線期間到達、不會再觸發 'exists' 的新信
    await scanNewMail(client, '連線後補掃').catch((err) =>
      console.error('[imap] 補掃失敗:', err.message)
    );

    console.log(`[imap] IDLE 監聽中（定時補掃每 ${Math.round(BACKSTOP_MS / 1000)}s 當後盾），等待新信件...（Ctrl+C 結束）`);

    client.on('exists', (data) => {
      console.log(`[imap] 收到新信事件: ${data.prevCount} -> ${data.count}`);
      scanNewMail(client, 'exists 事件').catch((err) =>
        console.error('[imap] 抓取新信失敗:', err.message)
      );
    });

    // 定時補掃後盾 + 連線健康檢查：
    //  - 連線已死（usable=false）→ 強制重連，避免卡在殭屍狀態
    //  - 掃描報連線錯誤 → 同樣強制重連
    if (BACKSTOP_MS > 0) {
      timer = setInterval(() => {
        if (!client.usable) { end('偵測到連線不可用'); return; }
        scanNewMail(client, '定時補掃').catch((err) => {
          if (/not available|connection|closed|socket|timeout/i.test(err.message)) {
            end('掃描發現連線中斷: ' + err.message);
          } else {
            console.error('[imap] 定時補掃失敗:', err.message);
          }
        });
      }, BACKSTOP_MS);
    }

    // 常駐直到 end() 被呼叫（close / error / 連線不可用）
    await lifecycle;
  } finally {
    if (timer) clearInterval(timer);
    lock.release();
    // 確保連線真的關閉，讓下一輪乾淨重連
    try { await client.close(); } catch { /* 已關閉 */ }
  }
}

(async () => {
  let attempt = 0;
  for (;;) {
    try {
      await runOnce();
      attempt = 0; // 正常斷線，重置退避
    } catch (err) {
      console.error('[imap] 失敗:', err.message);
      // 認證錯誤直接結束，重試無意義
      if (err.authenticationFailed || /auth/i.test(err.message)) {
        console.error('[imap] 認證失敗：請確認 IMAP_USER / IMAP_APP_PASSWORD（需為應用程式密碼，非一般登入密碼）');
        process.exit(1);
      }
    }
    attempt++;
    const delaySec = Math.min(60, 5 * attempt);
    console.log(`[imap] ${delaySec}s 後重新連線（第 ${attempt} 次）...`);
    await new Promise((r) => setTimeout(r, delaySec * 1000));
  }
})();
