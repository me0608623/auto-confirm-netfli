'use strict';

/**
 * 全自動 Netflix email 登入碼登入（無需手動）。
 *
 *   npm run netflix-login-auto
 *
 * 流程（對應使用者描述）：
 *   1. 開啟 Netflix 登入頁
 *   2. 填入 email（NETFLIX_EMAIL，預設取 IMAP_USER）→ 按「繼續」
 *      - 若出現「抱歉，出現問題。請過幾分鐘後再試一次」紅色橫幅 → 重填 email 再繼續（重試）
 *   3. Netflix 自動寄出「Netflix：您的登入碼」信 → 本程式以 IMAP 自動收信抽出 4 位碼
 *   4. 自動把碼填入登入頁 PIN 欄 → 完成登入
 *   5. 偵測登入成功（進 /browse 等）→ 存 data/netflix-state.json
 *
 * 安全限制（沿用專案規格）：
 *   - 不用 XPath、不用座標點擊，只用 data-uia / role / 可見文字定位
 *   - 不在 log 印出完整登入碼以外的敏感 token
 *   - 帳密一律不由程式輸入；本流程走 email 一次性登入碼，不需密碼
 *
 * 預設「有頭」模式：Netflix 登入頁受 reCAPTCHA 保護，必要時可人工介入。
 * 設 HEADLESS_LOGIN=true 可改無頭（風險：可能被 reCAPTCHA challenge 卡住）。
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const fs = require('fs');
const { chromium } = require('playwright');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { getSecret } = require('./secrets');

const STATE_FILE = path.join(__dirname, '..', 'data', 'netflix-state.json');
const LOGIN_URL = 'https://www.netflix.com/login';

const EMAIL = process.env.NETFLIX_EMAIL || process.env.IMAP_USER;
const IMAP_HOST = process.env.IMAP_HOST || 'imap.gmail.com';
const IMAP_PORT = Number(process.env.IMAP_PORT || 993);
const IMAP_USER = process.env.IMAP_USER;
const IMAP_PASS = getSecret('IMAP_APP_PASSWORD').replace(/\s+/g, '');

const HEADLESS_DEFAULT = String(process.env.HEADLESS_LOGIN || 'false').toLowerCase() === 'true';
const EMAIL_RETRY_MAX = Number(process.env.LOGIN_EMAIL_RETRY || 5);
const CODE_WAIT_MS = Number(process.env.LOGIN_CODE_WAIT_MS || 120000); // 等碼最久 2 分鐘
const CODE_POLL_MS = Number(process.env.LOGIN_CODE_POLL_MS || 5000);

if (!EMAIL || !IMAP_USER || !IMAP_PASS) {
  console.error('[auto-login] 缺少 NETFLIX_EMAIL/IMAP_USER 或 IMAP_APP_PASSWORD，請設定 .env');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 從「Netflix：您的登入碼」信抽出 4 位登入碼（精準版，避免抓到 URL/email 裡的數字）
// 信件內文格式：「輸入此代碼登入 輸入此代碼登入 2201 請在裝置上輸入上方代碼登入 ...」
// ---------------------------------------------------------------------------
function extractSignInCode(text) {
  const t = (text || '').replace(/[ ⁠​]/g, ' '); // nbsp / word-joiner / zwsp
  let m = t.match(/輸入此代碼登入[\s\S]{0,60}?(?<!\d)(\d{4})(?!\d)/);
  if (m) return m[1];
  m = t.match(/(?<!\d)(\d{4})(?!\d)[\s\S]{0,30}?(請在裝置上輸入上方代碼|enter (this|the) code)/i);
  if (m) return m[1];
  m = t.match(/(enter (?:this|the) (?:sign-in )?code[\s\S]{0,60}?)(?<!\d)(\d{4})(?!\d)/i);
  if (m) return m[2];
  return null;
}

// ---------------------------------------------------------------------------
// 連 IMAP，輪詢「sinceMs 之後寄達」的最新「您的登入碼」信，抽出 4 位碼
// ---------------------------------------------------------------------------
async function fetchLatestCodeSince(sinceMs) {
  const client = new ImapFlow({
    host: IMAP_HOST, port: IMAP_PORT, secure: true,
    auth: { user: IMAP_USER, pass: IMAP_PASS }, logger: false,
    socketTimeout: 30000,
  });
  let connectionError;
  client.on('error', error => { connectionError = error; });
  const deadline = setTimeout(() => { try { client.close(); } catch {} }, 15000);
  let lock;
  try {
    await client.connect();
    if (connectionError) throw connectionError;
    lock = await client.getMailboxLock('INBOX');
    const since = new Date(sinceMs - 60 * 1000); // IMAP since 以日為粒度，放寬抓回，再用 date 精篩
    const uids = await client.search({ from: 'netflix', since }, { uid: true });
    if (!uids || !uids.length) return null;

    let best = null; // { code, date }
    for (const uid of uids.slice(-8).reverse()) {
      const msg = await client.fetchOne(uid, { source: true }, { uid: true });
      const parsed = await simpleParser(msg.source);
      const subject = parsed.subject || '';
      if (!/登入碼|sign-?in code/i.test(subject)) continue;
      const dt = parsed.date ? parsed.date.getTime() : 0;
      if (dt < sinceMs - 5000) continue; // 必須是這次觸發之後寄達的新信
      const code = extractSignInCode((parsed.text || '') + ' ' + subject);
      if (code && (!best || dt > best.date)) best = { code, date: dt };
    }
    return best ? best.code : null;
  } finally {
    clearTimeout(deadline);
    if (lock) lock.release();
    try { client.close(); } catch {}
  }
}

async function waitForCode(sinceMs) {
  const deadline = Date.now() + CODE_WAIT_MS;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    try {
      const code = await fetchLatestCodeSince(sinceMs);
      if (code) {
        console.log(`[auto-login] ✅ 已從信箱取得登入碼：${String(code).slice(0, 2)}**`);
        return code;
      }
    } catch (e) {
      console.warn(`[auto-login] 收信第 ${attempt} 次失敗（將重試）：${e.message}`);
    }
    console.log(`[auto-login] 尚未收到登入碼，${Math.round(CODE_POLL_MS / 1000)}s 後再查（已等 ${Math.round((Date.now() - (deadline - CODE_WAIT_MS)) / 1000)}s）`);
    await sleep(CODE_POLL_MS);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 頁面輔助
// ---------------------------------------------------------------------------
async function hasErrorBanner(page) {
  const txt = await page.locator('body').innerText().catch(() => '');
  return /抱歉，出現問題|出现问题|請過幾分鐘後再試|something went wrong/i.test(txt);
}

async function onOtpPage(page) {
  return (await page.locator('input[name="challengeOtp"], [data-uia="pin-entry"]').count()) > 0;
}

function isLoggedInByUrl(page) {
  let u;
  try { u = new URL(page.url()); } catch { return false; }
  if (!/(^|\.)netflix\.com$/i.test(u.hostname)) return false;
  if (/\/login/i.test(u.pathname)) return false;
  return /^\/(browse|profiles|account|youraccount)/i.test(u.pathname);
}

async function fillEmailAndContinue(page) {
  const field = page.locator('[data-uia="field-userLoginId"], input[name="userLoginId"]').first();
  await field.waitFor({ state: 'visible', timeout: 20000 });
  await field.fill('');
  await field.fill(EMAIL);
  const cont = page.locator('[data-uia="continue-button"], button[type="submit"]').first();
  await cont.click();
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  await sleep(2500);
}

async function typePin(page, code) {
  // 分格 PIN：聚焦第一格後逐字輸入，輸入時會自動跳下一格
  const pin = page.locator('input[name="challengeOtp"], [data-uia="pin-entry"]').first();
  await pin.waitFor({ state: 'visible', timeout: 10000 });
  await pin.click();
  for (const ch of code) {
    await page.keyboard.type(ch);
    await sleep(150);
  }
  // 有些版型需手動送出
  const submit = page.locator('[data-uia="login-submit-button"], button[type="submit"]').first();
  if (await submit.count()) {
    await submit.click().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 主流程：可被其他模組直接呼叫（watcher 自動重登用）。
// 成功回傳 true，失敗丟例外。一次只允許一個登入在跑（避免並發開多瀏覽器）。
// ---------------------------------------------------------------------------
let loginInFlight = null;

async function autoLogin(opts = {}) {
  if (loginInFlight) {
    console.log('[auto-login] 已有登入流程進行中，沿用同一個');
    return loginInFlight;
  }
  loginInFlight = doAutoLogin(opts).finally(() => { loginInFlight = null; });
  return loginInFlight;
}

async function doAutoLogin(opts = {}) {
  const headless = opts.headless != null ? opts.headless : HEADLESS_DEFAULT;
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  console.log(`[auto-login] 開始自動登入（email=${EMAIL}, headless=${headless}）`);

  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();

  try {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    await sleep(1500);

    // 記錄觸發時間，之後只接受此刻之後寄達的登入碼信
    const triggerMs = Date.now();

    // 步驟 2：填 email + 繼續，遇錯誤橫幅自動重填重試
    let reachedOtp = false;
    for (let attempt = 1; attempt <= EMAIL_RETRY_MAX; attempt++) {
      console.log(`[auto-login] 第 ${attempt} 次填入 email 並按「繼續」`);
      await fillEmailAndContinue(page);

      if (await onOtpPage(page)) { reachedOtp = true; break; }

      if (await hasErrorBanner(page)) {
        console.warn('[auto-login] 偵測到「抱歉，出現問題」橫幅，重填 email 再試…');
        await sleep(2000);
        // 若被退回登入頁，迴圈下一輪會重填；否則嘗試導回登入頁
        if (!(await page.locator('[data-uia="field-userLoginId"], input[name="userLoginId"]').count())) {
          await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await sleep(1500);
        }
        continue;
      }

      // 沒到 OTP 頁也沒錯誤橫幅：可能停在密碼頁，找「登入碼」入口改走 email 碼
      const codeLink = page.getByText(/登入碼|sign-?in code|改用.*碼|透過電子郵件|email.*code/i).first();
      if (await codeLink.count()) {
        console.log('[auto-login] 點擊「使用登入碼」入口…');
        await codeLink.click().catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
        await sleep(2500);
        if (await onOtpPage(page)) { reachedOtp = true; break; }
      }
      await sleep(1500);
    }

    if (!reachedOtp) {
      throw new Error('多次嘗試仍未進到「輸入登入碼」頁（可能 reCAPTCHA 卡住或版型改變）。請改用 npm run netflix-login 手動登入。');
    }
    console.log('[auto-login] 已進到「請輸入登入碼」頁，開始等信箱的登入碼…');

    // 步驟 3：等 IMAP 收登入碼
    let code = await waitForCode(triggerMs);

    // 沒收到 → 點「重新傳送」再等一次
    if (!code) {
      const resend = page.getByText(/重新傳送|重新发送|resend|沒收到/i).first();
      if (await resend.count()) {
        console.log('[auto-login] 未收到碼，點「重新傳送」後再等一次…');
        await resend.click().catch(() => {});
        await sleep(3000);
        code = await waitForCode(Date.now());
      }
    }
    if (!code) {
      throw new Error('等候逾時仍未收到 Netflix 登入碼。請確認信箱可收 Netflix 信，或改用手動登入。');
    }

    // 步驟 4：填碼
    console.log('[auto-login] 自動填入登入碼…');
    await typePin(page, code);

    // 步驟 5：等登入成功
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (isLoggedInByUrl(page)) break;
      // 可能出現「信任此裝置 / 記住」之類，點允許/繼續
      const cont = page.getByRole('button', { name: /記住|信任|繼續|continue|是|got it|了解/i }).first();
      if (await cont.count()) { await cont.click().catch(() => {}); }
      await sleep(2000);
    }

    if (!isLoggedInByUrl(page)) {
      const body = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
      throw new Error(`填碼後未偵測到登入成功（url=${page.url()}）。頁面：${body}`);
    }

    await sleep(1500); // 等 cookie 寫齊
    await context.storageState({ path: STATE_FILE });
    console.log(`[auto-login] ✅ 登入成功（${page.url()}），已存登入狀態到 ${STATE_FILE}`);
    return true;
  } finally {
    await browser.close();
  }
}

module.exports = { autoLogin };

// 直接執行（npm run netflix-login-auto）才跑；被 require 時只匯出 autoLogin
if (require.main === module) {
  autoLogin().catch((e) => {
    console.error('[auto-login] 失敗:', e.message);
    process.exit(1);
  });
}
