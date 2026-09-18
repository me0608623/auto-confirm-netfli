'use strict';

/**
 * 以 Playwright 開啟候選 Netflix 連結。
 *
 * 安全限制：
 *  - 不使用 XPath
 *  - 不使用座標點擊
 *  - 僅以 accessibility role / 可見文字定位（getByRole / getByText）
 *  - 所有 log 透過 maskUrl 遮蔽 token
 *
 * 擬真（降低被判定為機器人）：
 *  - context 帶 zh-TW 語系、Asia/Taipei 時區、一般視窗大小、非 headless 的 UA
 *  - 載入後、點擊前、多步驟之間插入「隨機人性化延遲」（可用 .env 調整）
 *
 * 第二頁若出現 Confirm Update / Confirm / 確認 / 更新 按鈕 → 自動點擊。
 */

const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { maskUrl } = require('./gmail');

const CONFIRM_BUTTON_RE = /(confirm\s*update|^\s*confirm\s*$|確認更新|確認|更新|yes,\s*this\s*was\s*me|是，這是我本人)/i;
const NETFLIX_STATE = path.join(__dirname, '..', 'data', 'netflix-state.json');

// 隨機延遲範圍（毫秒），可用 .env 覆寫
const DELAY_MIN_MS = Number(process.env.DELAY_MIN_MS || 2500);
const DELAY_MAX_MS = Number(process.env.DELAY_MAX_MS || 6500);
// 點擊前的「猶豫」較短
const CLICK_PAUSE_MIN_MS = Number(process.env.CLICK_PAUSE_MIN_MS || 800);
const CLICK_PAUSE_MAX_MS = Number(process.env.CLICK_PAUSE_MAX_MS || 2200);

const REALISTIC_UA =
  process.env.BROWSER_UA ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

function rand(min, max) {
  return Math.floor(min + Math.random() * Math.max(0, max - min));
}

// 隨機人性化延遲
async function humanDelay(page, reason, min = DELAY_MIN_MS, max = DELAY_MAX_MS) {
  const ms = rand(min, max);
  console.log(`[browser] 延遲 ${ms}ms（${reason}）`);
  await page.waitForTimeout(ms);
}

// 建立帶擬真設定 + 登入狀態的 context options
function buildContextOptions() {
  const opts = {
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    viewport: { width: 1280, height: 800 },
    userAgent: REALISTIC_UA,
  };
  if (fs.existsSync(NETFLIX_STATE)) {
    opts.storageState = NETFLIX_STATE;
    console.log('[browser] 已載入 Netflix 登入狀態 (data/netflix-state.json)');
  } else {
    console.warn('[browser] 找不到 data/netflix-state.json，未登入將被導向登入頁；請先執行 npm run netflix-login');
  }
  return opts;
}

// 設了 SHOT_DIR 才截圖（除錯用），正式運作不設此變數即不截圖
async function maybeShot(page, name) {
  const dir = process.env.SHOT_DIR;
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, name), fullPage: true });
    console.log(`[browser] 截圖: ${name}`);
  } catch (e) {
    console.warn('[browser] 截圖失敗:', e.message);
  }
}

