'use strict';
const assert = require('node:assert/strict');
const { AsyncLocalStorage, createHook, executionAsyncId, executionAsyncResource, triggerAsyncId } =
  require('node:async_hooks');
const storage = new AsyncLocalStorage();
const resources = new Map();
const events = [];
const hook = createHook({
  init(id, type, trigger, resource) {
    if (type === 'TickObject') resources.set(id, { trigger, resource });
  },
}).enable();

function task(...args) {
  const resource = executionAsyncResource();
  const id = executionAsyncId();
  const seen = resources.get(id);
  assert.equal(resource.constructor.name, 'TickObject');
  assert.equal(resource.callback, task);
  assert.equal(resource, seen.resource);
  assert.equal(triggerAsyncId(), seen.trigger);
  assert.deepEqual(resource.args, args.length ? args : undefined);
  const symbols = Object.getOwnPropertySymbols(resource);
  const find = name => resource[symbols.find(key => key.description === name)];
  assert.equal(find('async_id_symbol'), id);
  assert.equal(find('trigger_async_id_symbol'), seen.trigger);
  events.push([args, storage.getStore(), Object.keys(resource),
    symbols.map(s => [s.description, typeof resource[s]])]);
}

process.nextTick(task);
storage.run('first', () => process.nextTick(task, 'payload', 1, true, { value: 4 }));
storage.run('second', () => process.nextTick(task, undefined));
setImmediate(() => {
  hook.disable();
  assert.equal(events.length, 3);
  assert.equal(storage.getStore(), undefined);
  console.log(JSON.stringify(events));
});
