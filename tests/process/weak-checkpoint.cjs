'use strict';
const assert = require('node:assert/strict');
const { kWeakHandler } = require('internal/event_target');

const order = [];
const events = new EventTarget();
let duringHandler;
const beforeThrow = new WeakRef({});
events.addEventListener('change', () => order.push('listener'), { [kWeakHandler]: {} });

process.once('uncaughtException', error => {
  assert.equal(error.message, 'interrupted');
  gc();
  assert.ok(beforeThrow.deref());
  duringHandler = new WeakRef({});
  order.push('caught');
});

process.nextTick(() => { throw new Error('interrupted'); });
process.nextTick(() => order.push('tick'));
queueMicrotask(() => order.push('job'));
setImmediate(() => {
  gc();
  assert.equal(beforeThrow.deref(), undefined);
  assert.equal(duringHandler.deref(), undefined);
  events.dispatchEvent(new Event('change'));
  order.push('check');
});
process.once('exit', () => {
  assert.deepEqual(order, ['caught', 'check', 'tick', 'job']);
  console.log(order.join(' '));
});
