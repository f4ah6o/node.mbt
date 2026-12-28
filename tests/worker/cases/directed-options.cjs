'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker, isMainThread, parentPort, postMessageToThread: send } = require('node:worker_threads');
const missing = 0x7fffffff;
const failed = { code: 'ERR_WORKER_MESSAGING_FAILED' };
const expired = { code: 'ERR_WORKER_MESSAGING_TIMEOUT' };

async function main() {
  const worker = new Worker(__filename);
  try {
    const [status] = await once(worker, 'message');
    assert.equal(status, 'ready');
    const id = worker.threadId;
    const bytes = new ArrayBuffer(6);
    const reads = [];
    const payload = { get bytes() { reads.push('data'); return bytes; } };
    // Validation precedes destination lookup and any transfer side effects.
    for (const timeout of [-1, -0.5, NaN]) {
      await assert.rejects(send(0, payload, timeout), { code: 'ERR_OUT_OF_RANGE' });
      await assert.rejects(send(id, payload, [bytes], timeout), { code: 'ERR_OUT_OF_RANGE' });
    }
    for (const timeout of [null, false, '0', {}])
      await assert.rejects(send(id, payload, [bytes], timeout), { code: 'ERR_INVALID_ARG_TYPE' });
    await assert.rejects(send(id, payload, 5, 20), { code: 'ERR_INVALID_ARG_TYPE' });
    await assert.rejects(send(missing, payload, [bytes]), failed);
    await assert.rejects(send(missing, payload, { get transfer() { reads.push('list'); } }), failed);
    await assert.rejects(send(missing, () => {}, 0), expired);
    assert.deepEqual(reads, []);
    assert.equal(bytes.byteLength, 6);

    // A timeout stops waiting for acknowledgement. The send still takes place.
    await assert.rejects(send(id, payload, [bytes], 0), expired);
    assert.deepEqual(reads, ['data']);
    assert.equal(bytes.byteLength, 0);
    const snapshot = once(worker, 'message');
    assert.equal(await send(id, 'snapshot', Infinity), undefined);
    assert.deepEqual(await snapshot, [[[0, 6]]]);
    const report = once(worker, 'message');
    worker.postMessage('missing');
    assert.deepEqual(await report, [['ERR_WORKER_MESSAGING_FAILED', 0]]);
    console.log('sent', reads.join(','), bytes.byteLength);
  } finally {
    await worker.terminate();
  }
}

if (isMainThread) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const received = [];
  process.on('workerMessage', (value, source) => {
    if (value === 'snapshot') parentPort.postMessage(received);
    else received.push([source, value.bytes.byteLength]);
  });
  parentPort.on('message', async () => {
    // Worker-originated sends transfer ownership before the forwarding lookup.
    const bytes = new ArrayBuffer(6);
    try { await send(missing, bytes, [bytes]); }
    catch (error) { parentPort.postMessage([error.code, bytes.byteLength]); }
  });
  parentPort.postMessage('ready');
}
