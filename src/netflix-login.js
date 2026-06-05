'use strict';

/**
 * 開啟有頭瀏覽器讓你「手動登入 Netflix」（含用 Google 登入），
 * 自動偵測登入成功（NetflixId cookie 出現）後，把 session 存成
 * data/netflix-state.json，供 browser.js 之後以已登入狀態自動操作。
 *
 *   npm run netflix-login
 *
 * 注意：
 *  - 本腳本不會、也不該替你輸入帳密；請你本人在開啟的視窗中登入。
 *  - data/netflix-state.json 含登入憑證，已被 .gitignore 排除，勿外流。
 *  - 一律有頭模式。預設最多等候 10 分鐘讓你完成登入。
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const fs = require('fs');
const { chromium } = require('playwright');

const STATE_FILE = path.join(__dirname, '..', 'data', 'netflix-state.json');
const LOGIN_URL = 'https://www.netflix.com/login';
const TIMEOUT_MS = Number(process.env.LOGIN_TIMEOUT_MS || 10 * 60 * 1000);
const POLL_MS = 5000;

/**
 * 溫和偵測：只看使用者目前所在頁面的網址，不額外對 Netflix 發請求
 * （避免被當成自動化活動而報錯）。登入後會落在 /browse、/profiles 或帳號頁。
 */
function isLoggedInByUrl(page) {
  let u;
  try {
    u = new URL(page.url());
  } catch {
    return false;
  }
  if (!/(^|\.)netflix\.com$/i.test(u.hostname)) return false; // 還在 Google OAuth 等頁面
  if (/\/login/i.test(u.pathname)) return false;
  return /^\/(browse|profiles|account|youraccount)/i.test(u.pathname);
}

(async () => {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();

  try {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

    console.log('\n========================================================');
    console.log(' 請在剛開啟的瀏覽器視窗中「手動登入 Netflix」');
    console.log(' 你可用「Sign in with Google / 用 Google 登入」走 Gmail 帳號');
    console.log(' 登入成功後本程式會自動偵測並儲存，不需回來按任何鍵');
    console.log(` （最多等候 ${Math.round(TIMEOUT_MS / 60000)} 分鐘）`);
    console.log('========================================================\n');

    const start = process.hrtime.bigint();
    const limitNs = BigInt(TIMEOUT_MS) * 1000000n;

    for (;;) {
      if (isLoggedInByUrl(page)) {
        // 進到登入後區域，稍等讓 cookie 寫齊再存檔
        await page.waitForTimeout(1500);
        await context.storageState({ path: STATE_FILE });
        console.log(`\n[netflix-login] ✅ 偵測到登入成功（${page.url()}），已儲存登入狀態到 ${STATE_FILE}`);
        console.log('[netflix-login] 之後 watcher 收到真實 Netflix 信時，會以此登入狀態自動操作。');
        break;
      }
      if (process.hrtime.bigint() - start > limitNs) {
        console.error('\n[netflix-login] ⏰ 等候逾時，仍未偵測到登入。請重新執行 npm run netflix-login。');
        process.exitCode = 1;
        break;
      }
      await page.waitForTimeout(POLL_MS);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error('[netflix-login] 失敗:', e.message);
  process.exit(1);
});
