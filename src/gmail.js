'use strict';

/**
 * Gmail API 封裝：OAuth2 client、history.list、messages.get、HTML 內文擷取。
 * 全程使用 Gmail REST API，不碰 Gmail 網頁 DOM / XPath。
 */

const path = require('path');
const fs = require('fs');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const STATE_FILE = path.join(__dirname, '..', 'data', 'state.json');

// ---------------------------------------------------------------------------
// log 遮蔽：絕不輸出完整 nftoken（或其他 token 類參數）
// ---------------------------------------------------------------------------
const SENSITIVE_PARAMS = ['nftoken', 'token', 'code', 'access_token', 'refresh_token'];

function maskUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const key of SENSITIVE_PARAMS) {
      const v = u.searchParams.get(key);
      if (v) {
        const head = v.slice(0, 6);
        u.searchParams.set(key, `${head}...MASKED(len=${v.length})`);
      }
    }
    return u.toString();
  } catch {
    // 非合法 URL 時也做一次保底遮蔽
    return String(rawUrl).replace(
      /(nftoken=)([^&\s"']{6})[^&\s"']*/gi,
      '$1$2...MASKED'
    );
  }
}

// ---------------------------------------------------------------------------
// OAuth2
// ---------------------------------------------------------------------------
function getOAuth2Client() {
  const { google } = require('googleapis');
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI, GOOGLE_REFRESH_TOKEN } =
    process.env;

  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    throw new Error('缺少 GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET，請先設定 .env');
  }

  const client = new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI || 'http://localhost:3000/oauth2callback'
  );

  if (GOOGLE_REFRESH_TOKEN) {
    client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });
  }
  return client;
}

function getGmail() {
  const { google } = require('googleapis');
  return google.gmail({ version: 'v1', auth: getOAuth2Client() });
}

// ---------------------------------------------------------------------------
// 本機狀態（lastHistoryId / 已處理 messageId，避免 Pub/Sub at-least-once 重複處理）
// ---------------------------------------------------------------------------
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { lastHistoryId: null, processedMessageIds: [] };
  }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  // processedMessageIds 只保留最近 500 筆
  state.processedMessageIds = (state.processedMessageIds || []).slice(-500);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

// ---------------------------------------------------------------------------
// users.history.list：找出 startHistoryId 之後新增的 messageId
// ---------------------------------------------------------------------------
async function listNewMessageIds(startHistoryId) {
  const gmail = getGmail();
  const ids = new Set();
  let pageToken;

  do {
    const res = await gmail.users.history.list({
      userId: 'me',
      startHistoryId: String(startHistoryId),
      historyTypes: ['messageAdded'],
      labelId: 'INBOX',
      pageToken,
    });

    for (const h of res.data.history || []) {
      for (const added of h.messagesAdded || []) {
        if (added.message && added.message.id) ids.add(added.message.id);
      }
    }
    pageToken = res.data.nextPageToken;
  } while (pageToken);

  return [...ids];
}

// ---------------------------------------------------------------------------
// users.messages.get：取得信件並擷取 text/html 內文
// ---------------------------------------------------------------------------
function decodeBody(data) {
  return Buffer.from(data, 'base64url').toString('utf8');
}

function extractHtmlFromPayload(payload) {
  if (!payload) return null;
  if (payload.mimeType === 'text/html' && payload.body && payload.body.data) {
    return decodeBody(payload.body.data);
  }
  for (const part of payload.parts || []) {
    const html = extractHtmlFromPayload(part);
    if (html) return html;
  }
  return null;
}

function getHeader(payload, name) {
  const h = (payload.headers || []).find(
    (x) => x.name.toLowerCase() === name.toLowerCase()
  );
  return h ? h.value : '';
}

async function getMessageHtml(messageId) {
  const gmail = getGmail();
  const res = await gmail.users.messages.get({
    userId: 'me',
    id: messageId,
    format: 'full',
  });

  const payload = res.data.payload || {};
  return {
    id: messageId,
    subject: getHeader(payload, 'Subject'),
    from: getHeader(payload, 'From'),
    html: extractHtmlFromPayload(payload),
  };
}

module.exports = {
  getOAuth2Client,
  getGmail,
  loadState,
  saveState,
  listNewMessageIds,
  getMessageHtml,
  maskUrl,
};
