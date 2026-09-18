'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbPath = path.join(os.tmpdir(), `auto-confirm-netfli-test-${process.pid}.sqlite3`);
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.rmSync(`${dbPath}${suffix}`, { force: true }); } catch {}
}

process.env.QUEUE_DB_PATH = dbPath;
process.env.QUEUE_ENCRYPTION_KEY = 'test-only-encryption-key';
process.env.REQUIRE_EMAIL_AUTH = 'true';
process.env.SENDER_VERIFICATION_ENABLED = 'true';
process.env.ALLOWED_SENDER_DOMAINS = 'account.netflix.com';

const queue = require('../src/queue');
const { verifySender } = require('../src/sender-verifier');

const parsed = {
  from: { value: [{ address: 'info@account.netflix.com' }], text: 'Netflix <info@account.netflix.com>' },
  headers: new Map([
    ['authentication-results', 'mx.google.com; dkim=pass header.i=@account.netflix.com; spf=pass; dmarc=pass'],
  ]),
};
assert.strictEqual(verifySender(parsed).ok, true);
assert.strictEqual(verifySender({ ...parsed, headers: new Map([['authentication-results', 'mx; dkim=fail; spf=pass; dmarc=pass']]) }).ok, false);
assert.strictEqual(verifySender({ ...parsed, from: { value: [{ address: 'attacker@example.com' }] } }).ok, false);

assert.strictEqual(queue.enqueue({
  id: 'imap:test:1',
  uidValidity: 'test',
  uid: 1,
  receivedAt: Date.now(),
  sender: 'Netflix <info@account.netflix.com>',
  subject: 'test',
  source: 'Subject: test\r\n\r\nsecret nftoken=DO_NOT_LOG',
}), true);
assert.strictEqual(queue.enqueue({
  id: 'imap:test:1', uidValidity: 'test', uid: 1, source: 'duplicate',
}), false);

const job = queue.claimNext();
assert.ok(job);
assert.match(job.source, /secret nftoken=DO_NOT_LOG/);
queue.complete(job.id, { ok: true });
assert.ok(queue.stats().some((row) => row.status === 'completed' && row.count === 1));

const owner = queue.acquireServiceLock(60000);
assert.throws(() => queue.acquireServiceLock(60000), /另一個 watcher/);
queue.releaseServiceLock(owner);

queue.close();
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.rmSync(`${dbPath}${suffix}`, { force: true }); } catch {}
}
console.log('PASS: sender verification and encrypted SQLite queue');
