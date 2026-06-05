'use strict';

// 用使用者提供的兩種真實 Netflix 信件片段驗證 parser
const assert = require('assert');
const { findNetflixCandidates } = require('../src/parser');

// ── 狀況一：household-confirm ──
const html1 = `<td><a href="https://www.netflix.com/account/update-primary-location?nftoken=Bgj6uevcAxLDATtju/VlmS+Gw9Z+AXnsZJb/pCi9GXF22N5S/wX5E8hGxdPDPx72vk+6s/x==&amp;g=22411528-ea42-478d-ae5c-60b15662ec21&amp;lnktrk=EVO&amp;operation=update&amp;lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA" target="_blank">是，這是我本人</a></td>`;

const c1 = findNetflixCandidates(html1);
assert.strictEqual(c1.length, 1, `狀況一應 1 個候選，實際 ${c1.length}`);
assert.strictEqual(c1[0].type, 'household-confirm');
assert.strictEqual(c1[0].text, '是，這是我本人');

// ── 狀況二：travel-otp ──
const html2 = `<td><a href="https://www.netflix.com/account/travel/verify?nftoken=Bgj6uevcAxLCATlLos+Uf1mrxlmfBZDQCg/QPPmsRYfo/uWYCTwpB2m2KDPdDUgS==&amp;messageGuid=d8461596-63d8-4ce4-8b19-4e248223b8a6" target="_blank">取得存取碼</a></td>`;

const c2 = findNetflixCandidates(html2);
assert.strictEqual(c2.length, 1, `狀況二應 1 個候選，實際 ${c2.length}`);
assert.strictEqual(c2[0].type, 'travel-otp');
assert.strictEqual(c2[0].text, '取得存取碼');
const u2 = new URL(c2[0].href);
assert.strictEqual(u2.pathname, '/account/travel/verify');
assert.ok(u2.searchParams.get('nftoken'), 'travel 應含 nftoken');
assert.ok(u2.searchParams.get('messageGuid'), 'travel 應含 messageGuid');

// ── travel 連結缺 messageGuid → 不應入選 ──
const html3 = `<a href="https://www.netflix.com/account/travel/verify?nftoken=abc">取得存取碼</a>`;
assert.strictEqual(findNetflixCandidates(html3).length, 0, '缺 messageGuid 不應入選');

// ── 文字不符（一般瀏覽連結）→ 不應入選 ──
const html4 = `<a href="https://www.netflix.com/account/travel/verify?nftoken=abc&messageGuid=x">看其他內容</a>`;
assert.strictEqual(findNetflixCandidates(html4).length, 0, '文字不符不應入選');

console.log('\nPASS: 狀況一 household-confirm、狀況二 travel-otp 分類正確，必要參數/文字過濾正確');
