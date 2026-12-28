'use strict';

const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const Frame = require('internal/async_context_frame');
const { async_context_frame: current } = require('internal/timers');
const { symbols: { async_local_storage_context_symbol: legacy } } = require('internal/async_hooks');

const store = new AsyncLocalStorage();
const snapshot = handle => Frame.enabled ? handle[current]?.get(store) : handle[legacy]?.[store.kResourceStore];
const outer = { label: 'outer' };
const inner = { label: 'inner' };
console.log('enabled', Frame.enabled);
store.run(outer, () => {
  const timer = setTimeout(() => {
    assert.equal(store.getStore(), outer);
    setImmediate(() => {
      assert.equal(snapshot(timer), undefined);
      console.log('released', store.getStore().label);
    });
  }, 4);
  assert.equal(snapshot(timer), outer);
  store.run(inner, () => {
    const task = setImmediate(() => assert.fail('cancelled'));
    assert.equal(snapshot(task), inner);
    assert.equal(snapshot(timer), outer);
    clearImmediate(task);
    assert.equal(snapshot(task), undefined);
    const repeated = setInterval(() => assert.fail('disposed'), 1000, inner);
    assert.equal(snapshot(repeated), inner);
    repeated[Symbol.dispose]();
    assert.equal(snapshot(repeated), undefined);
    assert.equal(repeated._timerArgs, undefined);
    assert.equal(store.getStore(), inner);
  });
  console.log('unchanged', store.getStore().label);
});
assert.equal(store.getStore(), undefined);
