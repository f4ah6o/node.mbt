'use strict';

const assert = require('node:assert/strict');
const { executionAsyncResource } = require('node:async_hooks');
const { MessageChannel, MessagePort, receiveMessageOnPort } = require('node:worker_threads');

const { port1: original, port2: peer } = new MessageChannel();
const order = [];
function active(...expected) {
  const ports = process._getActiveHandles().filter(handle => handle instanceof MessagePort);
  assert.equal(ports.length, expected.length);
  for (const [index, port] of expected.entries()) assert.equal(ports[index], port);
  assert.equal(process.getActiveResourcesInfo().filter(kind => kind === 'MessagePort').length, ports.length);
}
function track(port, name, ...remaining) {
  port.on('close', event => {
    assert.equal(event.constructor.name, 'MessagePortCloseEvent');
    assert.equal(event.target, port);
    assert.equal(executionAsyncResource(), port);
    assert.equal(port.hasRef(), false);
    active(...remaining);
    order.push(name);
  });
}
active();
original.ref();
peer.ref();
track(original, 'original', peer);
track(peer, 'peer');
const moved = structuredClone(original, { transfer: [original] });
active(original, peer);
assert.equal(original.hasRef(), true);
assert.equal(moved.hasRef(), false);
original.unref();
active(peer);
original.ref();
moved.ref();
track(moved, 'moved', original, peer);
active(original, peer, moved);
peer.postMessage(42);
assert.deepEqual(receiveMessageOnPort(moved), { message: 42 });
setImmediate(() => {
  order.push('check');
  active(original, peer, moved);
  moved.close();
});
process.on('exit', () => {
  active();
  assert.deepEqual(order, ['check', 'moved', 'original', 'peer']);
  console.log(order.join(','));
});
