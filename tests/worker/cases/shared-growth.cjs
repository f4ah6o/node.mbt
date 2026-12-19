'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');

if (isMainThread) {
  (async () => {
    const buffer = new SharedArrayBuffer(0, { maxByteLength: 64 });
    const tail = new Uint8Array(buffer);
    const fixed = new Uint8Array(buffer, 0, 0);
    const words = new Uint32Array(buffer);
    const view = new DataView(buffer);
    const copy = structuredClone({ buffer, view, tail, fixed, words, words2: words });
    assert.equal(copy.words, copy.words2);
    assert.equal(copy.view.buffer, copy.buffer);
    assert.notEqual(copy.buffer, buffer);
    assert.ok(copy.buffer.growable);
    assert.equal(copy.buffer.maxByteLength, 64);
    copy.buffer.grow(16);
    tail[12] = 42;
    assert.equal(copy.tail[12], 42);
    assert.equal(fixed.length, 0);
    assert.equal(copy.fixed.length, 0);
    assert.equal(view.byteLength, 16);
    assert.equal(words.length, 4);
    assert.equal(buffer.byteLength, 16);
    assert.equal(buffer.grow(16), undefined);
    assert.throws(() => buffer.grow(12), RangeError);
    const worker = new Worker(__filename, { workerData: copy });
    const exit = once(worker, 'exit');
    const [next] = await once(worker, 'message');
    assert.equal(tail[24], 27);
    assert.equal(next.words, next.words2);
    assert.equal(next.view.buffer, next.buffer);
    assert.equal(next.buffer.maxByteLength, 64);
    assert.equal(view.getUint8(24), 27);
    assert.equal(buffer.byteLength, 32);
    assert.equal(words.length, 8);
    assert.equal(copy.words.length, 8);
    assert.equal(copy.fixed.length, 0);
    assert.throws(() => copy.buffer.grow(20), RangeError);
    buffer.grow(48);
    Atomics.store(next.words, 10, 99);
    assert.equal(copy.words[10], 99);
    const reply = once(worker, 'message');
    worker.postMessage('continue');
    assert.deepEqual(await reply, ['grown']);
    assert.deepEqual(await exit, [0]);
    assert.equal(Atomics.load(words, 15), 270);
    assert.equal(next.view.byteLength, 64);
    assert.equal(copy.tail.length, 64);
    assert.throws(() => buffer.grow(68), RangeError);
    console.log('shared', buffer.byteLength, tail[12], tail[24], words[10], words[15]);
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const { buffer, words, tail, fixed } = workerData;
  assert.equal(tail[12], 42);
  assert.equal(fixed.byteLength, 0);
  buffer.grow(32);
  tail[24] = 27;
  parentPort.postMessage(workerData);
  parentPort.once('message', () => {
    assert.equal(Atomics.load(words, 10), 99);
    assert.ok(47 in tail);
    assert.equal(Object.keys(tail).length, 48);
    assert.equal(tail.slice(44).length, 4);
    buffer.grow(64);
    Atomics.store(words, 15, 270);
    parentPort.postMessage('grown');
  });
}
