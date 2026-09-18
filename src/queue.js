'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { getSecret } = require('./secrets');

const DB_PATH = path.resolve(process.env.QUEUE_DB_PATH || path.join(__dirname, '..', 'data', 'queue.sqlite3'));
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');
db.pragma('synchronous = FULL');

db.exec(`
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    uid_validity TEXT NOT NULL,
    uid INTEGER NOT NULL,
    received_at INTEGER,
    sender TEXT,
    subject TEXT,
    source_enc TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER,
    result_json TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(uid_validity, uid)
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_ready ON jobs(status, next_attempt_at, created_at);
  CREATE TABLE IF NOT EXISTS diagnostics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS service_lock (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    lease_until INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mail_cursor (
    mailbox TEXT PRIMARY KEY, uid_validity TEXT NOT NULL, uid INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY, payload_enc TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
    last_error TEXT, created_at INTEGER NOT NULL
  );
`);

const encryptionSecret = process.env.QUEUE_ENCRYPTION_KEY
  || getSecret('QUEUE_ENCRYPTION_KEY')
  || getSecret('IMAP_APP_PASSWORD');
if (!encryptionSecret) throw new Error('QUEUE_ENCRYPTION_KEY 或 IMAP_APP_PASSWORD 必須設定');
const key = crypto.scryptSync(encryptionSecret, 'auto-confirm-netfli-queue-v1', 32);

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
}

function decrypt(value) {
  const [ivB64, tagB64, dataB64] = String(value).split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
}

const now = () => Date.now();

