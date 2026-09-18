# Reliability and the five-second target

The target is Gmail's `INTERNALDATE` to positive Netflix page confirmation, not SMTP send time or button-click time. Gmail dates have one-second precision and the local clock must be accurate. Notification delivery is recorded separately and is not part of this target. OTP extraction is not confirmation that a device has entered the code.

`start-hidden.vbs` → `start-bot.bat` → `start-service.ps1` → `src/supervisor.js` → `src/imap-watch.js`.
The PowerShell launcher decrypts DPAPI credentials once and passes them in process memory. This avoids synchronous credential-helper subprocesses hanging inside hidden Node workers. Secrets are never written into command arguments or plaintext launcher files.
The existing Windows Startup shortcut starts this chain **after Windows sign-in**, not before sign-in. Port 3002 prevents duplicate supervisors. The database lease prevents duplicate watchers. Foreground `npm run imap` runs only the watcher; use the startup chain for supervision.

- Persistent IMAP connection, new-mail events, and a one-second NOOP/search backstop avoid repeated TLS/authentication. Errors are listened for before connect and after close. Connection/scan deadlines close the actual connection; reconnect backs off up to 15 seconds (60 seconds for bad credentials).
- Raw mail is encrypted and committed in the same SQLite transaction as its UID cursor. A failed write does not acknowledge mail. WAL uses FULL synchronization. Workers actually claim persisted jobs; startup recovers interrupted work. Duplicate UIDs do not enqueue twice.
- A warmed Chromium process creates a fresh context from saved login state for each job. No random sleeps, network-idle waits, or fixed eight-second second-button delay. URL and unique-link rules still apply. A click without positive success text is not success.
- Browser operations have a 20-second cancellation deadline; whole jobs have 30 seconds. These are recovery limits, **not** five-second guarantees. Pre-action failures retry with bounded backoff. Before clicking, a durable action marker is written. If a process dies or times out after that point, the result goes to `needs_review` rather than blindly replaying a possibly successful external action. Exactly-once execution across Netflix and SQLite cannot be guaranteed.
- Outcomes and encrypted notifications are committed together. SMTP has a 15-second timeout and requires acceptance of the message. Notification retries never re-run verification. SMTP delivery can be duplicated if acceptance occurs just before a disconnect/crash; it cannot provide exactly-once delivery.
- Unknown email templates, ambiguous links, expired links, and unconfirmed outcomes are visible for review. Five exhausted attempts become dead letters. AI has no execution authority and does not block workers. Login recovery runs in a separate bounded process, with a five-minute cooldown; challenges may require manual login.
- Independent parent watches one-second IPC heartbeats and operating-system process existence. Missing heartbeats or stalled jobs/scans trigger restart, including hung event loops. Locks owned by a confirmed-dead process are reclaimed immediately; uncertain ownership waits for its 15-second lease. Recovery is not a five-second SLA.

## Health and review

`http://127.0.0.1:3001/health` reports actual successful scan age, active job age, connection errors, attention-required status, last result, queue counts, and verified-sample metrics (`verifiedSamples`, `within5s`, `p95Ms`). No successful scan in 15 seconds returns HTTP 503. `ok` reports service health; `attentionRequired` reports unresolved jobs/notifications. Neither means every email was verified.

`http://127.0.0.1:3001/review` lists unresolved jobs. Inspect outcome before retrying an uncertain click. Each launcher writes a unique `logs/supervisor-*.log`, so a locked old Windows log cannot prevent startup. Queue and outbox survive restart; keep `.env`, OS credentials, and `data/` private and backed up together.

## Verification

`npm test` runs parser/security tests and isolated fault-injection tests with a temporary encrypted database. Browser fixtures use real Playwright with intercepted requests; no real Netflix confirmation or email is sent. Coverage includes atomic rollback, deduplication, crash recovery, expired leases, delayed IMAP errors, stuck commands, missed push events, worker timeouts, SMTP hangs/disconnects, positive page evidence, stale health, and supervisor crash/hang recovery.

Synthetic end-to-end timing measures local logic only. A fresh real Netflix request is needed to measure Gmail → Netflix latency on this computer. Do not replay consumed links as a benchmark. No software change guarantees five seconds during network failure, service throttling, login expiry, CAPTCHA, sleep/shutdown, disk failure, changed templates, or a backlog of requests. The system keeps failures visible and attempts bounded recovery instead of claiming those cases succeeded.

Playwright discourages `networkidle` as a readiness signal: https://playwright.dev/docs/api/class-page#page-wait-for-load-state. IMAP configuration: https://imapflow.com/docs/api/imapflow-client/.
