'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
console.log(`[watcher] starting pid=${process.pid}`);
const { ImapFlow } = require('imapflow');
const { fork } = require('child_process');
const { getSecret } = require('./secrets');
const { loadState } = require('./gmail');
const store = require('./queue');
const ai = require('./ai-advisor');
const { safeError } = require('./redaction');
const { createHealthServer } = require('./health-server');
const { runConnection } = require('./imap-connection');
const { createWorker } = require('./job-worker');
const { createMessageHandler } = require('./message-handler');
const { warmBrowser, closeBrowser } = require('./browser');
const { sendMail } = require('./mailer');
const { withDeadline } = require('./deadline');

const state = { lastScanAt: null, lastJobAt: null, lastError: 'Starting', connected: false,
  activeJob: null, targetMs: 5000, mode: 'persistent-events-with-backstop' };
let stopping = false;
let loginChild;
let loginTimer;
let lastLogin = 0;
let aiBusy = false;
let notifying = false;
const abort = new AbortController();

function requestLogin() {
  if (process.env.AUTO_RELOGIN === 'false' || loginChild || Date.now()-lastLogin < 300000) return;
  lastLogin = Date.now();
  state.loginRecovery = 'running';
  loginChild = fork(path.join(__dirname, 'netflix-login-auto.js'), [], {
    windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, HEADLESS_LOGIN: 'true' },
  });
  loginTimer = setTimeout(() => { if (loginChild) loginChild.kill(); }, 180000);
  loginChild.on('error', error => { state.loginRecovery = safeError(error); });
  loginChild.once('exit', code => {
    clearTimeout(loginTimer);
    loginChild = null;
    state.loginRecovery = code === 0 ? 'recovered' : 'manual-login-required';
  });
}

function diagnose(error, job) {
  if (aiBusy || stopping) return;
  aiBusy = true;
  // AI can only write advisory diagnostics, never control the executor or retries.
  ai.diagnose(error, { jobId: job.id }).then(payload => {
    store.recordDiagnostic({ jobId: job.id, kind: 'advisory', payload });
  }).catch(() => {}).finally(() => { aiBusy = false; });
}

const worker = createWorker({ store, processJob: createMessageHandler({ requestLogin }), state,
  cancel: closeBrowser, onFailure: diagnose, timeoutMs: 30000 });

async function notifyNext() {
  if (notifying || stopping) return;
  notifying = true;
  try {
    const mail = store.nextNotification();
    if (!mail) return;
    try {
      if (mail.payloadError) throw new Error(mail.payloadError);
      await sendMail(mail.payload);
      store.notificationResult(mail.id, null);
      state.lastNotificationError = null;
    } catch (error) {
      state.lastNotificationError = safeError(error);
      store.notificationResult(mail.id, state.lastNotificationError);
    }
  } finally { notifying = false; }
}

async function receive() {
  let failures = 0;
  while (!stopping) {
    const began = Date.now();
    state.lastReceiveAttemptAt = began;
    const client = new ImapFlow({ host: process.env.IMAP_HOST || 'imap.gmail.com',
      port: Number(process.env.IMAP_PORT || 993), secure: true,
      auth: { user: process.env.IMAP_USER, pass: getSecret('IMAP_APP_PASSWORD').replace(/\s+/g, '') },
      logger: false, connectionTimeout: 10000, greetingTimeout: 10000,
      socketTimeout: 15000, maxIdleTime: 10000 });
    try {
      await runConnection({ client, store, legacy: loadState(), state,
        onJobs: () => worker.wake().catch(fatal), signal: abort.signal,
        intervalMs: Number(process.env.MAIL_BACKSTOP_MS || 1000), timeoutMs: 12000 });
    } catch (error) {
      if (stopping) break;
      state.lastError = safeError(error);
      failures = Date.now()-began > 30000 ? 1 : failures+1;
      const authError = error.authenticationFailed || /AUTHENTICATIONFAILED|invalid credentials/i.test(error.message);
      const throttled = /rate.?limit|too many|throttl|over.?quota/i.test(error.message);
      const delay = authError || throttled ? 60000 : Math.min(15000, 500 * 2 ** Math.min(failures-1, 5));
      console.error(`[imap] ${state.lastError}; reconnect in ${delay}ms`);
      await new Promise(resolve => {
        const onAbort = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { abort.signal.removeEventListener('abort', onAbort); resolve(); }, delay);
        abort.signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

let owner;
let health;
let heartbeat;
let workerTimer;
let notificationTimer;
function fatal(error) {
  console.error('[fatal]', safeError(error));
  shutdown(1);
}

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat); clearInterval(workerTimer); clearInterval(notificationTimer);
  const hardExit = setTimeout(() => process.exit(code), 4000);
  abort.abort();
  if (loginChild) loginChild.kill();
  clearTimeout(loginTimer);
  try { await withDeadline(closeBrowser, 1500, () => {}, 'shutdown browser'); } catch {}
  try { await withDeadline(() => worker.stop(), 1500, () => {}, 'shutdown worker'); } catch {}
  try { if (owner) store.releaseServiceLock(owner); } catch {}
  if (health) health.close().catch(() => {});
  clearTimeout(hardExit);
  process.exit(code);
}

async function main() {
  if (!process.env.IMAP_USER || !getSecret('IMAP_APP_PASSWORD')) throw new Error('Missing Gmail credentials');
  owner = store.acquireServiceLock(15000);
  store.recoverInterrupted();
  health = createHealthServer({ queue: store, ai, getState: () => state });
  health.server.on('error', fatal);
  heartbeat = setInterval(() => {
    try {
      if (!store.renewServiceLock(owner, 15000)) throw new Error('Service lock lost');
      if (process.connected) process.send({ type: 'heartbeat', activeJob: state.activeJob,
        connected: state.connected, lastScanAt: state.lastScanAt,
        lastReceiveAttemptAt: state.lastReceiveAttemptAt }, () => {});
    } catch (error) { fatal(error); }
  }, 1000);
  workerTimer = setInterval(() => worker.wake().catch(fatal), 100);
  notificationTimer = setInterval(() => notifyNext().catch(fatal), 250);
  warmBrowser().catch(error => { state.browserWarmupError = safeError(error); });
  console.log('[imap] persistent connection, events + 1s backstop; durable queue; target 5000ms');
  await receive();
}

process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());
process.on('message', message => { if (message && message.type === 'stop') shutdown(); });
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);
main().catch(fatal);
