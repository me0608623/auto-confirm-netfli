'use strict';

const DEFAULT_DOMAINS = ['account.netflix.com'];

function headerValue(parsed, name) {
  const headers = parsed && parsed.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const value = headers.get(name.toLowerCase()) || headers.get(name);
    return Array.isArray(value) ? value.join(' ') : String(value || '');
  }
  return String(headers[name.toLowerCase()] || headers[name] || '');
}

function parseAddresses(parsed) {
  const values = [];
  for (const item of parsed && parsed.from && parsed.from.value ? parsed.from.value : []) {
    if (item.address) values.push(item.address.toLowerCase());
  }
  if (!values.length && parsed && parsed.from && parsed.from.text) {
    const m = String(parsed.from.text).match(/<([^>]+)>/);
    if (m) values.push(m[1].trim().toLowerCase());
  }
  return values;
}

function configuredList(name, fallback) {
  const value = process.env[name];
  if (!value) return fallback;
  return value.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

function verifySender(parsed) {
  if (String(process.env.SENDER_VERIFICATION_ENABLED || 'true').toLowerCase() === 'false') {
    return { ok: true, reason: 'sender-verification-disabled', addresses: parseAddresses(parsed), auth: '' };
  }
  const addresses = parseAddresses(parsed);
  const domains = configuredList('ALLOWED_SENDER_DOMAINS', DEFAULT_DOMAINS);
  const exact = configuredList('ALLOWED_SENDER_ADDRESSES', []);
  const allowedAddress = addresses.some((address) => {
    const domain = address.split('@').pop();
    return exact.includes(address) || domains.includes(domain);
  });
  if (!allowedAddress) {
    return { ok: false, reason: 'sender-not-allowlisted', addresses, auth: '' };
  }

  const auth = headerValue(parsed, 'authentication-results').toLowerCase();
  const requireAuth = String(process.env.REQUIRE_EMAIL_AUTH || 'true').toLowerCase() !== 'false';
  if (requireAuth) {
    const dkimPass = /(?:^|[;\s])dkim=pass(?:[;\s]|$)/.test(auth);
    const spfPass = /(?:^|[;\s])spf=pass(?:[;\s]|$)/.test(auth);
    const dmarcPass = /(?:^|[;\s])dmarc=pass(?:[;\s]|$)/.test(auth);
    if (!dkimPass || !spfPass || !dmarcPass) {
      return { ok: false, reason: 'email-authentication-failed', addresses, auth };
    }
  }

  return { ok: true, reason: 'verified', addresses, auth };
}

module.exports = { verifySender };
