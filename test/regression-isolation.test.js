'use strict';

// Diagnostic characterization, not a production acceptance test.
// No dotenv, real credentials, mail, SQLite writes, or live website requests.
// Browser modules come from Git; all browser requests receive synthetic HTML.
// Legacy waits are shortened; results cannot be used as latency measurements.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { execFileSync, spawnSync } = require('node:child_process');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const baseline = '173cd74';
const current = 'bf92759';
const gitSource = (ref, file) => execFileSync('git', ['show', `${ref}:${file}`], { cwd: root, encoding: 'utf8' });

function loadSource(source, filename, dependencies, env = {}) {
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, __dirname: path.join(root, 'src'),
    process: { env, pid: 12345 }, Buffer, URL,
    console: { log() {}, warn() {}, error() {} },
    require(name) {
      if (!Object.hasOwn(dependencies, name)) throw new Error(`Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  }, { filename });
  return module.exports;
}

const candidate = 'https://www.netflix.com/account/update-primary-location?nftoken=SYNTHETIC&operation=update&lkid=UPDATE_HOUSEHOLD_REQUESTED_OTP_CTA';
let engine;
const startupTempDirectories = [];
function wrapLocator(locator) {
  return new Proxy(locator, { get(target, name) {
    if (name === 'first') return () => wrapLocator(target.first());
    if (name === 'waitFor') return options => target.waitFor({ ...options, timeout: 150 });
    const value = target[name];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

async function runBrowser(ref, html) {
  engine ||= await chromium.launch({ headless: true });
  const contexts = [];
  let clicks = 0;
  const facade = {
    on() {},
    async close() { await Promise.all(contexts.map(context => context.close())); },
    async newContext(options) {
      assert.equal(options.storageState, undefined, 'No production cookies allowed');
      const context = await engine.newContext({ ...options, serviceWorkers: 'block' });
      contexts.push(context);
      await context.exposeFunction('recordSyntheticClick', () => { clicks++; });
      // Catch every request, including subresources. Never route.continue().
      await context.route('**/*', route => route.fulfill({
        contentType: 'text/html', body: `<meta charset="utf-8">${html}`,
      }));
      return new Proxy(context, { get(target, name) {
        // Navigation allowlisting is intentionally outside this page-logic test.
        if (name === 'route') return async () => {};
        if (name === 'newPage') return async () => {
          const page = await target.newPage();
          return new Proxy(page, { get(actual, key) {
            if (key === 'waitForLoadState') return async () => {};
            if (key === 'waitForTimeout') return () => actual.waitForTimeout(5);
            if (key === 'getByRole') return (...args) => wrapLocator(actual.getByRole(...args));
            const value = actual[key];
            return typeof value === 'function' ? value.bind(actual) : value;
          } });
        };
        const value = target[name];
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    },
  };
  const source = gitSource(ref, 'src/browser.js');
  const browser = loadSource(source, `${ref}/browser.js`, {
    path, fs: { existsSync: () => false },
    playwright: { chromium: { launch: async () => facade } },
    './gmail': { maskUrl: value => value.split('?')[0] },
    './parser': { isCandidateUrl: value => value === candidate },
    './deadline': require('../src/deadline'),
  }, { HEADLESS: 'true' });
  let result;
  let timeout = false;
  try { result = await browser.openAndConfirm(candidate, { timeoutMs: 1200 }); }
  catch (error) {
    if (!/browser job timeout/.test(error.message)) throw error;
    timeout = true;
  } finally { await facade.close(); }
  return { clicks, result, timeout };
}

const success = 'Your Netflix Household has been updated';
const oneButton = label => `<button onclick="recordSyntheticClick();this.remove();document.body.append('${success}')">${label}</button>`;

test('control: both revisions click the canonical button; only new code proves success', async () => {
  const old = await runBrowser(baseline, oneButton('確認更新'));
  const next = await runBrowser(current, oneButton('確認更新'));
  assert.equal(old.clicks, 1);
  assert.equal(old.result.verified, undefined);
  assert.equal(next.clicks, 1);
  assert.equal(next.result.verified, true);
});

test('difference: longer confirmation label is accepted by old code, missed by new code', async () => {
  const old = await runBrowser(baseline, oneButton('確認更新 Netflix 同戶裝置'));
  const next = await runBrowser(current, oneButton('確認更新 Netflix 同戶裝置'));
  assert.equal(old.clicks, 1);
  assert.equal(next.clicks, 0);
  assert.equal(next.timeout, true);
});

test('regression: a hidden but attached first button blocks a different second button', async () => {
  const html = `<button onclick="recordSyntheticClick();this.hidden=true;document.getElementById('second').hidden=false">確認更新</button>
    <button id="second" hidden onclick="recordSyntheticClick();this.remove();document.body.append('${success}')">確認</button>`;
  const old = await runBrowser(baseline, html);
  const next = await runBrowser(current, html);
  assert.equal(old.clicks, 2);
  assert.equal(next.clicks, 1);
  assert.equal(next.timeout, true);
});

test('regression: reusing the same DOM button for a new step blocks progress', async () => {
  const html = `<button onclick="recordSyntheticClick();if(this.dataset.step){this.remove();document.body.append('${success}')}else{this.dataset.step='2';this.textContent='確認'}">確認更新</button>`;
  const old = await runBrowser(baseline, html);
  const next = await runBrowser(current, html);
  assert.equal(old.clicks, 2);
  assert.equal(next.clicks, 1);
  assert.equal(next.timeout, true);
});

test('classification limitation: help text containing unable to overrides success evidence', async () => {
  const next = await runBrowser(current, `${success}. If you are unable to watch on another device, see Help.`);
  assert.equal(next.result.verified, false);
  assert.equal(next.result.reason, 'page-error-or-expired-link');
});

function credentialProbe(ref, { preloaded = false, envValue = 'ENV-SYNTHETIC', stored = true } = {}) {
  const calls = [];
  const env = { IMAP_APP_PASSWORD: envValue, ...(preloaded ? { CREDENTIALS_PRELOADED: 'true' } : {}) };
  const secrets = loadSource(gitSource(ref, 'src/secrets.js'), `${ref}/secrets.js`, {
    path, fs: {
      existsSync: () => stored,
      readFileSync: () => 'SYNTHETIC-ENCRYPTED-FILE',
      mkdirSync() { throw new Error('Credential writes prohibited'); },
    },
    child_process: { spawnSync(command, args, options) {
      calls.push({ command, args, options });
      return { status: 0, stdout: 'STORED-SYNTHETIC' };
    } },
  }, env);
  return { value: secrets.getSecret('IMAP_APP_PASSWORD', { migrate: false }), calls };
}

test('credential difference: new stored secret takes precedence over changed environment', () => {
  assert.match(gitSource(baseline, 'src/imap-watch.js'), /process\.env\.IMAP_APP_PASSWORD/);
  const probe = credentialProbe(current);
  assert.equal(probe.value, 'STORED-SYNTHETIC');
  assert.equal(probe.calls.length, 1);
});

test('credential difference: preloading removes the hidden synchronous PowerShell child', () => {
  const cold = credentialProbe(current);
  const warm = credentialProbe(current, { preloaded: true });
  assert.equal(cold.calls[0].command, 'powershell.exe');
  assert.equal(cold.calls[0].options.windowsHide, true);
  assert.equal(warm.calls.length, 0);
  assert.equal(warm.value, 'ENV-SYNTHETIC');
});

test('credential history: 901cd31 had no spawn timeout; bf92759 adds eight seconds', () => {
  assert.equal(credentialProbe('901cd31').calls[0].options.timeout, undefined);
  assert.equal(credentialProbe(current).calls[0].options.timeout, 8000);
});

test('startup difference: BAT now depends on a PowerShell preloader and supervisor', () => {
  const old = gitSource(baseline, 'start-bot.bat');
  const next = gitSource(current, 'start-bot.bat');
  assert.match(old, /--use-system-ca src\\imap-watch\.js/);
  assert.doesNotMatch(old, /start-service\.ps1/);
  assert.match(next, /start-service\.ps1/);
  assert.match(gitSource(current, 'start-service.ps1'), /src\\supervisor\.js/);
});

test('startup configuration mismatch: helper honors CREDENTIAL_DIR, preloader does not', () => {
  assert.match(gitSource(current, 'src/secrets.js'), /process\.env\.CREDENTIAL_DIR/);
  const launcher = gitSource(current, 'start-service.ps1');
  assert.match(launcher, /data\\credentials\\/);
  assert.doesNotMatch(launcher, /\$env:CREDENTIAL_DIR/);
});

function runStartup({ corrupt = false, custom = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'netflix-startup-isolation-'));
  try {
    fs.mkdirSync(path.join(temp, 'src'));
    fs.mkdirSync(path.join(temp, 'data', 'credentials'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'start-service.ps1'), gitSource(current, 'start-service.ps1'), 'utf8');
    // Replace the child, not the launcher's behavior. This probe never starts a service.
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'startup-probe.js'), path.join(temp, 'src', 'supervisor.js'));
    const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']
      .filter(name => process.env[name]).map(name => [name, process.env[name]]));
    if (custom) {
      env.CREDENTIAL_DIR = path.join(temp, 'custom-credentials');
      fs.mkdirSync(env.CREDENTIAL_DIR);
      fs.writeFileSync(path.join(env.CREDENTIAL_DIR, 'imap-app-password.dpapi'), 'INVALID-SYNTHETIC');
    } else env.IMAP_APP_PASSWORD = 'SYNTHETIC-NOT-A-REAL-PASSWORD';
    if (corrupt) fs.writeFileSync(path.join(temp, 'data', 'credentials', 'imap-app-password.dpapi'), 'INVALID-SYNTHETIC');
    // Match existing BAT invocation, including process-scoped script policy.
    // No Set-ExecutionPolicy, antivirus settings, or production scripts are changed.
    const child = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(temp, 'start-service.ps1'), '-NodePath', process.execPath],
    { env, encoding: 'utf8', windowsHide: true, timeout: 10000 });
    if (child.error) throw child.error;
    return { status: child.status, error: child.stderr, probe: child.status === 0 ? JSON.parse(child.stdout.trim()) : null };
  } finally {
    assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()));
    startupTempDirectories.push(temp);
  }
}

test('isolated Windows launcher starts a harmless child with synthetic environment credentials',
  { skip: process.platform !== 'win32' }, () => {
    const result = runStartup();
    assert.equal(result.status, 0, result.error);
    assert.equal(result.probe.started, true);
    assert.equal(result.probe.preloaded, true);
    assert.equal(result.probe.secretPresent, true);
  });

test('isolated Windows launcher aborts before starting its child when a credential file is corrupt',
  { skip: process.platform !== 'win32' }, () => {
    const result = runStartup({ corrupt: true });
    assert.notEqual(result.status, 0);
    assert.match(result.error, /FromBase64String/);
    assert.equal(result.probe, null);
  });

test('isolated Windows launcher ignores custom credential directory yet declares preload complete',
  { skip: process.platform !== 'win32' }, () => {
    const result = runStartup({ custom: true });
    assert.equal(result.status, 0, result.error);
    assert.equal(result.probe.preloaded, true);
    assert.equal(result.probe.secretPresent, false);
  });

after(async () => {
  if (engine) await engine.close();
  for (const temp of startupTempDirectories) {
    assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()));
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
