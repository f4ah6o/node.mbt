'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners, once } = require('node:events');
const { setImmediate: turn } = require('node:timers/promises');
const { MessageChannel } = require('node:worker_threads');

async function run() {
  const target = new EventEmitter();
  const controller = new AbortController();
  const { signal } = controller;
  const order = [];
  target.on('removeListener', type => order.push(type));
  const received = once(target, 'item', { signal });
  const [raw] = target.rawListeners('item');
  assert.equal(typeof raw.listener, 'function');
  assert.equal(raw.listener, getEventListeners(target, 'item')[0]);
  received.then(args => order.push(args));
  target.emit('item', 1, 2);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.deepEqual(order, ['item', 'error']);
  queueMicrotask(() => {
    order.push('a');
    queueMicrotask(() => {
      order.push('b');
      queueMicrotask(() => order.push('c'));
    });
  });
  await turn();
  assert.deepEqual(order, ['item', 'error', 'a', 'b', [1, 2], 'c']);

  order.length = 0;
  const failure = new Error('failure');
  const rejected = once(target, 'item', { signal });
  target.emit('error', failure);
  await assert.rejects(rejected, err => err === failure);
  assert.deepEqual(order, ['error', 'item']);
  assert.equal(getEventListeners(signal, 'abort').length, 0);

  const web = new EventTarget();
  web.addEventListener('ready', event => event.stopImmediatePropagation());
  const ready = new Event('ready');
  let result;
  once(web, 'ready', { signal }).then(args => { result = args; });
  web.dispatchEvent(ready);
  await turn();
  assert.equal(result?.[0], ready);
  assert.equal(getEventListeners(web, 'ready').length, 1);

  const { port1, port2 } = new MessageChannel();
  try {
    signal.addEventListener('abort', event => event.stopImmediatePropagation());
    const message = once(port1, 'message', { signal });
    controller.abort(0);
    await assert.rejects(message, err => err.constructor.name === 'AbortError' &&
      err.name === 'AbortError' && err.code === 'ABORT_ERR' && err.cause === 0);
    assert.equal(port1.listenerCount('message'), 0);
    assert.equal(port1.listenerCount('error'), 0);
    assert.equal(getEventListeners(signal, 'abort').length, 1);
    await assert.rejects(once(port1, 'message', { signal }), { code: 'ABORT_ERR', cause: 0 });
    const sent = once(port1, 'message');
    port2.postMessage('payload');
    assert.deepEqual(await sent, ['payload']);
  } finally {
    port1.close();
    port2.close();
  }
  console.log('once', order.join(), result[0].type);
}
run().catch(error => { console.error(error); process.exitCode = 1; });
