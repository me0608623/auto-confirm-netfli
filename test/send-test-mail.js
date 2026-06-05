'use strict';

/**
 * 寄一封「無害純文字」測試信給自己，驗證 IMAP IDLE 新信觸發鏈路。
 * 不含 Netflix 連結，所以 watcher 會偵測到新信但安全略過（不會點任何東西）。
 *
 * 用 Gmail SMTP over TLS (465)，認證用同一組應用程式密碼。
 *   node --use-system-ca test/send-test-mail.js
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const tls = require('tls');

const USER = process.env.IMAP_USER;
const PASS = (process.env.IMAP_APP_PASSWORD || '').replace(/\s+/g, '');

const mail =
  `From: ${USER}\r\nTo: ${USER}\r\n` +
  `Subject: IMAP trigger test (no netflix link)\r\n` +
  `Content-Type: text/plain; charset=utf-8\r\n\r\n` +
  `Harmless test email to verify IMAP IDLE new-mail trigger. No Netflix link inside.\r\n.\r\n`;

// 每一步：要送出的指令字串。DATA 內文已自帶結尾 .\r\n
const COMMANDS = [
  'EHLO localhost',
  'AUTH LOGIN',
  Buffer.from(USER).toString('base64'),
  Buffer.from(PASS).toString('base64'),
  `MAIL FROM:<${USER}>`,
  `RCPT TO:<${USER}>`,
  'DATA',
  mail.replace(/\r\n$/, ''), // 送出時統一補一個 CRLF，避免雙重
  'QUIT',
];

const socket = tls.connect({ host: 'smtp.gmail.com', port: 465, servername: 'smtp.gmail.com' });
let i = 0;
let buf = '';

socket.setEncoding('utf8');
socket.on('data', (chunk) => {
  buf += chunk;
  // 等到一個完整回應（最後一行格式 "NNN "，非 "NNN-"）
  const lines = buf.split('\r\n').filter(Boolean);
  const last = lines[lines.length - 1] || '';
  if (!/^\d{3} /.test(last)) return;
  buf = '';

  const code = parseInt(last.slice(0, 3), 10);
  if (code >= 400) {
    console.error('[send] SMTP 錯誤:', last);
    socket.end();
    process.exit(1);
  }
  if (i < COMMANDS.length) {
    socket.write(COMMANDS[i++] + '\r\n');
  }
});

socket.on('error', (e) => {
  console.error('[send] 連線失敗:', e.message);
  process.exit(1);
});
socket.on('close', () => {
  console.log('[send] 測試信已寄出給', USER);
});
