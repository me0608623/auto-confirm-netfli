'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const REQUIRED = ['src/startup-config.js', 'src/imap-watch.js', 'src/supervisor.js', 'src/browser.js',
  'src/secrets.js', 'src/queue.js', 'src/imap-connection.js', 'src/job-worker.js',
  'src/message-handler.js', 'src/mailer.js', 'src/deadline.js', 'src/health-server.js',
  'src/gmail.js', 'src/parser.js', 'src/sender-verifier.js', 'src/redaction.js',
  'src/ai-advisor.js', 'src/netflix-login-auto.js'];

function checkFiles(root = ROOT) {
  return REQUIRED.filter(file => {
    try { return !fs.statSync(path.join(root, file)).isFile(); } catch { return true; }
  });
}
function writeStatus(status, root = ROOT) {
  const directory = path.join(root, 'logs');
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(directory, 'startup-status.json');
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...status, at: new Date().toISOString() }));
  fs.renameSync(temp, target);
}
function config(root = ROOT, env = process.env) {
  const missing = checkFiles(root);
  if (missing.length) throw new Error(`missing-files: ${missing.join(', ')}`);
  const parsed = require('dotenv').config({ path: path.join(root, '.env'), quiet: true }).parsed || {};
  const credentialDir = path.resolve(root, env.CREDENTIAL_DIR || parsed.CREDENTIAL_DIR || 'data/credentials');
  if (!(env.IMAP_USER || parsed.IMAP_USER)) throw new Error('missing-configuration: IMAP_USER');
  if (!(env.IMAP_APP_PASSWORD || parsed.IMAP_APP_PASSWORD || fs.existsSync(path.join(credentialDir, 'imap-app-password.dpapi')))) {
    throw new Error('missing-configuration: IMAP_APP_PASSWORD');
  }
  return { credentialDir };
}
if (require.main === module) {
  try { console.log(JSON.stringify(config())); }
  catch (error) {
    // Never include arbitrary dotenv values or credential contents in diagnostics.
    const reason = /^(missing-files|missing-configuration):/.test(error.message) ? error.message : 'configuration-unreadable';
    try { writeStatus({ phase: 'blocked', reason }); } catch {}
    console.error(`[startup:FATAL] ${reason}`);
    process.exitCode = 78;
  }
}
module.exports = { checkFiles, writeStatus, config, REQUIRED };
