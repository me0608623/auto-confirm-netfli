'use strict';

const { simpleParser } = require('mailparser');
const { findNetflixCandidates } = require('./parser');
const { verifySender } = require('./sender-verifier');
const browser = require('./browser');

function createMessageHandler({ requestLogin = () => {}, executor = browser } = {}) {
  return async (job, options = {}) => {
    const parsed = await simpleParser(job.source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
    const subject = parsed.subject || '';
    const candidates = findNetflixCandidates(parsed.html || '');
    const ownNotification = /^(自動腳本|自動驗證)/.test(subject);
    const confirmationMail = /確認信.*已確認|your netflix household has been updated/i.test(subject);
    if (!candidates.length && (ownNotification || confirmationMail)) return { status: 'skipped', reason: 'notification-or-receipt', verified: false };
    if (!candidates.length && !/netflix/i.test(subject)) return { status: 'skipped', reason: 'unrelated-message', verified: false };
    if (!candidates.length && /登入碼|sign.in code|password|付款|帳單|新.*登入/i.test(subject)) return { status: 'skipped', reason: 'other-netflix-message', verified: false };
    const review = reason => ({ status: 'needs_review', verified: false, reason,
      notification: { subject: '自動腳本：信件無法自動確認，需人工檢查', body: `工作：${job.id}\n原因：${reason}` } });
    if (candidates.length !== 1) return review(`candidate-count-${candidates.length}`);
    const sender = verifySender(parsed);
    if (!sender.ok) return review(sender.reason);
    const candidate = candidates[0];
    const result = await (candidate.type === 'household-confirm'
      ? executor.openAndConfirm(candidate.href, options) : executor.openAndGetOtp(candidate.href, options));
    if (result.needLogin) {
      requestLogin();
      const error = new Error('Netflix login expired; recovery scheduled');
      error.needLogin = true;
      throw error;
    }
    if (!result.verified) return review(result.reason || 'no-positive-success-evidence');
    const { code, ...safeResult } = result;
    return { ...safeResult, type: candidate.type,
      notification: candidate.type === 'travel-otp'
        ? { subject: code, body: `Netflix travel verification code: ${code}` }
        : { subject: '自動腳本：已確認 Netflix 同戶裝置更新成功', body: `工作：${job.id}\n頁面已顯示更新成功。` } };
  };
}

module.exports = { createMessageHandler };