async function openAndConfirm(candidateUrl) {
  const headless = String(process.env.HEADLESS || 'true').toLowerCase() !== 'false';
  console.log(`[browser] 開啟候選連結 (headless=${headless}): ${maskUrl(candidateUrl)}`);

  const browser = await chromium.launch({ headless });
  const context = await browser.newContext(buildContextOptions());
  const page = await context.newPage();

  try {
    await page.goto(candidateUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // Netflix 頁面持續打 beacon，networkidle 常等好幾十秒才逾時；短等即可，
    // 後面的 waitFor(confirmButton) 才是真正的就緒判斷
    await page.waitForLoadState('networkidle', { timeout: Number(process.env.BROWSER_NETWORK_IDLE_TIMEOUT_MS || 1500) }).catch(() => {});
    console.log(`[browser] 已載入: ${maskUrl(page.url())}`);

    // 被導向登入頁 = 登入狀態不存在或已過期，無法確認
    if (/\/login/i.test(page.url())) {
      console.warn('[browser] 被導向 Netflix 登入頁：登入狀態缺失或過期，請重新執行 npm run netflix-login');
      return { clicked: false, clickCount: 0, finalUrl: maskUrl(page.url()), needLogin: true };
    }

    // 載入後先「讀」一段時間，像真人瀏覽
    await humanDelay(page, '載入後閱讀頁面');

    // 多步驟：點完第一個確認按鈕後，可能出現跳轉頁（第二頁）仍有
    // Confirm Update / Confirm / 確認 / 更新 按鈕，需繼續點，直到沒有為止。
    const MAX_STEPS = 4;
    let clickCount = 0;

    for (let step = 0; step < MAX_STEPS; step++) {
      // 每一步都先檢查是否被導向登入頁
      if (/\/login/i.test(page.url())) {
        console.warn('[browser] 過程中被導向登入頁：登入狀態過期，請重新執行 npm run netflix-login');
        return { clicked: clickCount > 0, clickCount, finalUrl: maskUrl(page.url()), needLogin: true };
      }

      // 以 role 定位（涵蓋 <button> 與 role="button"），不用 XPath / 座標
      const confirmButton = page.getByRole('button', { name: CONFIRM_BUTTON_RE }).first();
      const urlBefore = page.url();

      try {
        // 第一步給較長等待；後續頁面給較短等待
        await confirmButton.waitFor({ state: 'visible', timeout: step === 0 ? 20000 : 8000 });
      } catch {
        if (step === 0) console.log('[browser] 未出現確認按鈕（可能已直接完成更新）');
        else console.log(`[browser] 第 ${step + 1} 頁無更多確認按鈕，流程結束`);
        break;
      }

      const label = (await confirmButton.innerText()).trim();
      await maybeShot(page, `household-step${step + 1}-before.png`);

      // 後續步驟（跳轉頁）先讀一下再動作
      if (step > 0) await humanDelay(page, `第 ${step + 1} 頁載入後閱讀`);
      // 點擊前的猶豫
      await humanDelay(page, '點擊前停頓', CLICK_PAUSE_MIN_MS, CLICK_PAUSE_MAX_MS);

      // hover 後再點，較接近真人
      await confirmButton.hover().catch(() => {});
      console.log(`[browser] 第 ${step + 1} 步：找到按鈕 "${label}"，自動點擊`);
      await confirmButton.click(); // Playwright 元素點擊，非座標點擊
      clickCount++;
      await page.waitForLoadState('networkidle', { timeout: Number(process.env.BROWSER_NETWORK_IDLE_TIMEOUT_MS || 1500) }).catch(() => {});
      console.log(`[browser] 點擊後頁面: ${maskUrl(page.url())}`);
      await maybeShot(page, `household-step${step + 1}-after.png`);

      // 若網址未變且按鈕已消失，下一輪 waitFor 會逾時自然結束
      if (page.url() === urlBefore) {
        await page.waitForTimeout(Number(process.env.SPA_TRANSITION_WAIT_MS || 400)); // 給 SPA 轉場一點時間
      }
    }

    const finalUrl = page.url();
    const finalBody = await page.locator('body').innerText().catch(() => '');
    const pageHealthy = clickCount > 0 && /^https:\/\/(www\.)?netflix\.com\//i.test(finalUrl)
      && !/something went wrong|unable|try again|錯誤|失敗|無法/i.test(finalBody);
    console.log(`[browser] 確認流程完成，共點擊 ${clickCount} 次，頁面狀態=${pageHealthy ? 'healthy' : '需人工確認'}`);
    return { clicked: clickCount > 0, clickCount, pageHealthy, finalUrl: maskUrl(finalUrl) };
  } finally {
    await browser.close();
  }
}

/**
 * 狀況二：開啟 travel/verify 連結，讀取頁面上的 OTP 代碼並回傳。
 * 不點任何按鈕，只擷取代碼。需已登入（否則被導向 /login）。
 */
async function openAndGetOtp(candidateUrl) {
  const headless = String(process.env.HEADLESS || 'true').toLowerCase() !== 'false';
  console.log(`[browser] (travel-otp) 開啟連結 (headless=${headless}): ${maskUrl(candidateUrl)}`);

  const browser = await chromium.launch({ headless });
  const context = await browser.newContext(buildContextOptions());
  const page = await context.newPage();

  try {
    await page.goto(candidateUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    console.log(`[browser] 已載入: ${maskUrl(page.url())}`);

    if (/\/login/i.test(page.url())) {
      console.warn('[browser] 被導向 Netflix 登入頁：登入狀態缺失或過期，請重新執行 npm run netflix-login');
      return { code: null, finalUrl: maskUrl(page.url()), needLogin: true };
    }

    // 載入後先「讀」一段時間再擷取代碼
    await humanDelay(page, '載入後閱讀頁面');

    // 以 data-uia 屬性定位 OTP（非 XPath、非座標）；備援用 .challenge-code
    const otpLocator = page
      .locator('[data-uia="travel-verification-otp"], .challenge-code')
      .first();
    await otpLocator.waitFor({ state: 'visible', timeout: 20000 });
    const rawCode = (await otpLocator.innerText()).trim();
    const code = rawCode.replace(/\s+/g, '');
    if (!/^\d{4,8}$/.test(code)) {
      console.warn('[browser] OTP 內容不是預期的 4–8 位數字，拒絕寄出');
      return { code: null, invalidCode: true, finalUrl: maskUrl(page.url()) };
    }
    console.log(`[browser] 取得 OTP 代碼：${code.slice(0, 2)}**`);
    return { code, finalUrl: maskUrl(page.url()) };
  } finally {
    await browser.close();
  }
}

module.exports = { openAndConfirm, openAndGetOtp };
