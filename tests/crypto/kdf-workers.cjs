'use strict';

const {Worker, isMainThread, parentPort, workerData} = require('node:worker_threads');
const crypto = require('node:crypto');

if (isMainThread) {
  const run = mode => new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {workerData:mode});
    const messages = [];
    worker.on('message', m => {
      messages.push(m);
      if (mode === 'terminate' && m === 'queued') worker.terminate();
    });
    worker.on('error', reject);
    worker.on('exit', code => resolve([mode, code, messages]));
  });
  (async () => {
    for (const mode of ['normal', 'exit', 'terminate'])
      console.log(JSON.stringify(await run(mode)));
  })().catch(e => { console.error(e); process.exitCode = 1; });
} else if (workerData === 'normal') {
  crypto.pbkdf2('input', 'salt', 3, 18, 'sha256', (error, bytes) => {
    if (error) throw error;
    crypto.hkdf('sha256', bytes, 'salt', 'info', 19, (err, result) => {
      if (err) throw err;
      parentPort.postMessage(Buffer.from(result).toString('hex'));
    });
  });
} else {
  // Exit with work queued. Keep another port open until termination so the
  // parent controls shutdown, independently of how fast the pool drains.
  for (let i = 0; i < 8; ++i)
    crypto.pbkdf2('input', 'salt', 2000, 18, 'sha256', () => {});
  if (workerData === 'exit') process.exit(9);
  parentPort.on('message', () => {});
  parentPort.postMessage('queued');
}
