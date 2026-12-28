'use strict';

const assert = require('node:assert/strict');
const dc = require('node:diagnostics_channel');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Worker, SHARE_ENV } = require('node:worker_threads');
const { once } = require('node:events');

const context = new AsyncLocalStorage();
const order = [];
let published;
function subscriber(message, name) {
  assert.equal(name, 'worker_threads');
  assert.deepEqual(Object.keys(message), ['worker']);
  assert.equal(context.getStore(), 'creator');
  published = message.worker;
  assert.ok(published instanceof Worker);
  assert.equal(published.threadName, 'report');
  assert.ok(published.threadId > 0);
  order.push('diagnostics');
}

async function run() {
  const key = 'nodejs.worker_threads.SHARE_ENV';
  assert.equal(Symbol.keyFor(SHARE_ENV), key);
  dc.subscribe('worker_threads', subscriber);
  process.once('worker', worker => {
    assert.equal(worker, published);
    assert.equal(context.getStore(), 'creator');
    order.push('process');
  });
  try {
    // No announcement is published for a rejected startup.
    assert.throws(() => new Worker('', { eval: true, transferList: [1] }), { name: 'DataCloneError' });
    assert.deepEqual(order, []);
    process.env.DUMMY_WORKER_NOTE = 'before';
    const worker = context.run('creator', () => new Worker(`
      const { parentPort, threadName, SHARE_ENV } = require('node:worker_threads');
      parentPort.postMessage([threadName, Symbol.keyFor(SHARE_ENV), process.env.DUMMY_WORKER_NOTE]);
      process.env.DUMMY_WORKER_NOTE = 'after';
    `, { eval: true, name: ' report ', env: Symbol.for(key) }));
    order.push('return');
    assert.equal(published, worker);
    worker.once('online', () => order.push('online'));
    const message = once(worker, 'message');
    const exit = once(worker, 'exit');
    assert.deepEqual(await message, [['report', key, 'before']]);
    assert.deepEqual(await exit, [0]);
    assert.equal(process.env.DUMMY_WORKER_NOTE, 'after');
    assert.deepEqual(order, ['diagnostics', 'return', 'process', 'online']);
    console.log(order.join(','));
  } finally {
    dc.unsubscribe('worker_threads', subscriber);
    delete process.env.DUMMY_WORKER_NOTE;
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
