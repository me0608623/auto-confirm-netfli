'use strict';

const { withDeadline } = require('./deadline');
const { safeError } = require('./redaction');
const { timingFor, renderNotification } = require('./result-message');

function createWorker({ store, processJob, state, cancel = () => {}, onFailure = () => {}, timeoutMs = 30000 }) {
  let busy = false;
  let stopped = false;
  let current = Promise.resolve();
  async function drain() {
    if (busy || stopped) return;
    busy = true;
    try {
      let job;
      while (!stopped && (job = store.claimNext())) {
        state.activeJob = { id: job.id, startedAt: Date.now() };
        const startedAt = Date.now();
        let actionStarted = false;
        try {
          if (job.sourceError) throw new Error(job.sourceError);
          const outcome = await withDeadline(() => processJob(job, {
            onAction() { store.markAction(job.id); actionStarted = true; },
          }), timeoutMs, cancel, 'job');
          const { notification, ...result } = outcome;
          const finishedAt = Date.now();
          const timing = timingFor(job, startedAt, finishedAt, result.verifiedAt);
          result.processingMs = timing.processingMs;
          result.queueWaitMs = timing.queueWaitMs;
          result.endToEndMs = timing.totalMs;
          result.within5s = result.verified === true && result.endToEndMs >= 0 && result.endToEndMs <= 5000;
          store.settle(job.id, result, renderNotification(notification, result, timing, job));
          state.lastResult = { id: job.id, ...result };
          console.log(`[job] ${job.id} status=${result.status || 'completed'} verified=${result.verified === true} elapsedMs=${result.endToEndMs} within5s=${result.within5s}`);
          if (result.status === 'needs_review') onFailure(new Error(result.reason), job);
        } catch (error) {
          const message = safeError(error);
          const finishedAt = Date.now();
          const timing = timingFor(job, startedAt, finishedAt);
          if (actionStarted) {
            const result = { status: 'needs_review', verified: false, reason: 'outcome-uncertain-after-click', error: message,
              processingMs: timing.processingMs, queueWaitMs: timing.queueWaitMs, endToEndMs: timing.totalMs, within5s: false };
            store.settle(job.id, result, renderNotification({ kind: 'uncertain', error }, result, timing, job));
          }
          else {
            const failed = store.fail(job.id, message, error.needLogin ? 60000 : Math.min(30000, 1000 * 2 ** (job.attempts - 1)));
            if (failed.status === 'dead_letter') store.addNotification(job.id,
              renderNotification({ kind: 'failed', error }, { verified: false }, timing, job));
          }
          state.lastJobError = { id: job.id, message, at: new Date().toISOString() };
          onFailure(error, job);
          console.error(`[job] ${job.id} failed: ${message}`);
        } finally {
          state.lastJobAt = new Date().toISOString();
          state.activeJob = null;
        }
      }
    } finally { busy = false; }
  }
  return {
    wake() { if (!busy && !stopped) current = drain(); return current; },
    stop() { stopped = true; return current; },
  };
}

module.exports = { createWorker };
