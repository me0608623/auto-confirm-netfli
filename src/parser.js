'use strict';

/**
 * 解析 Netflix 信件 HTML，篩出符合條件的候選 <a href>，並標記類型 type。
 *
 * 支援兩種狀況：
 *
 * ── 狀況一：household-confirm（更新主要位置，點「確認」按鈕）──
 *   1. 連結文字：是，這是我本人 / Yes, This Was Me / Confirm Update
 *   2. protocol=https，hostname=www.netflix.com|netflix.com
 *   3. pathname=/account/update-primary-location
 *   4. query: operation=update
 *   5. query: lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA
 *
 * ── 狀況二：travel-otp（取得存取碼，讀取頁面 OTP 後寄給自己）──
 *   1. 連結文字：取得存取碼 / 取得代碼 / Get Code / Get Access Code
 *   2. protocol=https，hostname=www.netflix.com|netflix.com
 *   3. pathname=/account/travel/verify
 *   4. query 須含：nftoken、messageGuid
 *
 * 注意：log 一律使用 maskUrl，不輸出完整 nftoken。
 */

const cheerio = require('cheerio');
const { maskUrl } = require('./gmail');

const ALLOWED_HOSTNAMES = ['www.netflix.com', 'netflix.com'];

const RULES = [
  {
    type: 'household-confirm',
    texts: ['是，這是我本人', 'yes, this was me', 'confirm update'],
    pathname: '/account/update-primary-location',
    query: { operation: 'update', lkid: 'UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA' },
    requiredParams: [],
  },
  {
    type: 'travel-otp',
    texts: ['取得存取碼', '取得代碼', 'get code', 'get access code'],
    pathname: '/account/travel/verify',
    query: {},
    requiredParams: ['nftoken', 'messageGuid'],
  },
];

function normalizeText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function textMatches(text, rule) {
  const norm = normalizeText(text);
  const lower = norm.toLowerCase();
  return rule.texts.some((t) => norm === t || lower === t.toLowerCase());
}

function urlMatches(href, rule) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (!ALLOWED_HOSTNAMES.includes(u.hostname.toLowerCase())) return false;
  if (u.pathname.replace(/\/+$/, '') !== rule.pathname) return false;
  for (const [k, v] of Object.entries(rule.query)) {
    if (u.searchParams.get(k) !== v) return false;
  }
  for (const p of rule.requiredParams) {
    if (!u.searchParams.get(p)) return false;
  }
  return true;
}

/** 回傳該連結符合的規則 type，皆不符則回 null */
function classify(href, text) {
  for (const rule of RULES) {
    if (textMatches(text, rule) && urlMatches(href, rule)) return rule.type;
  }
  return null;
}

/**
 * @param {string} html 信件 HTML
 * @returns {{ href: string, text: string, type: string }[]} 去重後的候選連結
 */
function findNetflixCandidates(html) {
  if (!html) return [];

  const $ = cheerio.load(html);
  const byHref = new Map();

  $('a[href]').each((_, el) => {
    const $a = $(el);
    const href = ($a.attr('href') || '').trim();
    const text = normalizeText($a.text());

    const type = classify(href, text);
    if (!type) return;

    if (!byHref.has(href)) {
      byHref.set(href, { href, text, type });
    }
  });

  const candidates = [...byHref.values()];
  for (const c of candidates) {
    console.log(`[parser] 候選連結 type=${c.type} text="${c.text}" url=${maskUrl(c.href)}`);
  }
  return candidates;
}

/** 向後相容：是否符合任一規則 */
function isCandidateUrl(href) {
  return RULES.some((rule) => urlMatches(href, rule));
}

module.exports = { findNetflixCandidates, isCandidateUrl, classify };
