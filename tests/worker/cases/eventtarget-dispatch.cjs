'use strict';

const assert = require('node:assert/strict');
const { getEventListeners, listenerCount } = require('node:events');
const { BroadcastChannel, MessageChannel } = require('node:worker_threads');
const { port1: port, port2: peer } = new MessageChannel();
const channel = new BroadcastChannel('event-dispatch');

try {
  const { addEventListener, removeEventListener } = EventTarget.prototype;
  const received = [];
  function web(event) { received.push(event.data); }
  function raw(value) { received.push(value); }
  addEventListener.call(port, 'message', web);
  assert.deepEqual(getEventListeners(port, 'message'), [web]);
  assert.equal(port.hasRef(), true);
  port.emit('message', 17);
  port.off('message', web);
  assert.equal(port.hasRef(), false);
  port.on('message', raw);
  port.emit('message', 23);
  removeEventListener.call(port, 'message', raw);
  assert.equal(port.hasRef(), false);
  assert.deepEqual(received, [17, 23]);

  for (const target of [new EventTarget(), port, channel]) {
    for (const method of ['addEventListener', 'removeEventListener', 'dispatchEvent']) {
      assert.throws(() => target[method].call({}), { code: 'ERR_INVALID_THIS' });
      assert.throws(() => target[method](), { code: 'ERR_MISSING_ARGS' });
    }
    const order = [];
    const options = {
      get once() { order.push('once'); return true; },
      get capture() { order.push('capture'); return 1; },
      get passive() { order.push('passive'); return true; },
      get signal() { order.push('signal'); },
    };
    const listener = {
      get handleEvent() {
        order.push('listener');
        return function(event) {
          assert.equal(this, listener);
          assert.equal(event.currentTarget, target);
          event.preventDefault();
          assert.equal(event.defaultPrevented, false);
          assert.throws(() => target.dispatchEvent(event), { code: 'ERR_EVENT_RECURSION' });
        };
      },
    };
    target.addEventListener({ toString() { order.push('type'); return 'test'; } }, listener, options);
    assert.deepEqual(order, ['once', 'capture', 'passive', 'signal', 'listener', 'type']);
    const event = new Event('test', { cancelable: true });
    assert.equal(target.dispatchEvent(event), true);
    assert.equal(listenerCount(target, 'test'), 0);
    assert.equal(event.currentTarget, null);
    console.log(target.constructor.name, order.join(','));

    const controller = new AbortController();
    target.addEventListener('duplicate', web);
    target.addEventListener('duplicate', web, { signal: controller.signal });
    controller.abort();
    assert.equal(listenerCount(target, 'duplicate'), 0);
  }

  for (const mode of ['append', 'remove', 'clear']) {
    const calls = [];
    function second() { calls.push(2); }
    port.on(mode, () => {
      calls.push(1);
      if (mode === 'append') port.on(mode, () => calls.push(4));
      if (mode === 'remove') port.off(mode, second);
      if (mode === 'clear') port.removeAllListeners(mode);
    });
    port.addEventListener(mode, second);
    port.on(mode, () => calls.push(3));
    port.emit(mode);
    console.log(mode, calls.join(','), port.listenerCount(mode));
    assert.deepEqual(calls, mode === 'append' ? [1, 2, 3, 4] : mode === 'remove' ? [1, 3] : [1, 2, 3]);
  }
} finally {
  port.close();
  peer.close();
  channel.close();
}
