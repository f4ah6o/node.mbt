'use strict';
const { MessagePort, MessageChannel, BroadcastChannel } = require('node:worker_threads');
const assert = require('node:assert/strict');

for (const ctor of [MessageEvent, MessagePort, BroadcastChannel, Blob, File, TextEncoder, TextDecoder]) {
  console.log(ctor.name, JSON.stringify(Object.keys(ctor.prototype).map(key => {
    const attr = Object.getOwnPropertyDescriptor(ctor.prototype, key);
    return [key, attr.value?.length ?? null, !!attr.writable, attr.configurable];
  })));
}
const { port1, port2 } = new MessageChannel();
const reads = [];
const init = new Proxy({
  data: false, origin: 'a\ud800b', lastEventId: 'a\ud800b', source: port1,
  ports: new Set([port1, port2]), cancelable: true,
}, {
  get(target, key) {
    reads.push(key);
    return target[key];
  },
});
const original = new MessageEvent('first', init);
original.preventDefault();
const reply = original.initMessageEvent('second', true, false, 0, 'test', 2, port2, [port1]);
assert.notEqual(reply, original);
assert.equal(original.defaultPrevented, true);
assert.equal(reply.source, port2);
assert.equal(reply.ports[0], port1);
assert.ok(Object.isFrozen(reply.ports));
assert.equal(original.origin, 'a\ufffdb');
assert.equal(original.lastEventId, 'a\ud800b');
console.log(JSON.stringify(reads));
for (const event of [original, reply, reply.initMessageEvent('empty')]) {
  console.log(JSON.stringify([event.type, event.data, event.origin, event.lastEventId,
    event.source === port1, event.ports.length, event.bubbles, event.cancelable]));
}
for (const test of [
  () => new MessageEvent(),
  () => new MessageEvent('m', 42),
  () => new MessageEvent(Symbol()),
  () => new MessageEvent('m', { lastEventId: Symbol() }),
  () => reply.initMessageEvent(),
  () => reply.initMessageEvent('invalid', false, false, 1, '', '', {}, []),
  () => MessageEvent.prototype.initMessageEvent.call({}, 'm'),
  () => Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'ports').get.call({}),
]) {
  let error;
  try { test(); } catch (err) { error = err; }
  assert.ok(error instanceof TypeError);
  console.log(JSON.stringify([error.name, error.code, error.message]));
}
port1.close();
port2.close();
