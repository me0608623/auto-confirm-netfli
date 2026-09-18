'use strict';

/**
 * 用 Gmail SMTP over TLS (465) 寄信給自己。供「狀況二」把 OTP 代碼當標題寄出。
 * 認證用與 IMAP 相同的應用程式密碼。
 *
 * 注意：Kaspersky 攔截 TLS，Node 須以 --use-system-ca 啟動才能信任憑證
 *（npm scripts 已內建）。
 */

const tls = require('tls');
const { getSecret } = require('./secrets');

function sendMail({ subject, body }, { connect = tls.connect, timeoutMs = 15000 } = {}) {
  const USER = process.env.IMAP_USER;
  const PASS = getSecret('IMAP_APP_PASSWORD').replace(/\s+/g, '');
  if (!USER || !PASS) return Promise.reject(new Error('缺少 IMAP_USER / IMAP_APP_PASSWORD'));

  // 主旨依 RFC 2047 以 UTF-8 base64 編碼，確保中文/數字標題正確
  const encSubject = `=?UTF-8?B?${Buffer.from(String(subject), 'utf8').toString('base64')}?=`;
  const mail =
    `From: ${USER}\r\nTo: ${USER}\r\n` +
    `Subject: ${encSubject}\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\n\r\n` +
    `${body || ''}\r\n.`;

  const COMMANDS = [
    'EHLO localhost',
    'AUTH LOGIN',
    Buffer.from(USER).toString('base64'),
    Buffer.from(PASS).toString('base64'),
    `MAIL FROM:<${USER}>`,
    `RCPT TO:<${USER}>`,
    'DATA',
    mail,
    'QUIT',
  ];

  return new Promise((resolve, reject) => {
    const socket = connect({ host: 'smtp.gmail.com', port: 465, servername: 'smtp.gmail.com' });
    let accepted = false;
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    const deadline = setTimeout(() => finish(new Error('SMTP delivery timeout')), timeoutMs);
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
        return finish(new Error('SMTP 錯誤: ' + last));
      }
      if (i === 8 && code === 250) accepted = true;
      if (code === 221) return finish(accepted ? null : new Error('SMTP closed before message acceptance'));
      if (i < COMMANDS.length) socket.write(COMMANDS[i++] + '\r\n');
    });
    socket.on('error', finish);
    socket.on('close', () => finish(accepted ? null : new Error('SMTP disconnected before message acceptance')));
  });
}

module.exports = { sendMail };
