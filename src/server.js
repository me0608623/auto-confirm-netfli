'use strict';

/**
 * Express webhook server。
 *
 * 流程（事件觸發，無 polling）：
 *  Gmail 新信 → users.watch 已綁定的 Pub/Sub topic → push subscription
 *  → POST /gmail/push → 解析 emailAddress / historyId
 *  → users.history.list 找新增 messageId
 *  → users.messages.get 取 HTML
 *  → parser 篩出 Netflix Household 候選連結
 *  → 候選不是剛好 1 個 → 停止
 *  → 剛好 1 個 → Playwright 開啟並自動確認
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const {
  loadState,
  saveState,
  listNewMessageIds,
  getMessageHtml,
  maskUrl,
} = require('./gmail');
const { findNetflixCandidates } = require('./parser');
const { openAndConfirm } = require('./browser');

const PORT = Number(process.env.PORT || 3000);
const PUSH_TOKEN = process.env.PUSH_VERIFICATION_TOKEN || '';

const app = express();
app.use(express.json());

// 健康檢查
app.get('/healthz', (_req, res) => res.json({ ok: true }));

// ---------------------------------------------------------------------------
// 序列化處理：Pub/Sub 可能同時推多筆，逐一處理避免重複開瀏覽器
// ---------------------------------------------------------------------------
let queue = Promise.resolve();
function enqueue(job) {
  queue = queue.then(job).catch((err) => {
    console.error('[server] 處理失敗:', err.message);
  });
  return queue;
}

// ---------------------------------------------------------------------------
// 核心處理
// ---------------------------------------------------------------------------
async function handleNotification({ emailAddress, historyId }) {
  console.log(`[server] 通知: emailAddress=${emailAddress} historyId=${historyId}`);

  const state = loadState();

  // startHistoryId 用「上一次」記下的 historyId；第一次收到通知時只能先記錄基準點
  const startHistoryId = state.lastHistoryId;
  state.lastHistoryId = historyId;

  if (!startHistoryId) {
    console.log('[server] 第一次收到通知，記錄 historyId 基準點，等待下一封新信');
    saveState(state);
    return;
  }

  let messageIds;
  try {
    messageIds = await listNewMessageIds(startHistoryId);
  } catch (err) {
    // 404 = historyId 過舊（Gmail 只保留約一週），重設基準點
    if (err.code === 404 || err.status === 404) {
      console.warn('[server] startHistoryId 過期，重設基準點為本次 historyId');
      saveState(state);
      return;
    }
    throw err;
  }
  saveState(state);

  const processed = new Set(state.processedMessageIds || []);
  const newIds = messageIds.filter((id) => !processed.has(id));
  console.log(`[server] 新增訊息: ${newIds.length} 封 (${newIds.join(', ') || '無'})`);

  for (const id of newIds) {
    state.processedMessageIds.push(id);
    saveState(state);

    let msg;
    try {
      msg = await getMessageHtml(id);
    } catch (err) {
      console.error(`[server] messages.get 失敗 (id=${id}):`, err.message);
      continue;
    }

    console.log(`[server] 信件 id=${id} from="${msg.from}" subject="${msg.subject}"`);

    if (!msg.html) {
      console.log('[server] 此信無 text/html 內文，略過');
      continue;
    }

    const candidates = findNetflixCandidates(msg.html);

    if (candidates.length === 0) {
      console.log('[server] 無符合條件的 Netflix 候選連結，略過此信');
      continue;
    }

    // 安全限制：候選連結不是剛好 1 個 → 停止，不做任何點擊
    if (candidates.length !== 1) {
      console.error(
        `[server] 候選連結數量為 ${candidates.length}（≠1），依安全限制停止處理此信：`
      );
      candidates.forEach((c, i) =>
        console.error(`  [${i + 1}] "${c.text}" ${maskUrl(c.href)}`)
      );
      continue;
    }

    console.log(`[server] 唯一候選連結，交給 Playwright: ${maskUrl(candidates[0].href)}`);
    try {
      const result = await openAndConfirm(candidates[0].href);
      console.log(
        `[server] 完成: clicked=${result.clicked} finalUrl=${result.finalUrl}`
      );
    } catch (err) {
      console.error('[server] Playwright 執行失敗:', err.message);
    }
  }
}

// ---------------------------------------------------------------------------
// Pub/Sub push endpoint
// ---------------------------------------------------------------------------
app.post('/gmail/push', (req, res) => {
  // 簡易驗證：push subscription URL 帶 ?token=xxx
  if (PUSH_TOKEN && req.query.token !== PUSH_TOKEN) {
    console.warn('[server] push token 驗證失敗，拒絕');
    return res.status(403).send('forbidden');
  }

  const message = req.body && req.body.message;
  if (!message || !message.data) {
    console.warn('[server] 收到非 Pub/Sub 格式的請求');
    return res.status(400).send('bad request');
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8'));
  } catch {
    console.warn('[server] message.data 解碼失敗');
    return res.status(400).send('bad data');
  }

  // 先回 204 ack，避免 Pub/Sub 因處理過久而重送；實際工作丟進序列佇列
  res.status(204).end();

  if (payload.emailAddress && payload.historyId) {
    enqueue(() => handleNotification(payload));
  } else {
    console.warn('[server] payload 缺少 emailAddress/historyId:', JSON.stringify(payload));
  }
});

app.listen(PORT, () => {
  console.log(`[server] listening on http://localhost:${PORT}`);
  console.log(`[server] Pub/Sub push endpoint: POST /gmail/push`);
});
