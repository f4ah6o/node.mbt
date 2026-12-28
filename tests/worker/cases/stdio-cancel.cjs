'use strict';
const assert = require('node:assert/strict');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

if (isMainThread) {
  async function run(mode) {
    const worker = new Worker(__filename, {
      workerData: mode, stdin: true, stdout: true, stderr: true,
    });
    const pending = worker.stdin;
    const events = [];
    const messages = [];
    try {
      pending.on('drain', () => events.push('drain'));
      const bytes = pending.writableHighWaterMark;
      assert.equal(pending.write(Buffer.alloc(bytes, 37), () => events.push('first')), false);
      pending.write('!', () => events.push('second'));
      worker.on('message', value => {
        messages.push(value);
        if (value === 'ready') {
          if (mode === 'terminate') return void worker.terminate();
          if (mode === 'writer') pending.destroy();
          worker.postMessage('close');
        } else if (value === 'checked') {
          worker.postMessage('exit');
        }
      });
      const [code] = await require('node:events').once(worker, 'exit');
      assert.equal(code, mode === 'terminate' ? 1 : 0);
      assert.deepEqual(messages, mode === 'terminate' ? ['ready'] : ['ready', 'checked']);
      assert.equal(pending.writableLength, bytes + 1);
      assert.equal(pending.destroyed, mode === 'writer');
      assert.deepEqual(events, []);
      console.log(mode, code, pending.writableLength, pending.destroyed);
    } finally {
      pending.destroy();
      if (worker.threadId !== -1) await worker.terminate();
    }
  }
  (async () => {
    for (const mode of ['reader', 'writer', 'terminate']) await run(mode);
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  parentPort.on('message', command => {
    if (command === 'exit') process.exit(0);
    if (workerData === 'reader') {
      process.stdin.once('close', () => parentPort.postMessage('checked'));
      process.stdin.destroy();
    } else {
      parentPort.postMessage('checked');
    }
  });
  parentPort.postMessage('ready');
}
