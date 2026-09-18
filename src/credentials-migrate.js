'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { getSecret, saveSecret, hasSecret, fileFor } = require('./secrets');

const names = ['IMAP_APP_PASSWORD', 'AI_API_KEY', 'QUEUE_ENCRYPTION_KEY'];
const migrated = [];
for (const name of names) {
  if (!hasSecret(name)) continue;
  if (require('fs').existsSync(fileFor(name))) {
    migrated.push(name);
    continue;
  }
  const value = getSecret(name, { migrate: false });
  try { if (value) saveSecret(name, value); } catch (error) { throw new Error(`${name}: ${error.message}`); }
  migrated.push(name);
}
console.log(`[credential] 已建立/確認 DPAPI 憑證：${migrated.join(', ') || '無'}`);
