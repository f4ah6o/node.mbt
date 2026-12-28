'use strict';

const crypto = require('node:crypto');
function observe(label, fn) {
  try {
    const value = fn();
    console.log(label, 'return', typeof value, typeof value === 'boolean' ? value : value?.byteLength);
  }
  catch (e) { console.log(label, 'throw', e.name, e.code, e.message); }
}
const view = new Uint16Array(8);
const noop = () => {};
for (const arg of [null, false, {}, [], '3', -1, NaN, Infinity, 2 ** 31, 2 ** 32]) {
  observe('bytes', () => crypto.randomBytes(arg));
  observe('bytes-async', () => crypto.randomBytes(arg, noop));
  observe('offset', () => crypto.randomFillSync(view, arg));
  observe('offset-async', () => crypto.randomFill(view, arg, 1, noop));
  observe('size', () => crypto.randomFillSync(view, 0, arg));
  observe('size-async', () => crypto.randomFill(view, 0, arg, noop));
}
for (const args of [[0], [3, 3], [3, -2], [1, 1.5], [2 ** 48], [1, 2 ** 48 + 1],
  [1, 2, null], [1n], [Number.MIN_SAFE_INTEGER - 1, 1]])
  observe('int', () => crypto.randomInt(...args));
observe('combined', () => crypto.randomFillSync(view, 1, 8));
observe('combined-async', () => crypto.randomFill(view, 1, 8, noop));
observe('fractional', () => crypto.randomBytes(1.25).length === 1);
for (const name of ['pseudoRandomBytes', 'prng', 'rng']) {
  const descriptor = Object.getOwnPropertyDescriptor(crypto, name);
  console.log(name, descriptor?.enumerable, descriptor?.configurable, typeof descriptor?.get,
    crypto[name] === crypto.randomBytes);
}
