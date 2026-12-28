'use strict';

const assert = require('node:assert/strict');
const events = require('node:events');
const { MessageChannel } = require('node:worker_threads');
assert.throws(() => require('internal/event_target'), { code: 'MODULE_NOT_FOUND' });

const { port1, port2 } = new MessageChannel();
try {
  for (const C of [Event, CustomEvent]) {
    assert.throws(() => new C(), { code: 'ERR_MISSING_ARGS' });
    assert.throws(() => new C(Symbol('type')), TypeError);
    for (const options of [false, [], 1n, () => {}])
      assert.throws(() => new C('type', options), { code: 'ERR_INVALID_ARG_TYPE' });

    const order = [];
    const type = { [Symbol.toPrimitive](hint) { order.push(hint); return 'incoming'; } };
    const options = {
      get bubbles() { order.push('bubbles'); return true; },
      get cancelable() { order.push('cancelable'); return true; },
      get composed() { order.push('composed'); return true; },
      get detail() { order.push('detail'); return 7; },
    };
    const event = new C(type, options);
    assert.equal(event.detail, C === CustomEvent ? 7 : undefined);
    assert.equal(Object.hasOwn(event, 'detail'), false);
    assert.equal(event.isTrusted, false);
    port1.addEventListener('incoming', event => {
      event.returnValue = false;
      event.initEvent('ignored');
    }, { once: true });
    assert.equal(port1.dispatchEvent(event), false);
    assert.equal(event.type, 'incoming');
    event.returnValue = true;
    assert.equal(event.defaultPrevented, true);
    event.initEvent('next', true, false);
    assert.equal(event.target, port1);
    assert.equal(event.defaultPrevented, false);
    event.initEvent('again', false, true);
    assert.equal(event.defaultPrevented, true);
    console.log(C.name, order.join(','), Object.keys(C.prototype).join(','));
  }
  const getter = (proto, name) => Object.getOwnPropertyDescriptor(proto, name).get;
  assert.equal(getter(Event.prototype, 'isTrusted').call({}), false);
  for (const op of [
    getter(Event.prototype, 'currentTarget'), getter(CustomEvent.prototype, 'detail'),
    Event.prototype.preventDefault, Event.prototype.composedPath,
  ]) assert.throws(() => op.call({}), { code: 'ERR_INVALID_THIS' });
  assert.throws(() => events.getEventListeners({}), /ERR_INVALID_ARG_TYPE/);
  assert.throws(() => events.setMaxListeners(-1), /ERR_OUT_OF_RANGE/);
} finally {
  port1.close();
  port2.close();
}
