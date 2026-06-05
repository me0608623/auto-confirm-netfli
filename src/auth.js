'use strict';

/**
 * 一次性 OAuth 授權，取得 GOOGLE_REFRESH_TOKEN。
 *
 *   node src/auth.js
 *
 * 會印出授權網址 → 瀏覽器登入同意 → 重導回本機 → 印出 refresh_token（已部分遮蔽提示），
 * 完整值只寫進畫面提示，請貼到 .env 的 GOOGLE_REFRESH_TOKEN。
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const http = require('http');
const { getOAuth2Client } = require('./gmail');

const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];

async function main() {
  const client = getOAuth2Client();
  const redirect = new URL(
    process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/oauth2callback'
  );

  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
  });

  console.log('[auth] 請用瀏覽器開啟以下網址完成授權：\n');
  console.log(authUrl + '\n');

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://localhost:${redirect.port || 80}`);
    if (u.pathname !== redirect.pathname) {
      res.writeHead(404).end();
      return;
    }
    const code = u.searchParams.get('code');
    if (!code) {
      res.writeHead(400).end('missing code');
      return;
    }
    try {
      const { tokens } = await client.getToken(code);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('授權完成，請回到終端機，並關閉此分頁。');
      console.log('\n[auth] 取得 refresh_token，請貼到 .env：\n');
      console.log(`GOOGLE_REFRESH_TOKEN=${tokens.refresh_token}\n`);
      console.log('[auth] （此值等同密碼，請勿提交到版本控制或貼到 log）');
    } catch (err) {
      res.writeHead(500).end('token exchange failed');
      console.error('[auth] 交換 token 失敗:', err.message);
    } finally {
      server.close();
    }
  });

  server.listen(Number(redirect.port || 80), () => {
    console.log(`[auth] 等待 OAuth 重導至 ${redirect.href} ...`);
  });
}

main().catch((err) => {
  console.error('[auth] 失敗:', err.message);
  process.exit(1);
});
