'use strict';

const path = require('path');
const net = require('net');
const fs = require('fs');
const { checkFiles, writeStatus } = require('./startup-config');
const { fork, spawn } = require('child_process');

function supervise({ entry = path.join(__dirname, 'imap-watch.js'), env = process.env,
  heartbeatTimeoutMs = 7000, startupGraceMs = 20000, restartDelayMs = 1000,
  onEvent = event => console.log(`[supervisor] ${JSON.stringify(event)}`) } = {}) {
  let child;
  let timer;
  let restartTimer;
  let killTimer;
  let stopped = false;
  let lastHeartbeat;
  let startedAt;
  let terminating = false;
  let restarts = 0;
  function killTree() {
    if (!child || child.exitCode !== null) return;
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { if (child) child.kill('SIGKILL'); });
    } else child.kill('SIGKILL');
  }
  function terminate(reason) {
    if (!child || terminating) return;
    terminating = true;
    onEvent({ type: 'stopping', reason, pid: child.pid });
    if (child.connected) child.send({ type: 'stop' }, () => {});
    killTimer = setTimeout(killTree, 2000);
  }
  function launch() {
    if (stopped) return;
    const missing = entry === path.join(__dirname, 'imap-watch.js') ? checkFiles() : (fs.existsSync(entry) ? [] : [path.basename(entry)]);
    if (missing.length) {
      onEvent({ type: 'blocked', reason: 'missing-files', files: missing });
      restartTimer = setTimeout(launch, 30000);
      return;
    }
    terminating = false;
    lastHeartbeat = null;
    startedAt = Date.now();
    child = fork(entry, [], { cwd: path.join(__dirname, '..'), env,
      windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const launched = child;
    let reaped = false;
    onEvent({ type: 'started', pid: child.pid, restarts });
    child.on('message', message => {
      if (child !== launched) return;
      if (message && message.type === 'heartbeat') {
        lastHeartbeat = Date.now();
        if (message.connected && !launched.reportedReady) { launched.reportedReady = true; onEvent({ type: 'ready', pid: child.pid }); }
        if (message.activeJob && Date.now() - message.activeJob.startedAt > 40000) terminate('worker stalled');
        if (message.connected && message.lastScanAt && Date.now()-Date.parse(message.lastScanAt) > 25000) terminate('mail scanner stalled');
        if (!message.connected && message.lastReceiveAttemptAt && Date.now()-message.lastReceiveAttemptAt > 90000) terminate('reconnect loop stalled');
      }
    });
    child.on('error', error => onEvent({ type: 'error', message: error.message }));
    const onExit = (code, signal) => {
      if (reaped) return;
      reaped = true;
      clearInterval(timer); clearTimeout(killTimer);
      onEvent({ type: 'exited', pid: launched.pid, code, signal });
      if (launched.connected) { try { launched.disconnect(); } catch {} }
      launched.unref();
      child = null;
      restarts = Date.now() - startedAt > 30000 ? 1 : restarts + 1;
      if (!stopped && restarts >= 3) onEvent({ type: 'degraded', reason: 'repeated-worker-exits', restarts });
      if (!stopped) restartTimer = setTimeout(launch, Math.min(30000, restartDelayMs * 2 ** Math.min(restarts-1, 5)));
    };
    child.once('exit', onExit);
    timer = setInterval(() => {
      try { process.kill(launched.pid, 0); }
      catch (error) { if (error.code === 'ESRCH') { onExit(null, 'process-gone'); return; } }
      if ((lastHeartbeat && Date.now()-lastHeartbeat > heartbeatTimeoutMs)
        || (!lastHeartbeat && Date.now()-startedAt > startupGraceMs)) terminate('heartbeat missing');
    }, Math.min(1000, heartbeatTimeoutMs));
  }
  launch();
  return { stop() { stopped = true; clearTimeout(restartTimer); clearInterval(timer); terminate('supervisor shutdown'); },
    pid: () => child && child.pid };
}

if (require.main === module) {
  const lock = net.createServer(socket => socket.end());
  let controller;
  lock.on('error', error => {
    console.error('[supervisor]', error.code === 'EADDRINUSE' ? 'Another supervisor is already running' : error.message);
    process.exit(error.code === 'EADDRINUSE' ? 0 : 1);
  });
  lock.listen(3002, '127.0.0.1', () => { controller = supervise({ onEvent(event) {
    console.log(`[supervisor] ${JSON.stringify(event)}`);
    try { writeStatus({ phase: event.type, ...event }); } catch { console.error('[startup] unable to write startup-status.json'); }
  } }); });
  const stop = () => { if (controller) controller.stop(); lock.close(); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

module.exports = { supervise };