function enqueue(job) {
  if (!job.id || !job.uidValidity || !Number.isSafeInteger(Number(job.uid)) || Number(job.uid) < 1 || !job.source) {
    throw new Error('Invalid durable mail job');
  }
  const timestamp = now();
  const result = db.prepare(`
    INSERT INTO jobs
      (id, uid_validity, uid, received_at, sender, subject, source_enc, created_at, updated_at)
    VALUES (@id, @uidValidity, @uid, @receivedAt, @sender, @subject, @sourceEnc, @createdAt, @updatedAt)
    ON CONFLICT DO NOTHING
  `).run({
    id: job.id,
    uidValidity: String(job.uidValidity),
    uid: Number(job.uid),
    receivedAt: job.receivedAt || timestamp,
    sender: job.sender || '',
    subject: job.subject || '',
    sourceEnc: encrypt(job.source),
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  return result.changes === 1;
}

function recordRejected(event) {
  const timestamp = now();
  db.prepare(`
    INSERT OR REPLACE INTO diagnostics (job_id, kind, payload_json, created_at)
    VALUES (?, 'rejected', ?, ?)
  `).run(event.id, JSON.stringify(event), timestamp);
}

function reclaimStaleJobs() {
  const cutoff = now();
  db.prepare(`
    UPDATE jobs SET status = 'pending', lease_until = NULL, updated_at = ?
    WHERE status = 'processing' AND lease_until IS NOT NULL AND lease_until < ?
  `).run(cutoff, cutoff);
}

const claimTransaction = db.transaction((leaseMs) => {
  const timestamp = now();
  const row = db.prepare(`
    SELECT * FROM jobs
    WHERE status IN ('pending', 'failed')
      AND next_attempt_at <= ?
    ORDER BY created_at
    LIMIT 1
  `).get(timestamp);
  if (!row) return null;
  db.prepare(`
    UPDATE jobs SET status = 'processing', attempts = attempts + 1,
      lease_until = ?, updated_at = ? WHERE id = ?
  `).run(timestamp + leaseMs, timestamp, row.id);
  row.status = 'processing';
  row.attempts += 1;
  try { row.source = decrypt(row.source_enc); }
  catch { row.sourceError = 'Unable to decrypt stored message; check queue encryption key'; }
  return row;
});

function claimNext() {
  reclaimStaleJobs();
  return claimTransaction(Number(process.env.JOB_LEASE_MS || 10 * 60 * 1000));
}

function complete(id, result) {
  const timestamp = now();
  db.prepare(`
    UPDATE jobs SET status = 'completed', lease_until = NULL, result_json = ?, last_error = NULL, updated_at = ?
    WHERE id = ?
  `).run(JSON.stringify(result || {}), timestamp, id);
}

function review(id, result) {
  db.prepare("UPDATE jobs SET status='needs_review', lease_until=NULL, result_json=?, updated_at=? WHERE id=?")
    .run(JSON.stringify(result), now(), id);
}

// Only call after acquiring the exclusive service lock: the previous worker is gone.
function recoverInterrupted() {
  db.prepare(`UPDATE jobs SET status='needs_review', lease_until=NULL,
    last_error='Process stopped after confirmation action; inspect outcome before retry'
    WHERE status='processing' AND json_extract(result_json, '$.actionStarted')=1`).run();
  return db.prepare("UPDATE jobs SET status='pending', lease_until=NULL, next_attempt_at=0 WHERE status='processing'").run().changes;
}

function markAction(id) {
  db.prepare("UPDATE jobs SET result_json=?,updated_at=? WHERE id=? AND status='processing'")
    .run(JSON.stringify({ actionStarted: true, at: now() }), now(), id);
}

function getCursor(mailbox = 'INBOX') {
  return db.prepare('SELECT uid_validity, uid FROM mail_cursor WHERE mailbox=?').get(mailbox) || null;
}

const ingest = db.transaction((messages, uidValidity, lastUid, mailbox = 'INBOX') => {
  for (const message of messages) enqueue(message);
  db.prepare(`INSERT INTO mail_cursor VALUES (?, ?, ?)
    ON CONFLICT(mailbox) DO UPDATE SET uid_validity=excluded.uid_validity, uid=excluded.uid`)
    .run(mailbox, String(uidValidity), lastUid);
});

function addNotification(id, payload) {
  db.prepare('INSERT OR IGNORE INTO outbox (id,payload_enc,created_at) VALUES (?,?,?)')
    .run(id, encrypt(JSON.stringify(payload)), now());
}

// Outcome and notification must survive a crash together, without re-clicking to resend mail.
const settle = db.transaction((id, result, notification) => {
  if (result.status === 'needs_review') review(id, result);
  else complete(id, result);
  if (notification) addNotification(id, notification);
});

function nextNotification() {
  const row = db.prepare("SELECT * FROM outbox WHERE status='pending' AND next_attempt_at<=? ORDER BY created_at LIMIT 1").get(now());
  if (!row) return null;
  try { row.payload = JSON.parse(decrypt(row.payload_enc)); }
  catch { row.payloadError = 'Unable to decrypt notification'; }
  return row;
}

function notificationResult(id, error) {
  if (!error) db.prepare("UPDATE outbox SET status='sent',last_error=NULL WHERE id=?").run(id);
  else db.prepare(`UPDATE outbox SET attempts=attempts+1, last_error=?,
    next_attempt_at=?, status=CASE WHEN attempts>=4 THEN 'failed' ELSE 'pending' END WHERE id=?`)
    .run(String(error).slice(0,500), now()+30000, id);
}

function metrics() {
  const rows = db.prepare("SELECT result_json FROM jobs WHERE status='completed' AND result_json IS NOT NULL ORDER BY updated_at DESC LIMIT 500").all();
  const verified = rows.map(r => JSON.parse(r.result_json)).filter(r => r.verified === true && Number.isFinite(r.endToEndMs));
  const samples = verified.map(r => r.endToEndMs).sort((a,b) => a-b);
  return { verifiedSamples: samples.length, within5s: samples.filter(ms => ms <= 5000).length,
    p95Ms: samples.length ? samples[Math.ceil(samples.length*0.95)-1] : null,
    needsReview: db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('needs_review','dead_letter')").get().n,
    notificationFailures: db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status='failed'").get().n };
}

function fail(id, error, retryAfterMs = Number(process.env.JOB_RETRY_DELAY_MS || 30 * 1000)) {
  const timestamp = now();
  const maxAttempts = Number(process.env.JOB_MAX_ATTEMPTS || 5);
  const status = db.prepare(`
    UPDATE jobs SET status = CASE WHEN attempts >= ? THEN 'dead_letter' ELSE 'failed' END,
      lease_until = NULL, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?
  `).run(maxAttempts, timestamp + retryAfterMs, String(error || 'unknown error').slice(0, 500), timestamp, id);
  const row = db.prepare('SELECT status, attempts FROM jobs WHERE id = ?').get(id);
  return row || { status: status.changes ? 'failed' : 'unknown', attempts: 0 };
}

function recordDiagnostic({ jobId = null, kind, payload }) {
  db.prepare(`
    INSERT INTO diagnostics (job_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?)
  `).run(jobId, kind, JSON.stringify(payload || {}), now());
}

function stats() {
  const counts = db.prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status').all();
  counts.recentErrors = db.prepare("SELECT id, sender, subject, status, attempts, last_error, updated_at FROM jobs WHERE last_error IS NOT NULL ORDER BY updated_at DESC LIMIT 10").all();
  return counts;
}

function listDeadLetters(limit = 100) {
  return db.prepare("SELECT id, uid_validity, uid, received_at, sender, subject, status, attempts, last_error, result_json, created_at, updated_at FROM jobs WHERE status IN ('dead_letter','needs_review','resolved') ORDER BY updated_at DESC LIMIT ?").all(Math.max(1, Math.min(500, Number(limit) || 100)));
}

function getJob(id) {
  return db.prepare('SELECT id, uid_validity, uid, received_at, sender, subject, status, attempts, result_json, last_error, created_at, updated_at FROM jobs WHERE id = ?').get(id) || null;
}

function listDiagnostics(jobId, limit = 50) {
  return db.prepare('SELECT id, job_id, kind, payload_json, created_at FROM diagnostics WHERE job_id = ? ORDER BY created_at DESC LIMIT ?').all(jobId, Math.max(1, Math.min(200, Number(limit) || 50))).map((row) => {
    let payload; try { payload = JSON.parse(row.payload_json); } catch { payload = { raw: '[invalid diagnostic]' }; }
    return { ...row, payload };
  });
}

function retryJob(id) {
  const result = db.prepare("UPDATE jobs SET status='pending', attempts=0, next_attempt_at=0, lease_until=NULL, last_error=NULL, result_json=NULL, updated_at=? WHERE id=? AND status IN ('dead_letter','failed','needs_review')").run(now(), id);
  return result.changes === 1;
}

function resolveDeadLetter(id, note = '') {
  const result = db.prepare("UPDATE jobs SET status='resolved', lease_until=NULL, result_json=?, updated_at=? WHERE id=? AND status IN ('dead_letter','needs_review')").run(JSON.stringify({ resolvedAt: new Date().toISOString(), note: String(note).slice(0, 500) }), now(), id);
  return result.changes === 1;
}

function acquireServiceLock(leaseMs = 60 * 1000) {
  const owner = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  const timestamp = now();
  const acquire = db.transaction(() => {
    const existing = db.prepare('SELECT owner, lease_until FROM service_lock WHERE id = 1').get();
    if (existing && existing.lease_until > timestamp) {
      const ownerPid = Number(existing.owner.split('-')[0]);
      let alive = true;
      if (Number.isSafeInteger(ownerPid) && ownerPid > 0) {
        try { process.kill(ownerPid, 0); }
        catch (error) { if (error.code === 'ESRCH') alive = false; }
      }
      if (alive) throw new Error(`另一個 watcher 已持有服務鎖（owner=${existing.owner}）`);
    }
    db.prepare(`
      INSERT INTO service_lock (id, owner, lease_until) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, lease_until = excluded.lease_until
    `).run(owner, timestamp + leaseMs);
  });
  acquire();
  return owner;
}

function renewServiceLock(owner, leaseMs = 60 * 1000) {
  const result = db.prepare(
    'UPDATE service_lock SET lease_until = ? WHERE id = 1 AND owner = ?'
  ).run(now() + leaseMs, owner);
  return result.changes === 1;
}

function releaseServiceLock(owner) {
  db.prepare('DELETE FROM service_lock WHERE id = 1 AND owner = ?').run(owner);
}

function close() {
  if (db.open) db.close();
}

module.exports = {
  getCursor, ingest, recoverInterrupted, markAction, settle, review, addNotification,
  nextNotification, notificationResult, metrics,
  enqueue,
  recordRejected,
  reclaimStaleJobs,
  claimNext,
  complete,
  fail,
  recordDiagnostic,
  stats,
  listDeadLetters,
  getJob,
  listDiagnostics,
  retryJob,
  resolveDeadLetter,
  acquireServiceLock,
  renewServiceLock,
  releaseServiceLock,
  close,
  DB_PATH,
};
