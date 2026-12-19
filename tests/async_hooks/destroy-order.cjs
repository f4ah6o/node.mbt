'use strict';
const { AsyncResource, createHook } = require('node:async_hooks');
const types = new Map();
const events = [];
createHook({
  init(id, type) { if (type.startsWith('sample:')) types.set(id, type.slice(7)); },
  destroy(id) { if (types.has(id)) events.push('-' + types.get(id)); },
}).enable();
function step(label) {
  events.push('+' + label);
  new AsyncResource('sample:' + label).emitDestroy();
}
step('entry');
process.nextTick(() => step('tick'));
Promise.resolve().then(() => step('promise')).then(() => {
  step('nested');
  process.nextTick(() => step('afterPromiseTick'));
});
queueMicrotask(() => step('micro'));
setImmediate(() => {
  step('first');
  setImmediate(() => step('third'));
});
setImmediate(() => step('second'));
process.on('beforeExit', () => events.push('beforeExit'));
process.on('exit', () => console.log(JSON.stringify(events)));
