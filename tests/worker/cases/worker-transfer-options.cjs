'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker } = require('node:worker_threads');

async function run() {
  for (const [kind, moved] of [['indexed', true], ['set', false], ['array', true], ['options', false]]) {
    const bytes = new ArrayBuffer(6);
    new Uint8Array(bytes)[0] = 42;
    const list = {
      indexed: { 0: bytes, length: 1 },
      set: new Set([bytes]),
      array: Object.assign([bytes], { [Symbol.iterator]() { assert.fail('read iterator'); } }),
      options: { transfer: [bytes] },
    }[kind];
    let reads = 0;
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      parentPort.postMessage([workerData.byteLength, new Uint8Array(workerData)[0]]);
    `, { eval: true, workerData: bytes, get transferList() { ++reads; return list; } });
    const message = once(worker, 'message');
    const exit = once(worker, 'exit');
    assert.equal(reads, 2);
    assert.equal(bytes.byteLength, moved ? 0 : 6);
    assert.throws(() => worker.postMessage(), { code: 'ERR_MISSING_ARGS' });
    assert.deepEqual(await message, [[6, 42]]);
    assert.deepEqual(await exit, [0]);
    assert.equal(worker.postMessage(), undefined);
    console.log(kind, bytes.byteLength);
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
