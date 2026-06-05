'use strict';

// 煙霧測試：不需 Google 憑證，驗證 parser 篩選與 nftoken 遮蔽
const assert = require('assert');
const { findNetflixCandidates } = require('../src/parser');
const { maskUrl } = require('../src/gmail');

const FAKE_TOKEN = 'SECRETTOKEN1234567890ABCDEF';
const goodUrl = `https://www.netflix.com/account/update-primary-location?operation=update&lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA&nftoken=${FAKE_TOKEN}`;

const html = `
<html><body>
  <a href="${goodUrl}">是，這是我本人</a>
  <a href="https://evil.example.com/account/update-primary-location?operation=update&lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA">是，這是我本人</a>
  <a href="http://www.netflix.com/account/update-primary-location?operation=update&lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA">Yes, This Was Me</a>
  <a href="https://www.netflix.com/account/update-primary-location?operation=cancel&lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA">是，這是我本人</a>
  <a href="https://www.netflix.com/browse">看別的內容</a>
</body></html>`;

// 攔截 console.log，確認沒有任何 log 洩漏完整 token
const logs = [];
const origLog = console.log;
console.log = (...a) => { logs.push(a.join(' ')); origLog(...a); };

const candidates = findNetflixCandidates(html);
console.log = origLog;

// 1. 只有完全符合 6 條件的那個連結入選
assert.strictEqual(candidates.length, 1, `候選應為 1，實際 ${candidates.length}`);
assert.strictEqual(candidates[0].href, goodUrl);

// 2. 所有 log 不得包含完整 token
for (const line of logs) {
  assert.ok(!line.includes(FAKE_TOKEN), `log 洩漏完整 token: ${line}`);
}

// 3. maskUrl 直接驗證
const masked = maskUrl(goodUrl);
assert.ok(!masked.includes(FAKE_TOKEN), 'maskUrl 未遮蔽 token');
assert.ok(masked.includes('MASKED'), 'maskUrl 應含 MASKED 標記');

// 4. 兩個相同條件的候選 → 應為 2（server 端會因 ≠1 停止）
const dupHtml = `<a href="${goodUrl}">是，這是我本人</a><a href="${goodUrl.replace('nftoken=S', 'nftoken=X')}">Confirm Update</a>`;
const dup = findNetflixCandidates(dupHtml);
assert.strictEqual(dup.length, 2, `重複候選應為 2，實際 ${dup.length}`);

console.log('\nPASS: 6 條件過濾、唯一候選、token 遮蔽、多候選計數 全部正確');
