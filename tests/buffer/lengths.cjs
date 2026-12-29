'use strict';
const assert = require('node:assert/strict');
const { constants: { MAX_STRING_LENGTH } } = require('node:buffer');

function show(label, action) {
  const calls = [];
  const convert = (name, value) => ({
    [Symbol.toPrimitive](hint) {
      calls.push([name, hint]);
      return value;
    },
    toString() { throw new Error('unexpected second conversion'); }
  });
  try {
    console.log(label, 'ok', action(convert), JSON.stringify(calls));
  } catch (error) {
    console.log(label, error.name, error.code, error.message, JSON.stringify(calls));
  }
}

// Oversized results fail without allocating a string at the limit.
for (const unit of ['A', 'λ', '🐧', 'abc']) {
  const count = Math.floor(MAX_STRING_LENGTH / unit.length) + 1;
  assert.throws(() => unit.repeat(count), { name: 'RangeError', message: 'Invalid string length' });
}
for (const n of [-1.5, -0.5, NaN, Infinity, 2 ** 53, 2n, Symbol('count')]) {
  show('repeat ' + String(n), convert => 'ab'.repeat(convert('count', n)).length);
  show('empty ' + String(n), () => ''.repeat(n).length);
}
for (const pad of ['padStart', 'padEnd']) {
  show(pad, () => 'x'[pad](MAX_STRING_LENGTH + 1, '*').length);
  assert.equal('x'[pad](2 ** 40, ''), 'x');
}
const marker = new Error('conversion failed');
assert.throws(() => 'x'.repeat({ valueOf() { throw marker; } }), error => error === marker);

for (const Type of [Uint8Array, Uint16Array, Float32Array, BigInt64Array]) {
  for (const n of [-1, 2 ** 53, Infinity, '-2', 3n])
    show(Type.name + ' ' + String(n), () => new Type(n).byteLength);
  const data = new ArrayBuffer(7);
  for (const [start, length] of [[0], [1], [2, 8], [8, 0], [0, -1], [-2, 1]]) {
    show([Type.name, start, length].join(), convert =>
      new Type(data, convert('offset', start),
               length === undefined ? undefined : convert('length', length)).byteLength);
  }
}
for (const Store of [ArrayBuffer, SharedArrayBuffer]) {
  for (const max of [-1, 0, NaN, 8, Infinity, 2 ** 53]) {
    show(Store.name + ' ' + max, convert =>
      new Store(4, { maxByteLength: convert('max', max) }).maxByteLength);
  }
  const data = new Store(4);
  for (const [start, length] of [[-2.8, 1], [5, 0], [3, 2], [3, -1], [1, 2]]) {
    show([Store.name, start, length].join(), convert =>
      new DataView(data, convert('offset', start), convert('length', length)).byteLength);
  }
}
for (const i of [-1, 2, Infinity]) {
  show('write ' + i, convert => new DataView(new ArrayBuffer(4))
    .setUint32(convert('offset', i), convert('data', 7)));
}

// A positive fractional size still validates its fill encoding. The
// internal fill operation is independent of the public prototype method.
for (const size of [0, 0.5, 3]) {
  for (const encoding of [undefined, null, 2, 'bad', 'hex', true]) {
    for (const fill of ['2c', 'x', 3]) {
      show([size, fill, encoding].join(), () => Buffer.alloc(size, fill, encoding).toString('hex'));
    }
  }
}
const original = Buffer.prototype.fill;
try {
  Buffer.prototype.fill = () => { throw new Error('public fill'); };
  assert.equal(Buffer.alloc(4, 'ab').toString(), 'abab');
} finally {
  Buffer.prototype.fill = original;
}
