'use strict';

const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { MessageChannel, BroadcastChannel } = require('node:worker_threads');
const { port1, port2 } = new MessageChannel();
const channel = new BroadcastChannel('handler-order');

for (const target of [port1, channel]) {
  const log = [];
  function first(event) { log.push('first:' + event.data); }
  function second(event) {
    assert.equal(this, target);
    assert.equal(event.target, target);
    log.push('second:' + event.data);
  }
  const send = x => target.dispatchEvent(new MessageEvent('message', { data: x }));
  target.onmessage = first;
  const [wrapper] = getEventListeners(target, 'message');
  assert.notEqual(wrapper, first);
  target.addEventListener('message', first);
  send(1);
  target.onmessage = second;
  assert.equal(getEventListeners(target, 'message')[0], wrapper);
  send(2);
  const object = { handleEvent: () => assert.fail('non-callable property') };
  target.onmessage = object;
  assert.equal(target.onmessage, object);
  send(3);
  target.onmessage = 5;
  assert.equal(target.onmessage, null);
  target.onmessage = second;
  send(4);
  target.removeEventListener('message', first);
  send(5);
  target.onmessage = null;
  send(6);
  assert.deepEqual(log, [
    'first:1', 'first:1', 'second:2', 'first:2', 'first:3', 'second:4', 'first:4', 'second:5',
  ]);
  console.log(target.constructor.name, log.join(','));
}
assert.equal(port1.hasRef(), false);
assert.equal(port1.listenerCount('message'), 0);
channel.close();

// A direct emit delivers a MessageEvent and a raw value, respectively.
// Dispatching the same event again delivers the event to both listeners.
let saved;
const received = [];
port1.onmessage = event => {
  assert.ok(event instanceof MessageEvent);
  assert.equal(event.data, 17);
  assert.equal(event.target, port1);
  saved = event;
};
port1.on('message', value => received.push(value));
assert.equal(port1.emit('message', 17), true);
assert.equal(received[0], 17);
assert.equal(port1.dispatchEvent(saved), true);
assert.equal(received[1], saved);
assert.equal(port1.dispatchEvent(new MessageEvent('message', { data: 17 })), true);
assert.equal(received[2], saved);
port1.onmessageerror = event => {
  assert.ok(event instanceof MessageEvent);
  assert.equal(event.data, 18);
  assert.equal(event.type, 'messageerror');
  received.push(event.data);
};
port1.emit('messageerror', 18);
assert.equal(received[3], 18);
port1.close();
port2.close();
