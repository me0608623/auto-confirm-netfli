'use strict';

/**
 * 驗證 data/netflix-state.json 的登入狀態是否有效：
 * 以該狀態開 /account，若沒被導向 /login 即代表已登入。
 *   node --use-system-ca test/verify-login.js
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const fs = require('fs');
const { chromium } = require('playwright');

const STATE = path.join(__dirname, '..', 'data', 'netflix-state.json');

(async () => {
  if (!fs.existsSync(STATE)) {
    console.error('找不到 data/netflix-state.json，請先 npm run netflix-login');
    process.exit(1);
  }
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ storageState: STATE });
  const page = await context.newPage();
  try {
    await page.goto('https://www.netflix.com/account', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    const url = page.url();
    const loggedIn = /netflix\.com\/(account|youraccount)/i.test(url) && !/\/login/i.test(url);
    console.log('最終網址:', url.replace(/[?#].*$/, ''));
    console.log('頁面標題:', await page.title());
    console.log(loggedIn ? '✅ 登入狀態有效（停在帳號頁，未被導向登入）' : '❌ 登入狀態無效（被導向登入頁）');
    await page.screenshot({ path: path.join(__dirname, '..', 'logs', 'verify-login.png') });
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error('失敗:', e.message); process.exit(1); });
