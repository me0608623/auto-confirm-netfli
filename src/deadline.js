'use strict';

async function withDeadline(operation, ms, cancel, label = 'operation') {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { Promise.resolve(cancel && cancel()).catch(() => {}); } catch {}
          reject(new Error(`${label} timeout (${ms}ms)`));
        }, ms);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

module.exports = { withDeadline };
