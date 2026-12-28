'use strict';

const assert = require('node:assert/strict');
const { MessagePort } = require('node:worker_threads');
const {
  NodeEventTarget, defineEventHandler, kCreateEvent, kRemoveListener,
  kTarget, kIsBeingDispatched, kEvents,
} = require('internal/event_target');
assert.equal(Object.getPrototypeOf(MessagePort), NodeEventTarget);

const log = [];
class Target extends NodeEventTarget {
  [kCreateEvent](value, type) {
    log.push('create:' + type);
    return super[kCreateEvent](value, type);
  }
  [kRemoveListener](count, type, listener, capture) {
    log.push('remove:' + listener.name + ':' + count);
    super[kRemoveListener](count, type, listener, capture);
  }
}
const target = new Target();
function raw(value) { log.push('raw:' + value); }
function web(event) {
  assert.equal(event[kTarget], target);
  assert.equal(event[kIsBeingDispatched], true);
  log.push('web:' + event.detail);
}
target.on('item', raw);
target.emit('item', 1);
target.addEventListener('item', web, { once: true });
target.emit('item', 2);
assert.equal(target[kEvents].get('item').size, 1);
target.off('item', raw);
defineEventHandler(target, 'value', 'item');
target.onvalue = web;
target.emit('item', 3);
target.onvalue = null;
assert.equal(target.listenerCount('item'), 0);
assert.deepEqual(log, [
  'raw:1', 'raw:2', 'remove:web:1', 'create:item', 'web:2',
  'remove:raw:0', 'create:item', 'web:3', 'remove:web:0',
]);
console.log(log.join(','));
