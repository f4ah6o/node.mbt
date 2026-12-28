'use strict';

const assert = require('node:assert/strict');
const events = require('node:events');
const { inspect } = require('node:util');
const { BroadcastChannel, MessageChannel } = require('node:worker_threads');
const { port1: port, port2: peer } = new MessageChannel();
const channel = new BroadcastChannel('listener-limits');
const target = new EventTarget();
const signal = new AbortController().signal;
const initial = events.defaultMaxListeners;
const emitWarning = process.emitWarning;
const warnings = [];

try {
  process.emitWarning = warning => { warnings.push(warning); };
  events.defaultMaxListeners = 6;
  assert.equal(events.getMaxListeners(new EventTarget()), 6);
  assert.equal(events.getMaxListeners(target), initial);
  assert.equal(events.getMaxListeners(channel), initial);
  assert.equal(events.getMaxListeners(signal), 0);
  assert.equal(events.getMaxListeners(port), 6);
  assert.equal(port.getMaxListeners(), initial);

  events.setMaxListeners(1, port, channel, signal, target);
  assert.equal(port.getMaxListeners(), 1);
  assert.equal(events.getMaxListeners(port), 6);
  for (const value of [port, channel, signal, target]) {
    assert.equal(value[events.kMaxEventTargetListeners], 1);
    assert.equal(value[events.kMaxEventTargetListenersWarned], false);
    const first = () => {};
    for (const type of ['left', 'right']) {
      value.addEventListener(type, first);
      value.addEventListener(type, first);
      value.addEventListener(type, () => {});
      value.addEventListener(type, () => {});
    }
    // Each target warns once across event types. Explicitly setting
    // the limit again allows another warning on the next addition.
    assert.equal(warnings.length, 1);
    assert.equal(value[events.kMaxEventTargetListenersWarned], true);
    events.setMaxListeners(2, value);
    assert.equal(value[events.kMaxEventTargetListenersWarned], false);
    value.addEventListener('right', () => {});
    assert.deepEqual(warnings.map(w => [w.name, w.type, w.count, w.target === value]), [
      ['MaxListenersExceededWarning', 'left', 2, true],
      ['MaxListenersExceededWarning', 'right', 4, true],
    ]);
    console.log(inspect(value, { depth: -1 }), ...warnings.splice(0).map(w => w.message));
  }
  port.setMaxListeners();
  assert.equal(port.getMaxListeners(), 6);
  target.setMaxListeners = () => assert.fail('overridden setter');
  events.setMaxListeners(7, target);
  assert.equal(events.getMaxListeners(new Proxy(target, {})), 7);
  const custom = { getMaxListeners: () => assert.fail('overridden getter') };
  assert.equal(events.getMaxListeners(custom), 6);
  custom._maxListeners = 0;
  assert.equal(events.getMaxListeners(custom), 0);
  for (const op of [events.getMaxListeners, x => events.setMaxListeners(1, x)])
    assert.throws(() => op({ addEventListener() {} }), { code: 'ERR_INVALID_ARG_TYPE' });
} finally {
  events.defaultMaxListeners = initial;
  process.emitWarning = emitWarning;
  port.close();
  peer.close();
  channel.close();
}
