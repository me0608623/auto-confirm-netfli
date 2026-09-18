'use strict';

/**
 * IMAP IDLE 模式（推薦）：完全本機、事件觸發、無 polling。
 *
 *   node src/imap-watch.js   （或 npm run imap）
 *
 * 流程：
 *   Gmail IMAP 伺服器 --IDLE 推送新信事件--> 本腳本
 *   → 抓取新信原文 → mailparser 取 HTML
 *   → parser 篩 Netflix Household 候選連結（6 條件）
 *   → 候選不是剛好 1 個 → 停止
 *   → 剛好 1 個 → Playwright（role 定位）開啟並自動點擊確認
 *
 * 不需要：Google Cloud、Pub/Sub、ngrok、OAuth、續 watch。
 * 只需要：.env 的 IMAP_USER + IMAP_APP_PASSWORD（Google 應用程式密碼）。
 *
 * 安全限制同主規格：無 Gmail 網頁 XPath、無座標點擊、log 遮蔽 token、
 * 候選 ≠1 即停止。斷線自動重連。
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { loadState, saveState, maskUrl } = require('./gmail');
const { findNetflixCandidates } = require('./parser');
const { openAndConfirm, openAndGetOtp } = require('./browser');
const { autoLogin } = require('./netflix-login-auto');
const { sendMail } = require('./mailer');
const { getSecret } = require('./secrets');
const jobStore = require('./queue');
const aiAdvisor = require('./ai-advisor');
const { createHealthServer } = require('./health-server');
const runtimeState = { lastScanAt: null, lastJobAt: null, lastError: null };

// 登入過期時是否自動重登（email 登入碼，無人值守）。預設開。
const AUTO_RELOGIN = String(process.env.AUTO_RELOGIN || 'true').toLowerCase() !== 'false';
// 自動重登瀏覽器是否無頭。預設有頭（需 DISPLAY；登入頁有 reCAPTCHA，有頭較不易被擋）。
const AUTO_RELOGIN_HEADLESS = String(process.env.AUTO_RELOGIN_HEADLESS || 'false').toLowerCase() === 'true';

// 自動重登並回報結果；成功回傳 true
async function tryAutoRelogin(reason) {
  if (!AUTO_RELOGIN) {
    console.log('[imap] AUTO_RELOGIN=false，略過自動重登');
    return false;
  }
  console.log(`[imap] 偵測到登入過期（${reason}），啟動自動重登…`);
  try {
    await autoLogin({ headless: AUTO_RELOGIN_HEADLESS });
    console.log('[imap] 自動重登成功');
    return true;
  } catch (e) {
    console.error('[imap] 自動重登失敗:', e.message);
    return false;
  }
}

const IMAP_HOST = process.env.IMAP_HOST || 'imap.gmail.com';
const IMAP_PORT = Number(process.env.IMAP_PORT || 993);
// 定時補掃間隔（毫秒）；IDLE 仍為主要即時觸發，此為推送延遲時的後盾。0 = 關閉
const BACKSTOP_MS = Number(process.env.BACKSTOP_MS || 20000);
const IMAP_USER = process.env.IMAP_USER;
// 應用程式密碼可能帶空格，去除後使用
const IMAP_PASS = getSecret('IMAP_APP_PASSWORD').replace(/\s+/g, '');

if (!IMAP_USER || !IMAP_PASS) {
  console.error('[imap] 缺少 IMAP_USER 或 IMAP_APP_PASSWORD，請設定 .env（見 README「IMAP IDLE 模式」）');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 序列佇列：多封新信同時到達時逐一處理，避免同時開多個瀏覽器
// ---------------------------------------------------------------------------
let queue = Promise.resolve();
function enqueue(job) {
  queue = queue.then(job).catch((err) => {
    console.error('[imap] 處理失敗:', err.message);
  });
  return queue;
}

// ---------------------------------------------------------------------------
// 單封信處理：HTML → 候選連結 → 唯一候選才點擊
// ---------------------------------------------------------------------------
async function processMessage(dedupKey, source) {
  const parsed = await simpleParser(source);
  const subject = parsed.subject || '(無主旨)';
  const from = (parsed.from && parsed.from.text) || '(未知寄件者)';
  console.log(`[imap] 新信 ${dedupKey} from="${from}" subject="${subject}"`);

  const html = parsed.html;
  if (!html) {
    console.log('[imap] 此信無 HTML 內文，略過');
    return;
  }

  const candidates = findNetflixCandidates(html);

  if (candidates.length === 0) {
    console.log('[imap] 無符合條件的 Netflix 候選連結，略過此信');
    return;
  }

  // 安全限制：候選不是剛好 1 個 → 停止，不點擊
  if (candidates.length !== 1) {
    console.error(`[imap] 候選連結數量為 ${candidates.length}（≠1），依安全限制停止處理此信：`);
    candidates.forEach((c, i) => console.error(`  [${i + 1}] "${c.text}" ${maskUrl(c.href)}`));
    return;
  }

  const cand = candidates[0];
  console.log(`[imap] 唯一候選連結 type=${cand.type}，交給 Playwright: ${maskUrl(cand.href)}`);

  if (cand.type === 'household-confirm') {
    // 狀況一：點確認按鈕（含跳轉頁），完成後回傳通知信
    let result = await openAndConfirm(cand.href);
    console.log(`[imap] 完成(household-confirm): 點擊 ${result.clickCount || 0} 次 finalUrl=${result.finalUrl}`);

    // 登入過期 → 自動重登後重試一次
    let reloggedIn = false;
    if (result.needLogin) {
      reloggedIn = await tryAutoRelogin('household-confirm 被導向登入頁');
      if (reloggedIn) {
        console.log('[imap] 重登後重試 household 確認…');
        result = await openAndConfirm(cand.href);
        console.log(`[imap] 重試完成(household-confirm): 點擊 ${result.clickCount || 0} 次 finalUrl=${result.finalUrl}`);
      }
    }

    let subject;
    if (result.needLogin) {
      // 重登失敗，或重登後仍被導向登入頁
      subject = reloggedIn
        ? '自動腳本：已自動重登但仍無法確認（連結可能已過期）'
        : '自動腳本：Netflix 登入已過期且自動重登失敗，需人工處理';
    } else if ((result.clickCount || 0) > 0) {
      subject = reloggedIn
        ? '自動腳本已自動重登並協助更新同戶裝置確認'
        : '自動腳本已經協助更新同戶裝置確認';
    } else {
      subject = '自動腳本：未找到確認按鈕（可能連結已過期或已處理）';
    }
    try {
      await sendMail({
        subject,
        body:
          `處理信件：${dedupKey}\n` +
          `點擊次數：${result.clickCount || 0}\n` +
          `最終頁面：${result.finalUrl}`,
      });
      console.log(`[imap] 已回傳通知信，標題：「${subject}」`);
    } catch (e) {
      console.error('[imap] 回傳通知信失敗:', e.message);
    }
  } else if (cand.type === 'travel-otp') {
    // 狀況二：讀 OTP → 以代碼為標題寄信給自己
    let result = await openAndGetOtp(cand.href);
    if (!result.code && result.needLogin) {
      const reloggedIn = await tryAutoRelogin('travel-otp 被導向登入頁');
      if (reloggedIn) {
        console.log('[imap] 重登後重試讀取 OTP…');
        result = await openAndGetOtp(cand.href);
      }
    }
    if (!result.code) {
      console.error('[imap] 未取得 OTP 代碼（重登後仍失敗或連結過期），不寄信');
      return;
    }
    await sendMail({
      subject: result.code,
      body: `Netflix travel verification code: ${result.code}\n(自動擷取並寄出)`,
    });
    console.log(`[imap] 完成(travel-otp): 已將代碼 ${result.code} 以標題寄給自己`);
  } else {
    console.warn(`[imap] 未知候選 type=${cand.type}，不處理`);
  }
}

// ---------------------------------------------------------------------------
// 以 UID 高水位掃描：處理「lastUid 之後」的所有新信，以 uidValidity:uid 去重。
// 不論是 'exists' 事件或重連後補掃，都呼叫這支 → 重連期間到達的信不會漏接。
// 同一時間只允許一次掃描，避免事件與補掃互相重入。
// ---------------------------------------------------------------------------
let scanning = false;

async function scanNewMail(client, reason) {
  if (scanning) return; // 已有掃描進行中
  scanning = true;
  runtimeState.lastScanAt = new Date().toISOString();
  try {
    const uidValidity = String(client.mailbox.uidValidity);
    let state = loadState();

    // uidValidity 改變（信箱重建）→ 重設高水位
    if (state.uidValidity && state.uidValidity !== uidValidity) {
      console.warn('[imap] uidValidity 改變，重設 UID 高水位');
      state.lastUid = 0;
      state.uidValidity = uidValidity;
      saveState(state);
    }

    const sinceUid = Number(state.lastUid || 0);
    // 首次（無高水位）→ 以目前最大 UID 當基準，不回頭處理舊信
    if (!sinceUid) {
      const baseline = Math.max(0, Number(client.mailbox.uidNext || 1) - 1);
      state.uidValidity = uidValidity;
      state.lastUid = baseline;
      saveState(state);
      console.log(`[imap] 建立 UID 基準=${baseline}（不處理既有舊信）`);
      return;
    }

    // 輕量探測：UID SEARCH 找出高水位之後的新信（不抓內文）。
    // 不可依賴 client.mailbox.uidNext —— IDLE 期間該值不會更新，一旦 exists 推送
    // 漏接，定時補掃會永遠短路成「無新信」，直到重連才補到（曾造成數小時延遲）。
    // Gmail 只在 NOOP / IDLE 推送時才向本 session 公佈新信；先 NOOP 逼出
    // 未公佈的 EXISTS，否則接下來的 UID SEARCH 永遠看不到新信
    await client.noop();
    const probe = await client.search({ uid: `${sinceUid + 1}:*` }, { uid: true });
    const newUids = (probe || []).filter((u) => u > sinceUid); // `N:*` 至少會回最後一封舊信
    if (process.env.DEBUG_SCAN) console.log(`[imap] probe(${reason}) since=${sinceUid} raw=${JSON.stringify(probe)} new=${JSON.stringify(newUids)}`);
    if (newUids.length === 0) {
      return; // 無新信
    }

    const processed = new Set(state.processedMessageIds || []);
    let maxUid = sinceUid;
    let found = 0;

    // 單一 fetch 直接連 source 一起抓，不在迴圈內再開 fetchOne（同一連線一次只能跑一個
    // 指令，巢狀 fetch 會死鎖）。
    // 先把要處理的收集起來，迴圈結束（fetch 串流關閉）後再 enqueue。
    const toProcess = [];
    for await (const msg of client.fetch(newUids.join(','), { uid: true, envelope: true, internalDate: true, source: true }, { uid: true })) {
      if (msg.uid > maxUid) maxUid = msg.uid;
      if (msg.uid <= sinceUid) continue; // N:* 重撈的舊信
      const dedupKey = `imap:${uidValidity}:${msg.uid}`;
      if (processed.has(dedupKey)) continue;

      processed.add(dedupKey);
      const s = loadState();
      s.processedMessageIds.push(dedupKey);
      s.uidValidity = uidValidity;
      s.lastUid = Math.max(Number(s.lastUid || 0), msg.uid);
      saveState(s);

      // 偵測延遲 = 現在 - 信件 internalDate（看是「信來得慢」還是「偵測慢」）
      const recv = msg.internalDate ? new Date(msg.internalDate).getTime() : null;
      if (recv) {
        const lagSec = Math.round((Date.now() - recv) / 1000);
        console.log(`[imap] UID ${msg.uid} 偵測延遲約 ${lagSec}s（信件時間 ${new Date(recv).toISOString()}）`);
      }

      found++;
      toProcess.push({ dedupKey, uid: msg.uid, uidValidity, source: msg.source, recv });
    }

    for (const item of toProcess) {
      jobStore.enqueue({ id: item.dedupKey, uidValidity: item.uidValidity, uid: item.uid, receivedAt: item.recv, source: item.source });
      enqueue(() =>
        processMessage(item.dedupKey, item.source).then(() => {
          runtimeState.lastJobAt = new Date().toISOString();
          jobStore.complete(item.dedupKey, { completedAt: new Date().toISOString() });
          if (item.recv) {
            console.log(`[imap] ${item.dedupKey} 端到端耗時 ${Math.round((Date.now() - item.recv) / 1000)}s（信件抵達 → 處理完成）`);
          }
        })
      );
    }

    // 更新高水位（即使沒有新信也記錄目前最大）
    const s2 = loadState();
    s2.uidValidity = uidValidity;
    s2.lastUid = Math.max(Number(s2.lastUid || 0), maxUid);
    saveState(s2);

    if (found > 0) console.log(`[imap] ${reason}：補處理 ${found} 封新信（UID > ${sinceUid}）`);
  } finally {
    scanning = false;
  }
}

// ---------------------------------------------------------------------------
// 短連線輪詢：每輪「連上 → 掃 lastUid 之後的新信 → 處理 → 斷線」。
// 為何不用 IDLE：本機環境（Kaspersky/網路）會殺長連線，IDLE 連線反覆 Socket
// timeout、甚至卡死；短連線每次只活 2-3 秒，來不及被殺，遠比 IDLE 穩定。
// processMessage（Playwright/SMTP）不依賴此 IMAP 連線，掃完即可斷線。
// ---------------------------------------------------------------------------
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 3000);
const POLL_TIMEOUT_MS = Number(process.env.POLL_TIMEOUT_MS || 45000);

async function pollOnce() {
  const client = new ImapFlow({
    host: IMAP_HOST,
    port: IMAP_PORT,
    secure: true,
    auth: { user: IMAP_USER, pass: IMAP_PASS },
    logger: false,
    socketTimeout: Number(process.env.IMAP_SOCKET_TIMEOUT_MS || 30000),
  });
  let connectionError = null;
  let timedOut = false;
  client.on('error', (error) => { connectionError = error; });
  const timeout = setTimeout(() => {
    timedOut = true;
    try { client.close(); } catch {}
  }, POLL_TIMEOUT_MS);
  scanning = false; // 每輪獨立，重置旗標
  let lock = null;
  try {
    await client.connect();
    if (timedOut) throw new Error(`輪詢逾時 ${POLL_TIMEOUT_MS}ms`);
    lock = await client.getMailboxLock('INBOX');
    await scanNewMail(client, '輪詢');
  } finally {
    clearTimeout(timeout);
    if (lock) lock.release();
    try { await client.logout(); } catch { try { await client.close(); } catch { /* ignore */ } }
    // ImapFlow 的 ENABLE/AUTH command 可能在 close/logout 後才發出延遲 error；
    // 不要移除 listener，否則晚到的 EventEmitter error 會再次終止 Node。
  }
  if (connectionError) throw connectionError;
  if (timedOut) throw new Error(`輪詢逾時 ${POLL_TIMEOUT_MS}ms`);
}

