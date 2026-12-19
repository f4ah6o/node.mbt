'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const W = WebAssembly;
const mod = new W.Module(fs.readFileSync('imports.wasm'));
const memory = new W.Memory({ initial: 1, maximum: 4 });
const bias = new W.Global({ value: 'i32', mutable: true }, 3);
const table = new W.Table({ element: 'anyfunc', initial: 2, maximum: 4 });
const old = memory.buffer;
const thrown = new Error('import was called');
let callback;
const host = { memory, bias, table, factor: 5,
  notify(value) { return callback(value); },
  pair(value) { return [value - 2n, 3]; }
};
assert.throws(() => new W.Instance(mod), TypeError);
assert.throws(() => new W.Instance(mod, { host: { ...host, notify: 5 } }), W.LinkError);
const { exports: api } = new W.Instance(mod, { host });
assert.equal(api.memory, memory);
assert.equal(api.bias, bias);
assert.equal(api.table, table);
assert.equal(table.get(0), api.twice);
assert.equal(table.get(0)(3), 6);
assert.equal(table.get(1), null);
table.set(1, api.twice);
assert.equal(table.get(1)(9), 18);
assert.equal(table.grow(1), 2);
assert.equal(table.length, 3);
assert.throws(() => table.get(99), RangeError);
assert.equal(Buffer.from(old, 4, 4).toString(), 'test');
callback = x => api.twice(x);
assert.equal(api.drive(4), 46);
assert.equal(new DataView(memory.buffer).getInt32(0, true), 23);
bias.value = -3;
assert.equal(api.drive(4), 34);
assert.equal(bias.value, -3);
callback = () => { throw thrown; };
assert.throws(() => api.drive(2), error => error === thrown);
callback = x => {
  assert.equal(old.byteLength, 0);
  return x + memory.buffer.byteLength / 65536;
};
assert.equal(api.expand(), 3);
assert.deepEqual(api.roundTrip(43n), [41n, 3]);
const start = new W.Module(fs.readFileSync('start.wasm'));
const seen = [];
new W.Instance(start, { env: { observe: value => seen.push(value) } });
assert.deepEqual(seen, [17]);
assert.throws(() => new W.Instance(start, { env: { observe() { throw thrown; } } }), e => e === thrown);
console.log(JSON.stringify([W.Module.imports(mod), W.Module.exports(mod), seen]));
