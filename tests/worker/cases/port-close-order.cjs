'use strict';

const assert = require('node:assert/strict');
const { executionAsyncResource } = require('node:async_hooks');
const { MessageChannel, receiveMessageOnPort } = require('node:worker_threads');

// Closing disables outward posts and transfers immediately. The handle
// and incoming queue remain observable until the close callbacks phase.
const { port1: left, port2: right } = new MessageChannel();
const order = [];
left.ref();
right.ref();
right.on('close', () => {
  assert.equal(executionAsyncResource(), right);
  assert.equal(right.hasRef(), false);
  assert.equal(left.hasRef(), true);
  order.push('right');
  process.nextTick(() => order.push('close-tick'));
});
left.on('close', () => {
  assert.equal(executionAsyncResource(), left);
  assert.equal(left.hasRef(), false);
  order.push('left');
});
right.close(() => order.push('callback'));
right.close(() => order.push('second'));
assert.equal(right.hasRef(), true);
assert.equal(right.postMessage('discard'), undefined);
assert.throws(() => left.postMessage(null, [right]), { name: 'DataCloneError', code: 25 });
assert.equal(left.postMessage('one'), true);
assert.deepEqual(receiveMessageOnPort(right), { message: 'one' });
assert.equal(receiveMessageOnPort(left), undefined);
process.nextTick(() => order.push('tick'));
queueMicrotask(() => order.push('microtask'));
setImmediate(() => {
  order.push('check');
  assert.equal(right.hasRef(), true);
  assert.equal(left.postMessage('two'), true);
  assert.deepEqual(receiveMessageOnPort(right), { message: 'two' });
  setImmediate(() => order.push('next-check'));
});
process.on('exit', () => {
  assert.deepEqual(order, [
    'tick', 'microtask', 'check', 'right', 'callback', 'second', 'close-tick', 'next-check', 'left',
  ]);
  console.log(order.join(','));
});
