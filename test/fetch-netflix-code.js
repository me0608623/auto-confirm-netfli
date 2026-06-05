'use strict';

/**
 * 一次性：用 IMAP 抓最近的 Netflix 來信，解析出登入/驗證碼並印出。
 *   node --use-system-ca test/fetch-netflix-code.js
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

const USER = process.env.IMAP_USER;
const PASS = (process.env.IMAP_APP_PASSWORD || '').replace(/\s+/g, '');

function extractCodes(text) {
  const t = (text || '').replace(/ /g, ' ');
  const found = new Set();
  // 4~8 碼、前後非數字的獨立數字（驗證碼常見 4~6 位）
  const re = /(?<!\d)(\d{4,8})(?!\d)/g;
  let m;
  while ((m = re.exec(t))) found.add(m[1]);
  return [...found];
}

(async () => {
  const client = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true,
    auth: { user: USER, pass: PASS }, logger: false,
  });
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    // 最近 1 小時內、寄件者含 netflix 的信
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const uids = await client.search({ from: 'netflix', since }, { uid: true });
    if (!uids || !uids.length) {
      console.log('[fetch] 最近 1 小時內找不到 Netflix 來信。可能尚未寄達，稍候再試。');
      return;
    }
    const lastUids = uids.slice(-3); // 取最新 3 封
    console.log(`[fetch] 找到 ${uids.length} 封 Netflix 來信，檢視最新 ${lastUids.length} 封：\n`);

    for (const uid of lastUids.reverse()) {
      const msg = await client.fetchOne(uid, { source: true, envelope: true }, { uid: true });
      const parsed = await simpleParser(msg.source);
      const subject = parsed.subject || '(無主旨)';
      const date = parsed.date ? parsed.date.toISOString() : '';
      const text = parsed.text || '';
      const codes = extractCodes(text + ' ' + subject);
      console.log('────────────────────────────────────────');
      console.log('主旨:', subject);
      console.log('時間:', date);
      console.log('可能的代碼:', codes.length ? codes.join(' , ') : '(未在純文字內找到，見下方摘要)');
      const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 200);
      console.log('內文摘要:', snippet || '(無純文字內文)');
    }
    console.log('────────────────────────────────────────');
  } finally {
    lock.release();
    await client.logout();
  }
})().catch((e) => {
  console.error('[fetch] 失敗:', e.message);
  process.exit(1);
});
