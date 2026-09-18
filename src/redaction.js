'use strict';

const { maskUrl } = require('./gmail');

// Keep diagnostics useful without allowing credentials, links, or OTP values
// to leave the process or end up in long-lived logs.
function redactText(value, maxLength = 800) {
  let text = String(value || '');
  text = text.replace(
    /(nftoken|access_token|refresh_token|password|pass|otp|verification[_ -]?code|code)(\s*[=:]\s*)([^\s,&;]+)/gi,
    '$1$2[REDACTED]'
  );
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  text = text.replace(/([?&](?:nftoken|token|code|access_token|refresh_token)=)[^&\s]+/gi, '$1[REDACTED]');
  text = text.replace(/\b\d{4,8}\b/g, '[REDACTED_CODE]');
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function redactUrl(value) {
  try {
    return maskUrl(String(value || ''));
  } catch {
    return '[INVALID_URL]';
  }
}

function safeError(error) {
  return redactText(error && error.message ? error.message : error, 500);
}

module.exports = { redactText, redactUrl, safeError };
