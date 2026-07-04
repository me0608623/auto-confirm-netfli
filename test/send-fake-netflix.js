'use strict';
/**
 * 寄一封假的 Netflix household-confirm 信給自己，測試完整流程。
 * nftoken 是假的，Playwright 開啟後會被導向登入頁，
 * watcher 會寄回「登入已過期」通知信（正常行為）。
 *
 *   node --use-system-ca test/send-fake-netflix.js
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const tls = require('tls');

const USER = process.env.IMAP_USER;
const PASS = (process.env.IMAP_APP_PASSWORD || '').replace(/\s+/g, '');

const FAKE_URL =
  'https://www.netflix.com/account/update-primary-location' +
  '?operation=update&lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA&nftoken=FAKE_TEST_TOKEN_DO_NOT_USE';

const html = `<!DOCTYPE html><html><body>
<p>有人嘗試將您的 Netflix 主要位置更新為新的位置。</p>
<a href="${FAKE_URL}">是，這是我本人</a>
</body></html>`;

const boundary = 'boundary_test_netflix_fake';
const body =
  `From: ${USER}\r\n` +
  `To: ${USER}\r\n` +
  `Subject: [TEST] =?UTF-8?B?5YKo5paw5ZCN5pelIE5ldGZsaXgg5L2/5YWo5L+h5Yil5L+h?=\r\n` +
  `MIME-Version: 1.0\r\n` +
  `Content-Type: multipart/alternative; boundary="${boundary}"\r\n` +
  `\r\n` +
  `--${boundary}\r\n` +
  `Content-Type: text/html; charset=UTF-8\r\n` +
  `\r\n` +
  `${html}\r\n` +
  `--${boundary}--\r\n` +
  `.\r\n`;

const COMMANDS = [
  'EHLO localhost',
  'AUTH LOGIN',
  Buffer.from(USER).toString('base64'),
  Buffer.from(PASS).toString('base64'),
  `MAIL FROM:<${USER}>`,
  `RCPT TO:<${USER}>`,
  'DATA',
  body.replace(/\r\n$/, ''),
  'QUIT',
];

console.log('[fake-netflix] 寄出假 household-confirm 信給', USER);
console.log('[fake-netflix] 假連結:', FAKE_URL);
console.log('[fake-netflix] 預期：watcher 偵測到新信 → Playwright 開啟連結 → 被導向登入頁 → 寄回「登入已過期」通知信');

const socket = tls.connect({ host: 'smtp.gmail.com', port: 465, servername: 'smtp.gmail.com' });
let i = 0;
let buf = '';

socket.setEncoding('utf8');
socket.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split('\r\n').filter(Boolean);
  const last = lines[lines.length - 1] || '';
  if (!/^\d{3} /.test(last)) return;
  buf = '';

  const code = parseInt(last.slice(0, 3), 10);
  if (code >= 400) {
    console.error('[fake-netflix] SMTP 錯誤:', last);
    socket.end();
    process.exit(1);
  }
  if (i < COMMANDS.length) {
    socket.write(COMMANDS[i++] + '\r\n');
  }
});

socket.on('error', (e) => { console.error('[fake-netflix] 連線失敗:', e.message); process.exit(1); });
socket.on('close', () => {
  console.log('[fake-netflix] 假信已寄出，請觀察 bot.log...');
  console.log('  tail -f ~/auto-confirm-netfli/logs/bot.log');
});
