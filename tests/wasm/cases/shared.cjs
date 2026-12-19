'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');
const { once } = require('node:events');
const W = WebAssembly;

if (isMainThread) {
  (async () => {
    const bytes = fs.readFileSync('shared.wasm');
    assert.equal(W.validate(bytes), true);
    const mod = new W.Module(bytes);
    const memory = new W.Memory({ initial: 1, maximum: 4, shared: true });
    assert.throws(() => new W.Memory({ initial: 1, shared: true }), TypeError);
    const ordinary = new W.Memory({ initial: 1, maximum: 4 });
    assert.throws(() => new W.Instance(mod, { host: { memory: ordinary } }), W.LinkError);
    const api = new W.Instance(mod, { host: { memory } }).exports;
    assert.equal(api.memory, memory);
    assert.equal(api.constant(), 254);
    const first = memory.buffer;
    assert.ok(first instanceof SharedArrayBuffer);
    assert.ok(Object.isFrozen(first));
    assert.equal(memory.grow(0), 1);
    assert.notEqual(memory.buffer, first);
    const grow = memory.toResizableBuffer();
    assert.equal(grow, memory.buffer);
    assert.equal(grow.byteLength, 65536);
    assert.ok(grow.growable);
    assert.throws(() => grow.grow(65538), RangeError);
    const copy = structuredClone({ memory, same: memory, grow });
    assert.equal(copy.same, copy.memory);
    assert.notEqual(copy.memory, memory);
    assert.equal(copy.memory.buffer, copy.grow);
    assert.equal(api.grow(1), 1);
    assert.equal(copy.memory.buffer.byteLength, 131072);
    assert.equal(first.byteLength, 65536);
    assert.equal(api.add(0, 4), 0);
    const workers = [0, 1].map(index => {
      const worker = new Worker(__filename, { workerData: { index, memory, grow, mod } });
      const message = once(worker, 'message');
      const exit = once(worker, 'exit');
      return Promise.all([message, exit]);
    });
    for (let i = 0; i < 500; ++i) api.add(0, 1);
    const replies = await Promise.all(workers);
    for (const [[reply], [code]] of replies) {
      assert.equal(code, 0);
      assert.ok(reply instanceof W.Memory);
      assert.equal(Atomics.load(new Int32Array(reply.buffer), 0), 1504);
    }
    assert.equal(api.read(0), 1504);
    assert.equal(Atomics.load(new Int32Array(first), 0), 1504);
    assert.equal(grow.byteLength, 196608);
    assert.equal(api.read(2 * 65536), 42);
    const fixed = memory.toFixedLengthBuffer();
    assert.equal(fixed.growable, false);
    assert.equal(fixed.byteLength, 196608);
    copy.grow.grow(262144);
    assert.equal(fixed.byteLength, 196608);
    assert.equal(memory.buffer.byteLength, 262144);
    assert.equal(api.grow(1), -1);
    assert.throws(() => memory.grow(1), RangeError);
    console.log('shared wasm', api.read(0), api.read(2 * 65536), first.byteLength, memory.buffer.byteLength);
  })().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const { memory, index, grow, mod } = workerData;
  assert.equal(memory.buffer, grow);
  const api = new W.Instance(mod, { host: { memory } }).exports;
  assert.equal(api.memory, memory);
  for (let i = 0; i < 500; ++i) api.add(0, 1);
  if (index === 1) {
    assert.equal(memory.grow(1), 2);
    Atomics.store(new Int32Array(grow), 32768, 42);
  }
  parentPort.postMessage(memory);
}
