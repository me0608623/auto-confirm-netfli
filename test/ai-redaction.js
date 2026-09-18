'use strict';

const assert = require('assert');
const { redactText } = require('../src/redaction');
const { suggestRule, localDiagnosis } = require('../src/ai-advisor');

assert.ok(!redactText('https://www.netflix.com/x?nftoken=SECRET&code=123456').includes('SECRET'));
assert.strictEqual(localDiagnosis(new Error('button locator timeout')).category, 'network-or-timeout');

(async () => {
  process.env.AI_ENABLED = 'false';
  const result = await suggestRule({
    jobId: 'test',
    subject: 'Netflix test',
    sender: 'Netflix <info@account.netflix.com>',
    candidateCount: 0,
    html: '<a href="https://www.netflix.com/x?nftoken=SECRET">123456</a>',
  });
  assert.strictEqual(result.category, 'no-deterministic-candidate');
  assert.ok(!JSON.stringify(result).includes('SECRET'));
  assert.ok(!JSON.stringify(result).includes('123456'));
  console.log('PASS: AI advisory stays redacted and non-executable');
})().catch((error) => { console.error(error); process.exit(1); });
