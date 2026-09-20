'use strict';

const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { maskUrl } = require('./gmail');
const { isCandidateUrl } = require('./parser');
const { withDeadline } = require('./deadline');

const STATE = path.join(__dirname, '..', 'data', 'netflix-state.json');
// Explicit aliases only: never match arbitrary account/payment "update" buttons.
const CONFIRM = /^(confirm(?: update(?: (?:your )?netflix household)?)?|確認更新(?:\s*(?:Netflix\s*)?同戶裝置)?|確認|更新|yes,\s*this was me|是，這是我本人)$/i;
// A click or HTTP 200 is insufficient: require positive confirmation text.
const SUCCESS = /^(?:(?:your\s+)?netflix household (?:has been|is now|was) updated|you(?:'ve| have) (?:successfully )?(?:updated|confirmed) your netflix household|(?:已成功更新|已更新|已確認)(?:您的|你的)?\s*(?:Netflix\s*)?同戶裝置|(?:您的|你的)?\s*(?:Netflix\s*)?同戶裝置(?:已成功更新|已更新|更新成功|已確認))$/i;
const FAILURE = /^(?:something went wrong|(?:this |the |your )?link (?:has )?expired|(?:we (?:are |were )?)?unable to (?:update|confirm)(?: your)? netflix household|(?:此|這個)?連結已過期|發生錯誤|更新失敗|無法更新(?:\s*Netflix\s*同戶裝置)?)$/i;
function classifyEvidence(text) {
  const sentences = String(text).split(/[\r\n.!?。！？]+/).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const success = sentences.some(s => SUCCESS.test(s));
  const failure = sentences.some(s => FAILURE.test(s));
  return { success, failure };
}
let browserPromise;

async function warmBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({ headless: process.env.HEADLESS !== 'false', timeout: 15000 })
      .then(browser => {
        browser.on('disconnected', () => { browserPromise = null; });
        return browser;
      }).catch(error => { browserPromise = null; throw error; });
  }
  return browserPromise;
}

async function closeBrowser() {
  const pending = browserPromise;
  browserPromise = null;
  if (pending) await (await pending).close();
}

function allowedPage(url) {
  try { const u = new URL(url); return u.protocol === 'https:' && ['netflix.com', 'www.netflix.com'].includes(u.hostname); }
  catch { return false; }
}

async function withPage(url, operation, options = {}) {
  if (!isCandidateUrl(url)) throw new Error('URL does not satisfy deterministic Netflix rules');
  const browser = await warmBrowser();
  const context = await browser.newContext({ locale: 'zh-TW', timezoneId: 'Asia/Taipei',
    ...(fs.existsSync(STATE) ? { storageState: STATE } : {}) });
  const budget = options.timeoutMs || Number(process.env.BROWSER_JOB_TIMEOUT_MS || 20000);
  context.setDefaultTimeout(Math.min(budget, 4000));
  context.setDefaultNavigationTimeout(budget);
  try {
    return await withDeadline(async () => {
      await context.route('**/*', route => {
        if (route.request().isNavigationRequest() && !allowedPage(route.request().url())) return route.abort();
        return route.continue();
      });
      if (options.prepareContext) await options.prepareContext(context);
      const page = await context.newPage();
      const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
      if (response && response.status() >= 400) throw new Error(`Netflix HTTP ${response.status()}`);
      return operation(page);
    }, budget, () => context.close(), 'browser job');
  } finally {
    await withDeadline(() => context.close(), 2000, () => browser.close(), 'browser cleanup').catch(() => {});
  }
}

async function confirmPage(page, { onAction = () => {} } = {}) {
  let clickCount = 0;
  const attemptedSteps = new Set();
  for (;;) {
    const finalUrl = maskUrl(page.url());
    if (!allowedPage(page.url())) throw new Error('Unexpected verification destination');
    if (/\/login(?:[/?]|$)/i.test(page.url())) return { verified: false, needLogin: true, clickCount, finalUrl };
    const main = page.getByRole('main').first();
    const region = await main.isVisible() ? main : page.locator('body');
    const evidence = classifyEvidence(await region.innerText());
    if (evidence.failure) return { verified: false, status: 'needs_review',
      reason: evidence.success ? 'conflicting-page-evidence' : 'page-error-or-expired-link', clickCount, finalUrl };
    if (evidence.success) return { verified: true, clicked: clickCount > 0, clickCount, pageHealthy: true, finalUrl, verifiedAt: Date.now() };
    if (clickCount >= 4) return { verified: false, status: 'needs_review', reason: 'confirmation-step-limit', clickCount, finalUrl };
    const buttons = region.getByRole('button', { name: CONFIRM });
    const visible = [];
    for (const button of await buttons.all()) {
      if (await button.isVisible() && await button.isEnabled()) visible.push(button);
    }
    if (visible.length > 1) return { verified: false, status: 'needs_review', reason: 'ambiguous-confirmation-buttons', clickCount, finalUrl };
    if (visible.length === 1) {
      const button = visible[0];
      const label = ((await button.getAttribute('aria-label')) || await button.innerText()).replace(/\s+/g, ' ').trim().toLowerCase();
      // Require a semantic step change, not just a replacement DOM node. This also
      // prevents React rerenders from causing the same action to be clicked twice.
      const headings = await region.locator('h1:visible,h2:visible,[role="heading"]:visible').allTextContents();
      const step = JSON.stringify([page.url(), label, headings.map(s => s.replace(/\s+/g, ' ').trim())]);
      if (!attemptedSteps.has(step)) {
        attemptedSteps.add(step);
        onAction();
        await button.click({ noWaitAfter: true });
        clickCount++;
      }
    }
    await page.waitForTimeout(50);
  }
}

function openAndConfirm(url, options = {}) {
  return withPage(url, page => confirmPage(page, options), options);
}

function openAndGetOtp(url, options = {}) {
  return withPage(url, async page => {
    if (/\/login(?:[/?]|$)/i.test(page.url())) return { code: null, needLogin: true, verified: false, finalUrl: maskUrl(page.url()) };
    const otp = page.locator('[data-uia="travel-verification-otp"], .challenge-code').first();
    await otp.waitFor({ state: 'visible' });
    const code = (await otp.innerText()).replace(/\s+/g, '');
    if (!/^\d{4,8}$/.test(code)) return { code: null, verified: false, status: 'needs_review', reason: 'invalid-otp' };
    return { code, verified: true, verifiedAt: Date.now(), finalUrl: maskUrl(page.url()) };
  }, options);
}

module.exports = { openAndConfirm, openAndGetOtp, warmBrowser, closeBrowser, confirmPage, classifyEvidence };
