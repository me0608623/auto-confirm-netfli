'use strict';

/**
 * 建立 / 更新 / 停止 Gmail users.watch。
 *
 *   node src/watch.js          建立或更新 watch（綁定 PUBSUB_TOPIC）
 *   node src/watch.js --stop   停止 watch
 *
 * 注意：watch 最長 7 天到期，到期前需重新執行本指令（建議每日排程，見 README）。
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { getGmail, loadState, saveState } = require('./gmail');

async function main() {
  const gmail = getGmail();

  if (process.argv.includes('--stop')) {
    await gmail.users.stop({ userId: 'me' });
    console.log('[watch] 已停止 Gmail watch');
    return;
  }

  const topicName = process.env.PUBSUB_TOPIC;
  if (!topicName) {
    throw new Error('缺少 PUBSUB_TOPIC（格式 projects/<PROJECT_ID>/topics/<TOPIC>），請設定 .env');
  }

  const res = await gmail.users.watch({
    userId: 'me',
    requestBody: {
      topicName,
      labelIds: ['INBOX'],
      labelFilterBehavior: 'INCLUDE',
    },
  });

  const { historyId, expiration } = res.data;
  const expireAt = new Date(Number(expiration));

  // 把 watch 回傳的 historyId 當作基準點，之後的通知才能 history.list
  const state = loadState();
  if (!state.lastHistoryId) {
    state.lastHistoryId = historyId;
    saveState(state);
    console.log(`[watch] 已記錄基準 historyId=${historyId}`);
  }

  console.log('[watch] Gmail watch 建立成功');
  console.log(`[watch]   topic      : ${topicName}`);
  console.log(`[watch]   historyId  : ${historyId}`);
  console.log(`[watch]   expiration : ${expireAt.toISOString()}（約 7 天，到期前請重新執行 npm run watch）`);
}

main().catch((err) => {
  console.error('[watch] 失敗:', err.message);
  process.exit(1);
});
