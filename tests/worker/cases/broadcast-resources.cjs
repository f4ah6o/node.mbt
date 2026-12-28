'use strict';

const assert = require('node:assert/strict');
const { AsyncLocalStorage, executionAsyncResource } = require('node:async_hooks');
const { BroadcastChannel, MessagePort } = require('node:worker_threads');

const storage = new AsyncLocalStorage();
const sender = new BroadcastChannel('resources');
const receiver = storage.run('receiver', () => new BroadcastChannel('resources'));
const ports = () => process._getActiveHandles().filter(handle => handle instanceof MessagePort);
const [first, second] = ports();
assert.equal(ports().length, 2);
assert.equal(sender.unref(), sender);
assert.equal(ports().length, 1);
assert.equal(ports()[0], second);
assert.equal(sender.ref(), sender);
assert.equal(ports()[0], first);
const received = [];
receiver.onmessage = event => {
  assert.equal(executionAsyncResource(), second);
  assert.equal(storage.getStore(), 'receiver');
  assert.equal(event.target, receiver);
  received.push(event.data);
  receiver.close();
  sender.close();
  assert.equal(ports().length, 0);
};
sender.postMessage(1);
sender.postMessage(2);
process.on('exit', () => {
  assert.deepEqual(received, [1]);
  console.log('delivered', received.join(','));
});
