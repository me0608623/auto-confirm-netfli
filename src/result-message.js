'use strict';

const REASONS = {
  'candidate-count-0': '信件看起來與 Netflix 驗證有關，但找不到符合安全規則的驗證連結。可能是信件格式已變更，請人工核對。',
  'candidate-count-many': '信件中出現多個可能的驗證連結，為避免點錯連結，已停止自動操作。',
  'sender-not-allowlisted': '寄件者網域不符合允許規則，為避免偽造信件，已停止自動操作。',
  'email-authentication-failed': '信件的 SPF、DKIM 或 DMARC 驗證未通過，無法確認寄件者真偽。',
  'page-error-or-expired-link': 'Netflix 頁面顯示錯誤，或驗證連結已失效。',
  'conflicting-page-evidence': 'Netflix 頁面同時出現成功與失敗訊息，結果無法可靠判定。',
  'confirmation-step-limit': '確認步驟超過安全上限，為避免重複操作，已停止。',
  'ambiguous-confirmation-buttons': '頁面同時出現多個確認按鈕，無法安全判斷應點選哪一個。',
  'invalid-otp': '頁面顯示的存取碼格式不正確。',
  'no-positive-success-evidence': '操作後沒有看到明確的成功訊息，因此不宣告驗證成功。',
  'outcome-uncertain-after-click': '已開始確認操作，但在取得明確結果前發生錯誤；為避免重複確認，已停止重試。',
};

function reasonZh(reason) {
  const value = String(reason || '');
  if (REASONS[value]) return REASONS[value];
  const count = value.match(/^candidate-count-(\d+)$/);
  if (count) return count[1] === '0' ? REASONS['candidate-count-0']
    : `信件中找到 ${count[1]} 個可能的驗證連結，無法安全選擇，已停止自動操作。`;
  return '發生尚未分類的驗證問題，已保留工作供人工檢查。';
}

function errorZh(error) {
  const value = String(error && error.message || error || '');
  if (/timeout/i.test(value)) return '操作超過允許時間仍未完成。';
  if (/login expired|need.?login|\/login/i.test(value)) return 'Netflix 登入狀態已失效，需要重新登入。';
  if (/AUTHENTICATIONFAILED|invalid credentials/i.test(value)) return 'Gmail 登入驗證失敗，應用程式密碼可能已失效。';
  if (/decrypt|encryption key/i.test(value)) return '無法解密本機保存的資料，請檢查憑證與加密金鑰。';
  if (/ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|network|socket|disconnected/i.test(value)) return '網路連線中斷或遠端服務暫時無法連線。';
  const http = value.match(/Netflix HTTP (\d+)/i);
  if (http) return `Netflix 網頁回傳 HTTP ${http[1]} 錯誤。`;
  if (/Unexpected verification destination/i.test(value)) return '頁面跳轉到不在安全允許清單中的網址。';
  if (/URL does not satisfy/i.test(value)) return '信件連結不符合預先設定的 Netflix 安全規則。';
  return '程式發生尚未分類的錯誤，已停止自動操作並保留工作供人工檢查。';
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '無法計算';
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  return `${(ms / 1000).toFixed(3)} 秒（${Math.round(ms)} 毫秒）`;
}

function timingFor(job, startedAt, finishedAt, verifiedAt) {
  const receivedAt = Number(job.received_at || job.receivedAt);
  const resultAt = Number.isFinite(verifiedAt) ? verifiedAt : finishedAt;
  return {
    totalMs: Number.isFinite(receivedAt) ? Math.max(0, resultAt - receivedAt) : NaN,
    queueWaitMs: Number.isFinite(receivedAt) ? Math.max(0, startedAt - receivedAt) : NaN,
    processingMs: Math.max(0, finishedAt - startedAt),
    finishedAt,
  };
}

function timingText(timing) {
  return [
    '耗時：',
    `- 收到信件至取得結果：${formatDuration(timing.totalMs)}`,
    `- 排隊／等待重試：${formatDuration(timing.queueWaitMs)}`,
    `- 本次程式處理：${formatDuration(timing.processingMs)}`,
    `- 結果時間：${new Date(timing.finishedAt).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })}`,
  ].join('\n');
}

function renderNotification(notification, result, timing, job) {
  if (!notification) return null;
  let subject = notification.subject;
  let lines;
  if (notification.kind === 'review') {
    subject = '自動腳本：信件無法自動確認，需人工檢查';
    lines = [`工作：${job.id}`, `錯誤原因：${reasonZh(notification.reason || result.reason)}`];
  } else if (notification.kind === 'uncertain') {
    subject = '自動腳本：已嘗試確認，結果尚未證實，需人工檢查';
    lines = [`工作：${job.id}`, `錯誤原因：${reasonZh('outcome-uncertain-after-click')}`,
      `觸發錯誤：${errorZh(notification.error)}`];
  } else if (notification.kind === 'failed') {
    subject = '自動腳本：驗證多次失敗，需人工處理';
    lines = [`工作：${job.id}`, `錯誤原因：${errorZh(notification.error)}`,
      `嘗試次數：${job.attempts}`];
  } else {
    lines = [notification.body || ''];
  }
  return { subject, body: `${lines.join('\n')}\n\n${timingText(timing)}` };
}

module.exports = { reasonZh, errorZh, formatDuration, timingFor, timingText, renderNotification };
