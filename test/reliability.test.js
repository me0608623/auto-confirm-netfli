'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'netflix-reliability-'));
process.env.QUEUE_DB_PATH = path.join(temp, 'test.sqlite3');
process.env.QUEUE_ENCRYPTION_KEY = 'isolated-reliability-test';
process.env.IMAP_USER = 'test@example.com';
process.env.IMAP_APP_PASSWORD = 'test-only';
process.env.SENDER_VERIFICATION_ENABLED = 'false';
process.env.AI_ENABLED = 'false';
process.env.CREDENTIALS_PRELOADED = 'true';
process.env.HEADLESS = 'true';
const store = require('../src/queue');
const { runConnection } = require('../src/imap-connection');
const { createWorker } = require('../src/job-worker');
const { createMessageHandler } = require('../src/message-handler');
const { reasonZh, errorZh, timingFor, renderNotification } = require('../src/result-message');
const browser = require('../src/browser');
const { sendMail } = require('../src/mailer');
const { supervise } = require('../src/supervisor');
const { createHealthServer } = require('../src/health-server');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const candidate = 'https://www.netflix.com/account/update-primary-location?nftoken=TEST&operation=update&lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA';
const html = '<button onclick="this.remove();document.body.append(\'Your Netflix Household has been updated\')">確認更新</button>';
const mockPage = content => async context => {
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<meta charset="utf-8">${content}` }));
};
let sequence = 0;
function job(source = 'test') {
  const uid = ++sequence;
  return { id: `imap:test:${uid}`, uidValidity: 'test', uid, source, receivedAt: Date.now() };
}
function finishPending() {
  let row;
  while ((row = store.claimNext())) store.complete(row.id, { status: 'skipped' });
}
async function until(check, timeout = 5000) {
  const end = Date.now()+timeout;
  while (Date.now()<end) { if (await check()) return; await delay(20); }
  throw new Error('Test condition timed out');
}

class FakeImap extends EventEmitter {
  constructor() { super(); this.mailbox = { uidValidity: 'fake', uidNext: 1 }; this.messages = []; this.closed = false; }
  async connect() {}
  async mailboxOpen() {}
  async noop() {}
  async search() { return this.messages.map(m => m.uid); }
  async *fetch() { yield* this.messages; }
  close() { if (!this.closed) { this.closed = true; this.emit('close'); setImmediate(() => this.emit('error', new Error('late ENABLE error'))); } }
}

test('atomic ingest does not advance cursor when a job cannot be persisted', () => {
  store.ingest([], 'test', 0);
  const good = job();
  assert.throws(() => store.ingest([good, { ...job(), uid: 'invalid' }], 'test', 2));
  assert.equal(store.getCursor().uid, 0);
  assert.equal(store.getJob(good.id), null);
  store.ingest([good], 'test', good.uid);
  assert.equal(store.getCursor().uid, good.uid);
  assert.equal(store.enqueue(good), false);
  finishPending();
});

test('restart recovers pending work but never re-clicks an uncertain completed action', () => {
  const safe = job(); store.enqueue(safe);
  store.claimNext();
  assert.equal(store.recoverInterrupted(), 1);
  const retry = store.claimNext();
  store.markAction(retry.id);
  store.recoverInterrupted();
  assert.equal(store.getJob(safe.id).status, 'needs_review');
  assert.equal(store.claimNext(), null);
});

test('expired leases are recovered immediately, not one lease duration later', () => {
  const item = job(); store.enqueue(item); store.claimNext();
  const db = new Database(process.env.QUEUE_DB_PATH);
  db.prepare('UPDATE jobs SET lease_until=? WHERE id=?').run(Date.now()-1, item.id); db.close();
  store.reclaimStaleJobs();
  assert.equal(store.getJob(item.id).status, 'pending');
  finishPending();
});

test('dead process lock is recoverable immediately while a live owner stays exclusive', () => {
  const child = require('child_process').spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  const db = new Database(process.env.QUEUE_DB_PATH);
  db.prepare('INSERT OR REPLACE INTO service_lock VALUES (1,?,?)').run(`${child.pid}-dead`, Date.now()+60000);
  db.close();
  const owner = store.acquireServiceLock();
  assert.throws(() => store.acquireServiceLock(), /另一個 watcher/);
  store.releaseServiceLock(owner);
});

test('corrupt encrypted work does not poison the queue ahead of valid work', () => {
  const bad = job(); const good = job(); store.enqueue(bad); store.enqueue(good);
  const db = new Database(process.env.QUEUE_DB_PATH);
  db.prepare('UPDATE jobs SET source_enc=? WHERE id=?').run('damaged', bad.id); db.close();
  const claimed = store.claimNext();
  assert.ok(claimed.sourceError);
  store.fail(claimed.id, claimed.sourceError, 60000);
  assert.equal(store.claimNext().id, good.id);
  store.complete(bad.id, {}); store.complete(good.id, {});
});

test('notification failure never requeues an already verified browser action', () => {
  const item = job(); store.enqueue(item); store.claimNext();
  store.settle(item.id, { verified: true }, { subject: 'test', body: 'notification' });
  store.notificationResult(item.id, 'SMTP disconnected');
  assert.equal(store.getJob(item.id).status, 'completed');
  assert.equal(store.claimNext(), null);
});

test('IMAP error during connect and delayed error after close remain handled', async () => {
  const client = new FakeImap();
  client.connect = async () => { client.emit('error', new Error('connect failed')); throw new Error('connect failed'); };
  await assert.rejects(runConnection({ client, store, state: {}, timeoutMs: 80 }), /connect failed/);
  await delay(20);
  assert.ok(client.listenerCount('error') > 0);
});

test('hung IMAP command is closed at deadline and health never reports a successful scan', async () => {
  const client = new FakeImap();
  client.noop = () => new Promise(() => {});
  const state = {};
  await assert.rejects(runConnection({ client, store, state, timeoutMs: 80, intervalMs: 10 }), /timeout/);
  assert.equal(client.closed, true);
  assert.equal(state.lastScanAt, undefined);
});

test('worker timeout cancels work, persists retry, and processes the following message', async () => {
  const a = job(); const b = job(); store.enqueue(a); store.enqueue(b);
  let cancelled = false;
  const worker = createWorker({ store, state: {}, timeoutMs: 80,
    cancel: () => { cancelled = true; },
    processJob: row => row.id === a.id ? new Promise(() => {}) : { verified: true, verifiedAt: Date.now() },
  });
  await worker.wake(); await worker.stop();
  assert.equal(cancelled, true);
  assert.equal(store.getJob(a.id).status, 'failed');
  assert.equal(store.getJob(b.id).status, 'completed');
  store.complete(a.id, {});
});

test('SMTP hang and premature disconnect reject instead of blocking or reporting success', async () => {
  const socket = () => Object.assign(new EventEmitter(), { setEncoding() {}, write() {}, destroy() {} });
  await assert.rejects(sendMail({ subject: 'test' }, { connect: socket, timeoutMs: 50 }), /timeout/);
  await assert.rejects(sendMail({ subject: 'test' }, { connect: () => {
    const value = socket(); setImmediate(() => value.emit('close')); return value;
  }, timeoutMs: 50 }), /before message acceptance/);
});

test('browser requires positive success evidence and completes fast with a ready page', async () => {
  await browser.warmBrowser();
  const start = Date.now();
  let actions = 0;
  const result = await browser.openAndConfirm(candidate, { prepareContext: mockPage(html), onAction: () => { actions++; } });
  assert.equal(result.verified, true);
  assert.equal(actions, 1);
  assert.ok(Date.now()-start < 5000);
  const errorResult = await browser.openAndConfirm(candidate, { prepareContext: mockPage('Something went wrong. Try again.') });
  assert.equal(errorResult.verified, false);
  await assert.rejects(browser.openAndConfirm(candidate, { prepareContext: mockPage('<button onclick="this.remove()">確認更新</button>'), timeoutMs: 500 }), /timeout/);
});

test('unrecognized mail remains visible for review, not falsely completed', async () => {
  const handle = createMessageHandler();
  const result = await handle({ id: 'unknown', source: 'Subject: Netflix household update\r\nContent-Type: text/html\r\n\r\n<p>new unknown template</p>' });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.verified, false);
});

test('informational Netflix title alerts are skipped without a false review alert', async () => {
  const handle = createMessageHandler();
  const result = await handle({ id: 'informational', source: [
    'From: Netflix <info@members.netflix.com>',
    'Subject: Netflix title notification',
    'Content-Type: text/plain; charset=utf-8', '',
    '提醒您：現在可以開始觀賞了 https://www.netflix.com/watch/81042820',
  ].join('\r\n') });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'informational-netflix-message');
  assert.equal(result.notification, undefined);
});

test('unknown verification-like mail still reports a clear Traditional Chinese reason', async () => {
  const item = job('Subject: Netflix household update\r\nContent-Type: text/html\r\n\r\n<p>new unknown template</p>');
  item.receivedAt = Date.now()-1200;
  store.enqueue(item);
  const worker = createWorker({ store, state: {}, processJob: createMessageHandler() });
  await worker.wake(); await worker.stop();
  const row = store.getJob(item.id);
  assert.equal(row.status, 'needs_review');
  const mail = store.nextNotification();
  assert.equal(mail.id, item.id);
  assert.match(mail.payload.body, /錯誤原因：信件看起來與 Netflix 驗證有關/);
  assert.match(mail.payload.body, /收到信件至取得結果：/);
  assert.match(mail.payload.body, /排隊／等待重試：/);
  assert.match(mail.payload.body, /本次程式處理：/);
  assert.doesNotMatch(mail.payload.body, /candidate-count-0/);
  store.notificationResult(mail.id, null);
});

test('success notification includes explicit timing details', async () => {
  const item = job(); item.receivedAt = Date.now()-500;
  store.enqueue(item);
  const worker = createWorker({ store, state: {}, processJob: async () => ({
    verified: true, verifiedAt: Date.now(),
    notification: { subject: '自動腳本：已確認 Netflix 同戶裝置更新成功', body: `工作：${item.id}\n頁面已顯示更新成功。` },
  }) });
  await worker.wake(); await worker.stop();
  const mail = store.nextNotification();
  assert.equal(mail.id, item.id);
  assert.match(mail.payload.body, /頁面已顯示更新成功/);
  assert.match(mail.payload.body, /耗時：/);
  assert.match(mail.payload.body, /結果時間：/);
  const result = JSON.parse(store.getJob(item.id).result_json);
  assert.ok(Number.isFinite(result.endToEndMs));
  assert.ok(Number.isFinite(result.queueWaitMs));
  assert.ok(Number.isFinite(result.processingMs));
  store.notificationResult(mail.id, null);
});

test('error translations and timing formatter remain user-facing Traditional Chinese', () => {
  assert.match(reasonZh('ambiguous-confirmation-buttons'), /多個確認按鈕/);
  assert.match(errorZh(new Error('browser job timeout (30000ms)')), /超過允許時間/);
  const timing = timingFor({ received_at: 1000 }, 1400, 1800, 1700);
  const rendered = renderNotification({ kind: 'uncertain', error: new Error('timeout') },
    { reason: 'outcome-uncertain-after-click' }, timing, { id: 'test', attempts: 1 });
  assert.match(rendered.body, /錯誤原因：已開始確認操作/);
  assert.match(rendered.body, /觸發錯誤：操作超過允許時間/);
  assert.doesNotMatch(rendered.body, /^.*timeout.*$/m);
});

test('synthetic mail arrival -> durable queue -> real Playwright success stays below 5 seconds', async () => {
  const client = new FakeImap();
  const state = {};
  const controller = new AbortController();
  const handler = createMessageHandler({ executor: {
    openAndConfirm: (url, options) => browser.openAndConfirm(url, { ...options, prepareContext: mockPage(html) }),
  } });
  const worker = createWorker({ store, state, processJob: handler });
  const running = runConnection({ client, store, state, intervalMs: 1000,
    signal: controller.signal, onJobs: () => worker.wake() }).catch(error => error);
  await until(() => state.lastScanAt);
  const arrived = Date.now();
  client.messages = [{ uid: 100, internalDate: new Date(arrived), source: Buffer.from(`Subject: Netflix household\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<a href="${candidate}">Confirm Update</a>`) }];
  client.emit('exists');
  await until(() => store.getJob('imap:fake:100')?.status === 'completed');
  const result = JSON.parse(store.getJob('imap:fake:100').result_json);
  assert.equal(result.verified, true);
  assert.equal(result.within5s, true);
  console.log(`SYNTHETIC end-to-end: ${result.endToEndMs}ms (not live Gmail/Netflix)`);
  controller.abort(); await running; await worker.stop();
});

test('missed push is recovered by periodic scan', async () => {
  const client = new FakeImap(); const state = {}; const controller = new AbortController();
  const running = runConnection({ client, store, state, signal: controller.signal, intervalMs: 50 }).catch(error => error);
  await until(() => state.lastScanAt);
  client.messages = [{ uid: 101, internalDate: new Date(), source: Buffer.from('Subject: benign\r\n\r\nhello') }];
  await until(() => store.getJob('imap:fake:101'));
  controller.abort(); await running; finishPending();
});

test('health detects stale scans rather than only a running process', async () => {
  const health = createHealthServer({ queue: store, ai: { getCircuitState: () => ({}) }, port: 0,
    getState: () => ({ connected: true, lastError: null, lastScanAt: new Date(Date.now()-30000).toISOString() }) });
  await new Promise(resolve => health.server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${health.port()}/health`);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).ok, false);
  await health.close();
});

for (const mode of ['crash', 'hang']) test(`supervisor restarts a ${mode}ed worker`, async () => {
  const events = [];
  const control = supervise({ entry: path.join(__dirname, 'fixtures', 'supervisor-child.js'),
    env: { ...process.env, FIXTURE_MODE: mode }, heartbeatTimeoutMs: 120, startupGraceMs: 3000,
    restartDelayMs: 50, onEvent: event => events.push(event) });
  try {
    await until(() => events.filter(e => e.type === 'started').length >= 2);
    assert.notEqual(events.filter(e => e.type === 'started')[0].pid, control.pid());
    if (mode === 'hang') assert.ok(events.some(e => e.reason === 'heartbeat missing'));
  } finally { control.stop(); await until(() => !control.pid()); }
});

after(async () => {
  await browser.closeBrowser();
  store.close();
  assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()));
  fs.rmSync(temp, { recursive: true, force: true });
});
