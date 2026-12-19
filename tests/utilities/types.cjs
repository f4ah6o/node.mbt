'use strict';
const types = require('node:util/types');
const print = (...args) => console.log(JSON.stringify(args));
const revoked = Proxy.revocable(new Map(), {});
revoked.revoke();
const tagged = new Set();
Object.defineProperty(tagged, Symbol.toStringTag, { value: 'Map' });
const values = [
  undefined, null, 1, -1n, Symbol('plain'), {}, [], new Date(), /data/u, new Error(),
  Object.create(Error.prototype), new DOMException('x'), new Proxy({}, {}), revoked.proxy,
  new Proxy(new Map(), {}), tagged, { [Symbol.toStringTag]: 'Map' },
  { get [Symbol.toStringTag]() { throw new Error('unexpected property access'); } },
  new Map(), new Set(), new WeakSet(), new WeakMap(), new Map().keys(), new Set().values(),
  new ArrayBuffer(8), new SharedArrayBuffer(2), new DataView(new ArrayBuffer(8)),
  new Uint16Array(2), new Uint8ClampedArray(1), new Float32Array(3), Buffer.alloc(2),
  Object(1), Object(true), Object('test'), Object(1n), Object(Symbol()),
  function* () {}, (function* () {})(), async () => {}, (async () => {}).bind(null),
  async function* () {}, (async function* () {})(), Promise.resolve(), arguments
];
for (const value of values) {
  const identified = [];
  for (const key of Object.keys(types).sort()) {
    try { if (types[key](value)) identified.push(key); }
    catch (error) { identified.push([key, error.name]); }
  }
  print(identified);
}
const rejection = Promise.reject(new Error('deliberate rejection'));
Object.defineProperty(rejection, 'constructor', {
  get() { throw new Error('markPromiseAsHandled should not create a reaction'); }
});
require('node:util').markPromiseAsHandled(rejection);
