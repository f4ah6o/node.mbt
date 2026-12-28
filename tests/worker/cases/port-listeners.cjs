'use strict';

const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { MessageChannel } = require('node:worker_threads');
const { port1: port, port2: peer } = new MessageChannel();

assert.deepEqual(port.eventNames(), ['newListener', 'removeListener']);
const calls = [];
function web(event) { calls.push('web:' + event.data); }
port.addEventListener('message', web, true);
port.addEventListener('message', web, false);
assert.equal(port.off('message', web, true), port);
port.emit('message', 1);
assert.equal(port.listenerCount('message'), 1);
assert.equal(port.removeListener('message', web, { capture: false }), port);
assert.equal(port.hasRef(), false);

const controller = new AbortController();
port.addEventListener('message', web, { signal: controller.signal });
assert.equal(port.hasRef(), true);
controller.abort();
assert.equal(port.hasRef(), false);
port.once('message', {
  handleEvent(value) {
    calls.push('once:' + value);
    assert.equal(port.listenerCount('message'), 0);
    assert.equal(port.emit('message', 3), false);
  },
});
port.emit('message', 2);
assert.deepEqual(calls, ['web:1', 'once:2']);
assert.deepEqual(getEventListeners(port, 'message'), []);
assert.ok(port.eventNames().includes('message'));
port.removeAllListeners('message');
assert.ok(!port.eventNames().includes('message'));
console.log(calls.join(','));

for (const method of ['getMaxListeners', 'setMaxListeners', 'eventNames', 'listenerCount',
                      'off', 'removeListener', 'on', 'addListener', 'once', 'emit', 'removeAllListeners']) {
  assert.throws(() => port[method].call({}, 'example', web), { code: 'ERR_INVALID_THIS' });
}
for (const op of [
  () => port.setMaxListeners('3'), () => port.off('a', 1), () => port.on('a', false),
  () => port.emit(Symbol('a')), () => port.addEventListener('a', web, 'bad'),
]) assert.throws(op, { code: 'ERR_INVALID_ARG_TYPE' });
for (const method of ['addEventListener', 'removeEventListener'])
  assert.throws(() => port[method](), { code: 'ERR_MISSING_ARGS' });
assert.throws(() => port.setMaxListeners(-1), { code: 'ERR_OUT_OF_RANGE' });
assert.equal(port.setMaxListeners(1), undefined);
assert.equal(port.getMaxListeners(), 1);

// Capture the warning objects at their point of emission, before formatting.
const emitWarning = process.emitWarning;
const warnings = [];
process.emitWarning = warning => { warnings.push(warning); };
try {
  for (const type of ['a', 'b']) {
    port.on(type, () => {});
    port.on(type, () => {});
  }
  port.on('empty', null);
  port.setMaxListeners(1);
  port.on('b', () => {});
} finally {
  process.emitWarning = emitWarning;
}
assert.deepEqual(warnings.map(w => [w.name, w.type, w.count, w.target === port]), [
  ['MaxListenersExceededWarning', 'a', 2, true],
  ['AddEventListenerArgumentTypeWarning', 'empty', undefined, true],
  ['MaxListenersExceededWarning', 'b', 3, true],
]);
for (const warning of warnings) console.log(warning.message);
port.close();
peer.close();