async function runPollLoop() {
  console.log(`[imap] 短連線輪詢模式，每 ${Math.round(POLL_INTERVAL_MS / 1000)}s 檢查一次 (${IMAP_USER})`);
  let firstError = true;
  for (;;) {
    try {
      await pollOnce();
      firstError = true;
    } catch (err) {
      if (isAuthError(err)) exitOnAuth();
      // 連線類錯誤是這個環境的常態，僅在狀態變化時記錄一次，避免洗版
      if (firstError) {
        console.error('[imap] 輪詢失敗（將持續重試）:', err.message);
        firstError = false;
      }
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

// ---------------------------------------------------------------------------
// IDLE 常駐模式（適合「沒有 TLS 攔截防毒、網路穩」的機器，可拿到近即時觸發）。
// 含強化：連線後補掃、exists 即時、每 BACKSTOP_MS 健康檢查，連線一死即乾淨重連。
// ---------------------------------------------------------------------------
async function runIdleConnection() {
  const client = new ImapFlow({
    host: IMAP_HOST,
    port: IMAP_PORT,
    secure: true,
    auth: { user: IMAP_USER, pass: IMAP_PASS },
    logger: false,
    // 收緊逾時：死連線越早被判定，越早重連補掃（目標：任何時刻寄信 30s 內處理完）
    socketTimeout: Number(process.env.IMAP_SOCKET_TIMEOUT_MS || 30000),
    maxIdleTime: Number(process.env.IMAP_MAX_IDLE_MS || 55000),
  });

  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  scanning = false;

  let finish;
  const lifecycle = new Promise((resolve) => { finish = resolve; });
  let done = false;
  const end = (why) => { if (done) return; done = true; console.log(`[imap] 結束本次連線並重連：${why}`); finish(); };

  client.on('error', (err) => end('連線錯誤: ' + err.message));
  client.on('close', () => end('連線已關閉'));

  let timer = null;
  try {
    console.log(`[imap] 已連線 ${IMAP_HOST} (${IMAP_USER})，INBOX 現有 ${client.mailbox.exists} 封`);
    await scanNewMail(client, '連線後補掃').catch((e) => console.error('[imap] 補掃失敗:', e.message));
    console.log(`[imap] IDLE 監聽中（健康檢查每 ${Math.round(BACKSTOP_MS / 1000)}s），等待新信件...`);

    client.on('exists', (data) => {
      console.log(`[imap] 收到新信事件: ${data.prevCount} -> ${data.count}`);
      scanNewMail(client, 'exists 事件').catch((e) => {
        if (/not available|connection|closed|socket|timeout/i.test(e.message)) end('掃描連線中斷: ' + e.message);
        else console.error('[imap] 抓取新信失敗:', e.message);
      });
    });

    if (BACKSTOP_MS > 0) {
      timer = setInterval(() => {
        if (!client.usable) { end('偵測到連線不可用'); return; }
        scanNewMail(client, '定時補掃').catch((e) => {
          if (/not available|connection|closed|socket|timeout/i.test(e.message)) end('掃描連線中斷: ' + e.message);
          else console.error('[imap] 定時補掃失敗:', e.message);
        });
      }, BACKSTOP_MS);
    }

    await lifecycle;
  } finally {
    if (timer) clearInterval(timer);
    lock.release();
    try { await client.close(); } catch { /* ignore */ }
  }
}

async function runIdleLoop() {
  console.log(`[imap] IDLE 常駐模式 (${IMAP_USER})`);
  let attempt = 0;
  for (;;) {
    try {
      await runIdleConnection();
      attempt = 0;
    } catch (err) {
      if (isAuthError(err)) exitOnAuth();
      console.error('[imap] 連線失敗:', err.message);
    }
    attempt++;
    const delaySec = Math.min(20, 5 * attempt);
    console.log(`[imap] ${delaySec}s 後重新連線（第 ${attempt} 次）...`);
    await new Promise((r) => setTimeout(r, delaySec * 1000));
  }
}

function isAuthError(err) {
  return !!(err && (err.authenticationFailed || /AUTHENTICATIONFAILED|invalid credentials/i.test(err.message || '')));
}
function exitOnAuth() {
  console.error('[imap] 認證失敗：請確認 IMAP_USER / IMAP_APP_PASSWORD（需為應用程式密碼，非一般登入密碼）');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 進入點：WATCH_MODE=poll（預設，最穩，適合有 Kaspersky 等 TLS 攔截的機器）
//        WATCH_MODE=idle（近即時，適合乾淨/網路穩的常駐機）
// ---------------------------------------------------------------------------
const WATCH_MODE = (process.env.WATCH_MODE || 'poll').toLowerCase();
let serviceOwner;
let healthServer;
try {
  serviceOwner = jobStore.acquireServiceLock();
  const heartbeat = setInterval(() => {
    if (!jobStore.renewServiceLock(serviceOwner)) process.exit(1);
  }, Number(process.env.SERVICE_LOCK_HEARTBEAT_MS || 30000));
  heartbeat.unref();
  const release = () => { try { jobStore.releaseServiceLock(serviceOwner); } catch {} try { if (healthServer) healthServer.close(); } catch {} };
  process.once('SIGINT', release);
  process.once('SIGTERM', release);
  healthServer = createHealthServer({ queue: jobStore, ai: aiAdvisor, getState: () => runtimeState });
  console.log(`[health] http://127.0.0.1:${healthServer.port()}/health`);
} catch (error) {
  console.error('[queue] 無法啟動：', error.message);
  process.exit(1);
}
if (WATCH_MODE === 'idle') {
  runIdleLoop();
} else {
  runPollLoop();
}
