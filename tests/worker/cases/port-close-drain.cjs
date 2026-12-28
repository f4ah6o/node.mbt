'use strict';

const assert = require('node:assert/strict');
const { MessageChannel, receiveMessageOnPort } = require('node:worker_threads');
const { port1: receiver, port2: sender } = new MessageChannel();
const order = [];
receiver.on('message', value => {
  order.push(value);
  if (value !== 1) return;
  receiver.close(() => order.push('close'));
  assert.deepEqual(receiveMessageOnPort(receiver), { message: 2 });
  assert.equal(sender.postMessage(3), true);
  process.nextTick(() => { order.push('tick'); sender.postMessage(4); });
  queueMicrotask(() => { order.push('job'); sender.postMessage(5); });
  setImmediate(() => {
    order.push('check');
    sender.postMessage(6); // The receive loop is no longer draining.
  });
});
sender.postMessage(1);
sender.postMessage(2);
process.on('exit', () => {
  assert.deepEqual(order, [1, 'tick', 'job', 3, 4, 5, 'check', 'close']);
  console.log(order.join(','));
});
