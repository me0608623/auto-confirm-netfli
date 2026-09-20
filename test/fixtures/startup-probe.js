'use strict';

// Isolated launcher's stand-in for the supervisor: no mail, browser, or DB access.
console.log(JSON.stringify({
  started: true,
  preloaded: process.env.CREDENTIALS_PRELOADED === 'true',
  secretPresent: Boolean(process.env.IMAP_APP_PASSWORD),
}));
