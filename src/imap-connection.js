'use strict';

const { withDeadline } = require('./deadline');

async function runConnection({ client, store, legacy = {}, state, onJobs = () => {},
  intervalMs = 1000, timeoutMs = 12000, signal }) {
  let active = true;
  let failure = null;
  let timer;
  let finish;
  let scanning = false;
  let rescan = false;
  let currentScan = Promise.resolve();
  const lifecycle = new Promise(resolve => { finish = resolve; });
  const end = error => {
    if (!active) return;
    active = false;
    failure = error || new Error('IMAP connection closed');
    clearInterval(timer);
    try { client.close(); } catch {}
    finish();
  };
  // Install before connect and retain after close: late ENABLE errors are legal.
  client.on('error', end);
  client.on('close', () => end(new Error('IMAP connection closed')));
  const abort = () => end(new Error('IMAP stopped'));
  if (signal) signal.addEventListener('abort', abort, { once: true });

  async function scan() {
    if (!active) return;
    const validity = String(client.mailbox.uidValidity);
    let cursor = store.getCursor();
    if (!cursor) {
      // Migrate only an existing, matching high-water mark. Otherwise replay recent mail.
      const uid = String(legacy.uidValidity) === validity ? Number(legacy.lastUid || 0) : 0;
      store.ingest([], validity, uid);
      cursor = store.getCursor();
    }
    if (cursor.uid_validity !== validity) {
      store.ingest([], validity, 0);
      cursor = store.getCursor();
    }
    await client.noop();
    const query = cursor.uid ? { uid: `${cursor.uid + 1}:*` } : { since: new Date(Date.now() - 86400000) };
    const uids = (await client.search(query, { uid: true }) || []).filter(uid => uid > cursor.uid).sort((a,b) => a-b);
    for (let start = 0; start < uids.length; start += 25) {
      const messages = [];
      for await (const msg of client.fetch(uids.slice(start, start+25).join(','),
        { uid: true, internalDate: true, source: true }, { uid: true })) {
        if (!msg.source) throw new Error('IMAP message source missing');
        messages.push({ id: `imap:${validity}:${msg.uid}`, uidValidity: validity, uid: msg.uid,
          receivedAt: msg.internalDate ? new Date(msg.internalDate).getTime() : Date.now(), source: msg.source });
      }
      if (!active) throw failure;
      // Mail and cursor commit atomically; an interrupted fetch advances neither.
      store.ingest(messages, validity, Math.max(cursor.uid, ...messages.map(msg => msg.uid)));
      cursor = store.getCursor();
      if (messages.length) onJobs();
    }
    if (!active) throw failure;
    state.lastScanAt = new Date().toISOString();
    state.lastError = null;
    state.connected = true;
  }

  function requestScan() {
    if (!active) return;
    if (scanning) { rescan = true; return; }
    scanning = true;
    currentScan = (async () => {
      try {
        do {
          rescan = false;
          await withDeadline(scan, timeoutMs, () => end(new Error('IMAP scan timeout')), 'IMAP scan');
        } while (active && rescan);
      } catch (error) { end(error); }
      finally { scanning = false; }
    })();
  }

  try {
    if (signal && signal.aborted) throw new Error('IMAP stopped');
    await withDeadline(async () => {
      await client.connect();
      if (!active) throw failure;
      await client.mailboxOpen('INBOX');
    }, timeoutMs, () => end(new Error('IMAP connect timeout')), 'IMAP connect');
    if (!active) throw failure;
    client.on('exists', requestScan);
    requestScan();
    timer = setInterval(requestScan, intervalMs);
    await lifecycle;
    throw failure;
  } finally {
    end(failure);
    clearInterval(timer);
    state.connected = false;
    if (signal) signal.removeEventListener('abort', abort);
    await currentScan;
  }
}

module.exports = { runConnection };
