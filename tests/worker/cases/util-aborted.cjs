'use strict';

const assert = require('node:assert/strict');
const { getEventListeners, listenerCount } = require('node:events');
const { setImmediate: turn } = require('node:timers/promises');
const { aborted } = require('node:util');

async function settled(signal, resource, fire) {
  const order = [];
  const promise = aborted(signal, resource);
  promise.then(event => {
    order.push(event === undefined ? 'already' : event.type);
    if (event) assert.equal(event.target, signal);
  });
  fire?.();
  queueMicrotask(() => {
    order.push('first');
    queueMicrotask(() => order.push('second'));
  });
  await turn();
  return order;
}

async function run() {
  const controller = new AbortController();
  const { signal } = controller;
  const resource = {};
  for (const value of [null, {}, { aborted: true }, Object.create(AbortSignal.prototype),
                       new Proxy(signal, {})]) {
    await assert.rejects(aborted(value, resource), {
      name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE', message: 'signal is not of type AbortSignal.',
    });
  }
  await assert.rejects(aborted(AbortSignal.abort(), undefined), { code: 'ERR_INVALID_ARG_TYPE' });
  const early = await settled(AbortSignal.abort(), () => {});
  assert.deepEqual(early, ['first', 'second', 'already']);

  signal.addEventListener('abort', event => event.stopImmediatePropagation());
  const delivery = await settled(signal, resource, () => {
    const listeners = getEventListeners(signal, 'abort');
    assert.equal(listeners.length, 2);
    assert.equal(listeners[1].name, '');
    controller.abort('reason');
    assert.equal(listenerCount(signal, 'abort'), 1);
  });
  assert.deepEqual(delivery, ['first', 'second', 'abort']);
  console.log('delivery', early.join(), delivery.join());
}
run().catch(error => { console.error(error); process.exitCode = 1; });
