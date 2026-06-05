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
// 抓取新到的信（序號 prevCount+1 起），以 uidValidity:uid 去重
// ---------------------------------------------------------------------------
async function handleNewMail(client, fromSeq) {
  const uidValidity = String(client.mailbox.uidValidity);
  const state = loadState();
  const processed = new Set(state.processedMessageIds || []);

  for await (const msg of client.fetch(`${fromSeq}:*`, { uid: true, source: true })) {
    const dedupKey = `imap:${uidValidity}:${msg.uid}`;
    if (processed.has(dedupKey)) continue;

    processed.add(dedupKey);
    state.processedMessageIds.push(dedupKey);
    saveState(state);

    const source = msg.source;
    enqueue(() => processMessage(dedupKey, source));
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
  });

  client.on('error', (err) => console.error('[imap] 連線錯誤:', err.message));

  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    console.log(`[imap] 已連線 ${IMAP_HOST} (${IMAP_USER})，INBOX 現有 ${client.mailbox.exists} 封`);
    console.log('[imap] IDLE 監聽中，等待新信件...（Ctrl+C 結束）');

    client.on('exists', (data) => {
      const fromSeq = (data.prevCount || 0) + 1;
      console.log(`[imap] 收到新信事件: ${data.prevCount} -> ${data.count}`);
      handleNewMail(client, fromSeq).catch((err) =>
        console.error('[imap] 抓取新信失敗:', err.message)
      );
    });

    // 常駐直到連線關閉（斷線由外層重連）
    await new Promise((resolve) => client.once('close', resolve));
    console.log('[imap] 連線已關閉');
  } finally {
    lock.release();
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
