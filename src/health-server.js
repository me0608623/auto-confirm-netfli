'use strict';

const express = require('express');

function createHealthServer({ queue, getState, ai, port = Number(process.env.HEALTH_PORT || 3001) } = {}) {
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  const state = () => (typeof getState === 'function' ? getState() : {});
  const safeJob = (job) => job ? ({ ...job, last_error: job.last_error ? String(job.last_error).slice(0, 500) : null }) : null;
  app.get(['/health', '/healthz'], (_req, res) => {
    const s = state();
    const scanAgeMs = s.lastScanAt ? Date.now() - Date.parse(s.lastScanAt) : null;
    const activeJobAgeMs = s.activeJob ? Date.now() - s.activeJob.startedAt : null;
    const metrics = queue.metrics ? queue.metrics() : {};
    const ok = !s.lastError && s.connected !== false && scanAgeMs !== null && scanAgeMs < 15000
      && (activeJobAgeMs === null || activeJobAgeMs < 35000);
    res.status(ok ? 200 : 503).set('Cache-Control', 'no-store').json({ ok,
      attentionRequired: !!(metrics.needsReview || metrics.notificationFailures || s.lastNotificationError),
      pid: process.pid, uptimeSec: Math.round(process.uptime()), ...s, scanAgeMs, activeJobAgeMs,
      queue: queue.stats(), metrics, ai: ai.getCircuitState() });
  });
  app.get('/api/queue', (_req, res) => res.json({ stats: queue.stats() }));
  app.get('/api/dead-letter', (req, res) => res.json({ jobs: queue.listDeadLetters(req.query.limit) }));
  app.get('/api/dead-letter/:id', (req, res) => {
    const job = queue.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'not found' });
    return res.json({ job: safeJob(job), diagnostics: queue.listDiagnostics(req.params.id) });
  });
  app.post('/api/dead-letter/:id/retry', (req, res) => res.json({ ok: queue.retryJob(req.params.id) }));
  app.post('/api/dead-letter/:id/resolve', (req, res) => res.json({ ok: queue.resolveDeadLetter(req.params.id, req.body && req.body.note) }));
  app.get('/review', (_req, res) => res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Netflix Bot Review</title><style>body{font:14px system-ui;margin:2rem}li{margin:1rem 0;padding:1rem;border:1px solid #ddd}button{margin-right:.5rem}</style><h1>Dead-letter 人工審核</h1><ul id="list">載入中…</ul><script>async function load(){const d=await fetch('/api/dead-letter').then(r=>r.json());document.querySelector('#list').innerHTML=d.jobs.map(j=>'<li><b>'+j.id+'</b><br>'+String(j.sender||'')+' — '+String(j.subject||'')+'<br>錯誤：'+String(j.last_error||'')+'<br><button onclick="act(\\''+j.id+'\\',\\'retry\\')">重試</button><button onclick="act(\\''+j.id+'\\',\\'resolve\\')">標記已審核</button></li>').join('')||'<li>目前沒有死信</li>'}async function act(id,op){await fetch('/api/dead-letter/'+encodeURIComponent(id)+'/'+op,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({note:'web review'})});load()}load()</script>`));
  const server = app.listen(port, '127.0.0.1');
  return { app, server, port: () => (server.address() && server.address().port) || port, close: () => new Promise((resolve) => server.close(resolve)) };
}

module.exports = { createHealthServer };
