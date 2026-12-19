'use strict';
const fs = require('node:fs');
const { Worker, parentPort, isMainThread } = require('node:worker_threads');
const { once } = require('node:events');

if (!isMainThread) {
  const first = fs.openSync('source', 'r');
  fs.open('source', 'r', (err, second) => {
    if (err) throw err;
    const third = fs.mkstempSync('temporary-');
    fs.unlinkSync(third.path);
    parentPort.postMessage([first, second, third.fd]);
  });
} else {
  fs.writeFileSync('source', 'example');
  async function check(options) {
    const worker = new Worker(__filename, options);
    const [[fds], [exit]] = await Promise.all([once(worker, 'message'), once(worker, 'exit')]);
    const states = fds.map(fd => {
      try {
        const size = fs.fstatSync(fd).size;
        fs.closeSync(fd);
        return size;
      } catch (err) { return err.code; }
    });
    console.log(exit, JSON.stringify(states));
  }
  check({}).then(() => check({ trackUnmanagedFds: true }))
    .then(() => check({ trackUnmanagedFds: false }))
    .then(() => console.log('done'), err => { console.error(err); process.exitCode = 1; });
}
