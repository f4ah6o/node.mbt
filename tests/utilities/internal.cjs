'use strict';
// This fixture is run only with the explicit --expose-internals CLI flag.
const binding = require('internal/test/binding').internalBinding('util');
const { sleep } = require('internal/util');
const show = value => console.log(JSON.stringify(value));
const map = new Map([['one', [1]], ['two', 2], ['three', 3]]);
const set = new Set(['a', 'b']);
for (const value of [map, map.keys(), map.values(), map.entries(), set, set.entries(), set.values()]) {
  show(binding.previewEntries(value));
  show(binding.previewEntries(value, true));
  show(binding.previewEntries(value, false));
  show([...value]);
}
const partial = map.entries();
partial.next();
show(binding.previewEntries(partial, true));
show([...partial]);
const promise = Promise.reject('reason');
promise.catch(() => {});
for (const value of [new Promise(() => {}), Promise.resolve(42), promise, {}]) {
  show([binding.isPromise(value), binding.getPromiseDetails(value)]);
}
const sym = Symbol('symbol');
for (const x of [[1, 2], new Uint8Array(4), {}]) {
  Object.assign(x, { a: 123, '02': 2, '4294967295': 4, [sym]: 'value' });
  Object.defineProperty(x, 'fixed', { value: 2 });
  for (const filter of [0, 1, 2, 4, 8, 16, 3, 6]) show(binding.getOwnNonIndexProperties(x, filter).map(String));
}
for (const n of [null, -1, 1.5, NaN, 4294967296, 0, 1]) {
  try { show([n, sleep(n)]); } catch (e) { show([n, e.code, e.message]); }
}
