'use strict';

const { redactText, redactUrl, safeError } = require('./redaction');
const { getSecret } = require('./secrets');

const circuit = { failures: 0, openedAt: 0, openUntil: 0, halfOpenInFlight: false };
const CIRCUIT_THRESHOLD = Number(process.env.AI_CIRCUIT_FAILURES || 3);
const CIRCUIT_COOLDOWN_MS = Number(process.env.AI_CIRCUIT_COOLDOWN_MS || 300000);

function getCircuitState() {
  return { failures: circuit.failures, open: circuit.openUntil > Date.now(), openedAt: circuit.openedAt || null, openUntil: circuit.openUntil || null };
}

function parseJsonContent(content) {
  if (content && typeof content === 'object') return content;
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(text); } catch { return null; }
}

function normalizeAdvisory(content) {
  const parsed = parseJsonContent(content);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { schemaValid: false, raw: redactText(String(content || ''), 1200) };
  }
  const confidence = typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : null;
  const evidence = Array.isArray(parsed.evidence) ? parsed.evidence.map((v) => redactText(v, 300)).slice(0, 10) : [];
  return {
    schemaValid: typeof parsed.category === 'string' && confidence !== null,
    category: redactText(parsed.category || 'unknown', 100),
    confidence,
    evidence,
    nextStep: redactText(parsed.nextStep || parsed.recommended_action || '', 500),
    proposedRule: redactText(parsed.proposed_rule || '', 1000),
    advisory: redactText(parsed.advisory || '', 1200),
  };
}

function circuitBeforeRequest() {
  if (circuit.openUntil <= Date.now()) {
    if (circuit.openUntil && !circuit.halfOpenInFlight) circuit.halfOpenInFlight = true;
    return true;
  }
  return false;
}
function circuitSuccess() { circuit.failures = 0; circuit.openedAt = 0; circuit.openUntil = 0; circuit.halfOpenInFlight = false; }
function circuitFailure() {
  circuit.halfOpenInFlight = false;
  circuit.failures += 1;
  if (circuit.failures >= CIRCUIT_THRESHOLD) { circuit.openedAt = Date.now(); circuit.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS; }
}

function localDiagnosis(error, context = {}) {
  const message = String(error && error.message ? error.message : error || '').toLowerCase();
  let category = 'unknown';
  let nextStep = '人工檢查事件與截斷後的錯誤資訊';
  if (/login|登入|authentication|auth|credential|導向.*login/.test(message)) {
    category = 'login-expired-or-authentication';
    nextStep = '重新執行 Netflix 登入，並確認 Gmail 應用程式密碼仍有效';
  } else if (/timeout|timed out|逾時|socket|econnreset|network|tls/.test(message)) {
    category = 'network-or-timeout';
    nextStep = '保留工作待重試，檢查網路、TLS 攔截與 Playwright timeout';
  } else if (/button|locator|selector|visible|找不到|page.*changed/.test(message)) {
    category = 'page-layout-or-selector-drift';
    nextStep = '進入人工審核，保存脫敏 DOM 摘要並檢查 Netflix 頁面改版';
  } else if (/candidate|候選|sender|寄件|authentication-results/.test(message)) {
    category = 'message-validation-rejected';
    nextStep = '檢查寄件者驗證結果與候選連結規則，不要放寬安全條件';
  }
  return {
    source: 'local-rules',
    category,
    confidence: category === 'unknown' ? 'low' : 'medium',
    nextStep,
    context: {
      jobId: context.jobId || null,
      subject: redactText(context.subject || '', 160),
      url: context.url ? redactUrl(context.url) : null,
    },
  };
}

async function remoteDiagnosis(payload) {
  const endpoint = process.env.AI_ENDPOINT;
  if (!endpoint || String(process.env.AI_ENABLED || 'false').toLowerCase() !== 'true') return null;
  const controller = new AbortController();
  if (!circuitBeforeRequest()) return { source: 'circuit-open', circuit: getCircuitState() };
  const timeout = setTimeout(() => controller.abort(), Number(process.env.AI_TIMEOUT_MS || 10000));
  try {
    const taskName = payload.task || 'diagnose-event-only';
    const instructions = payload.instructions || 'Return JSON advisory only. Never authorize clicks, URL changes, credential use, or rule deployment.';
    const event = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'task' && key !== 'instructions'));
    const apiKey = getSecret('AI_API_KEY');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: process.env.AI_MODEL || undefined,
        messages: [
          { role: 'system', content: `Task: ${taskName}\n${instructions}` },
          { role: 'user', content: JSON.stringify(event) },
        ],
        temperature: 0.1,
        max_tokens: Number(process.env.AI_MAX_TOKENS || 1000),
        thinking: { type: process.env.AI_THINKING || 'disabled' },
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`AI endpoint HTTP ${response.status}`);
    const data = await response.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : data;
    circuitSuccess();
    return { source: 'configured-endpoint', ...normalizeAdvisory(content) };
  } catch (error) {
    circuitFailure();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function diagnose(error, context = {}) {
  const local = localDiagnosis(error, context);
  try {
    const remote = await remoteDiagnosis({
      error: safeError(error),
      category: local.category,
      sender: redactText(context.sender || '', 160),
      subject: redactText(context.subject || '', 160),
      candidateCount: Number(context.candidateCount || 0),
      url: context.url ? redactUrl(context.url) : null,
    });
    return remote ? { ...local, remote } : local;
  } catch (remoteError) {
    return { ...local, remote: { source: 'unavailable', error: safeError(remoteError) } };
  }
}

async function suggestRule(context = {}) {
  const htmlSnippet = redactText(String(context.html || '').replace(/\s+/g, ' '), 1800);
  const local = {
    source: 'local-rules',
    category: context.candidateCount === 0 ? 'no-deterministic-candidate' : 'ambiguous-candidates',
    confidence: 'low',
    nextStep: '保留原規則不變，交由人工審核後新增脫敏 fixture 與測試；AI 不得直接部署規則',
    context: {
      jobId: context.jobId || null,
      subject: redactText(context.subject || '', 160),
      sender: redactText(context.sender || '', 160),
      candidateCount: Number(context.candidateCount || 0),
      htmlSnippet,
    },
  };
  if (!process.env.AI_ENDPOINT || String(process.env.AI_ENABLED || 'false').toLowerCase() !== 'true') {
    return local;
  }
  try {
    const remote = await remoteDiagnosis({
      task: 'suggest-parser-rule',
      instructions: 'Suggest a candidate parser rule only. Never authorize execution or change an allowlist. Return JSON with evidence and proposed tests.',
      subject: local.context.subject,
      sender: local.context.sender,
      candidateCount: local.context.candidateCount,
      htmlSnippet,
    });
    return remote ? { ...local, remote } : local;
  } catch (error) {
    return { ...local, remote: { source: 'unavailable', error: safeError(error) } };
  }
}

module.exports = { diagnose, localDiagnosis, suggestRule, getCircuitState, normalizeAdvisory };
