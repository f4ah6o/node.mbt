'use strict';

const assert = require('node:assert/strict');
const { listenerCount } = require('node:events');
const { MessageChannel } = require('node:worker_threads');

// Conversion completes before selecting an already-aborted signal.
assert.throws(() => AbortSignal.any([AbortSignal.abort('early'), {}]), {
  code: 'ERR_INVALID_ARG_TYPE', message: 'signals[1] is not of type AbortSignal.',
});
for (const reason of [false, 0, '', null, { value: 4 }]) {
  const { port1: port, port2: peer } = new MessageChannel();
  try {
    const first = new AbortController();
    const second = new AbortController();
    const combined = AbortSignal.any(new Set([first.signal, second.signal]));
    const nested = AbortSignal.any([combined, first.signal, combined]);
    const sibling = AbortSignal.any([first.signal]);
    const signals = [first.signal, second.signal, combined, nested, sibling];
    const order = [];
    port.addEventListener('message', () => assert.fail('aborted listener ran'), { signal: combined });
    assert.equal(port.hasRef(), true);
    assert.equal(listenerCount(first.signal, 'abort'), 0);
    for (const [i, signal] of signals.entries()) {
      signal.addEventListener('abort', event => {
        order.push([i, port.hasRef(), port.listenerCount('message')]);
        assert.equal(event.isTrusted, true);
        for (const dependent of [combined, nested, sibling]) {
          assert.equal(dependent.aborted, true);
          assert.equal(dependent.reason, reason);
        }
        if (i === 0) {
          event.stopImmediatePropagation();
          second.abort('next');
        }
      });
    }
    first.abort(reason);
    assert.deepEqual(order, [[0, true, 1], [1, true, 1], [2, false, 0], [3, false, 0], [4, false, 0]]);
    assert.equal(port.emit('message', 1), false);
    console.log(JSON.stringify([reason, order]));
  } finally {
    port.close();
    peer.close();
  }
}

const source = new AbortController();
const combined = AbortSignal.any([source.signal]);
source.signal.dispatchEvent(new Event('abort'));
assert.equal(combined.aborted, false);
let calls = 0;
function callback() { calls++; }
combined.onabort = callback;
combined.addEventListener('abort', callback);
source.abort('actual');
assert.equal(calls, 2);
Object.defineProperties(combined, { aborted: { value: false }, reason: { value: 'shadow' } });
assert.throws(() => combined.throwIfAborted(), value => value === 'actual');

const { port1: port, port2: peer } = new MessageChannel();
try {
  const controller = new AbortController();
  port.addEventListener('message', callback, { signal: controller.signal });
  port.off('message', callback);
  port.addEventListener('message', callback);
  controller.abort();
  assert.equal(port.hasRef(), false);
  assert.equal(port.emit('message', 'after'), false);
} finally {
  port.close();
  peer.close();
}
