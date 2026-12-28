'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

function write(stream, byte, complete) {
  const events = [];
  assert.equal(stream.writableHighWaterMark, 65536);
  stream.on('drain', () => events.push('drain'));
  const accepted = stream.write(Buffer.alloc(stream.writableHighWaterMark, byte), error => {
    assert.ifError(error);
    events.push('callback');
    assert.deepEqual(events, ['drain', 'callback']);
    assert.equal(stream.writableLength, 0);
    assert.equal(stream.writableNeedDrain, false);
    complete();
  });
  assert.equal(accepted, false);
  return () => [events.slice(), stream.writableLength, stream.writableNeedDrain];
}

if (!isMainThread) {
  if (workerData === 'stdin') {
    parentPort.once('message', () => {
      const parts = [];
      process.stdin.on('data', chunk => parts.push(chunk));
      process.stdin.on('end', () => {
        assert.ok(Buffer.concat(parts).equals(Buffer.alloc(65536, 19)));
        parentPort.postMessage('done');
      });
    });
    parentPort.postMessage('ready');
  } else {
    const state = write(process[workerData], 7, () => parentPort.postMessage('done'));
    setImmediate(() => parentPort.postMessage(state()));
  }
} else {
  async function run(name) {
    const worker = new Worker(__filename, {
      workerData: name, stdin: true, stdout: true, stderr: true,
    });
    try {
      const parts = [];
      const messages = [];
      let state;
      if (name === 'stdin') state = write(worker.stdin, 19, () => worker.stdin.end());
      // The control message gates the first read. No elapsed-time assumption
      // is needed to observe a full buffer and an outstanding write.
      worker.on('message', value => {
        messages.push(value);
        if (value === 'ready') {
          messages.push(state());
          worker.postMessage('read');
        } else if (Array.isArray(value)) {
          worker[name].on('data', chunk => parts.push(chunk));
        }
      });
      const [code] = await once(worker, 'exit');
      assert.equal(code, 0);
      const pending = [[], 65536, true];
      if (name === 'stdin') {
        assert.deepEqual(messages, ['ready', pending, 'done']);
      } else {
        assert.deepEqual(messages, [pending, 'done']);
        assert.ok(Buffer.concat(parts).equals(Buffer.alloc(65536, 7)));
      }
      console.log(name, code, JSON.stringify(messages));
    } finally {
      if (worker.threadId !== -1) await worker.terminate();
    }
  }
  (async () => {
    for (const name of ['stdin', 'stdout', 'stderr']) await run(name);
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
