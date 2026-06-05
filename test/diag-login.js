'use strict';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { ImapFlow } = require('imapflow');

(async () => {
  const pass = (process.env.IMAP_APP_PASSWORD || '').replace(/\s+/g, '');
  console.log('user =', process.env.IMAP_USER);
  console.log('pass length (去空白後) =', pass.length, '(應用程式密碼應為 16)');
  const client = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true,
    auth: { user: process.env.IMAP_USER, pass },
    logger: false,
  });
  try {
    await client.connect();
    console.log('LOGIN 成功');
    await client.logout();
  } catch (err) {
    console.error('LOGIN 失敗 message:', err.message);
    console.error('authenticationFailed:', err.authenticationFailed);
    console.error('responseText:', err.responseText);
    console.error('serverResponseCode:', err.serverResponseCode);
  }
})();
