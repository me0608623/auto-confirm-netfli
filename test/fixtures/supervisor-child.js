'use strict';

// Synthetic worker: test restarts and event-loop hangs without touching Gmail.
let timer = setInterval(() => {
  if (process.connected) process.send({ type: 'heartbeat' });
}, 30);
setTimeout(() => {
  if (process.env.FIXTURE_MODE === 'hang') {
    clearInterval(timer);
    for (;;) {} // deliberately block the event loop; only a hard kill can recover
  } else process.exit(2);
}, 150);
process.on('message', message => {
  if (message.type === 'stop') process.exit(0);
});
