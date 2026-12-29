'use strict';

const assert = require('node:assert/strict');
function outcome(fn) {
  try { return ['ok', fn()]; }
  catch (error) { return [error.name, error.code, error.message]; }
}

// Each result reports the entire allocation, including bytes outside
// the destination. Inputs cover partial encodings and aliased views.
for (const args of [
  ['a', undefined, 1], [9, undefined, 2], ['λ', 1, 5, ''],
  ['水', 0, 5, 'utf16le'], ['🎲', 1, 6, 'ucs2'], ['a0?', 'hex'],
  ['_', 1, 4, 'base64url'], ['#'.repeat(149), 1, 2, 'hex'],
  [Buffer.alloc(0)], [Buffer.alloc(0), 1, 1], [{ valueOf() { return -1; } }],
  [-1], [new Number(-1)], [{ valueOf() { return -1.5; } }],
  [Object(37n)], [Object(Symbol('s'))], [new Uint16Array([321, 765])],
  [new DataView(Uint8Array.of(12, 3, 5).buffer, 1)], [Symbol('x')], [42n],
  ['x', 1, 2, 1], ['x', 2, false], ['x', 0, 8], ['x', 9],
]) {
  const bytes = Buffer.alloc(9, 17);
  const view = bytes.subarray(1, 8);
  const value = outcome(() => view.fill(...args) === view);
  console.log(JSON.stringify([value, bytes.toString('hex')]));
}

const calls = [];
const token = { [Symbol.toPrimitive](hint) { calls.push(hint); return '263'; } };
const converted = Buffer.alloc(3).fill(token);
assert.deepEqual([...converted], [7, 7, 7]);
converted.fill(token, 2, 2);
Buffer.alloc(0).fill(token);
assert.deepEqual(calls, ['number', 'number']);
const sentinel = new Error('abrupt');
assert.throws(() => converted.fill({ valueOf() { throw sentinel; } }), e => e === sentinel);
assert.deepEqual([...converted], [7, 7, 7]);
assert.throws(() => Buffer.alloc(0).fill(1n), TypeError);

const bytes = Buffer.from([1, 2, 3, 4, 5, 6, 7]);
bytes.fill(bytes.subarray(1, 4), 2, 7);
assert.deepEqual([...bytes], [1, 2, 2, 3, 4, 2, 3]);
for (const value of [0, '', 'ab', Buffer.from('cd')]) {
  const whole = Buffer.alloc(16, 7);
  const part = whole.subarray(1, 5);
  Object.defineProperty(part, 'length', { value: 12 });
  assert.throws(() => part.fill(value), {
    code: 'ERR_BUFFER_OUT_OF_BOUNDS', name: 'RangeError',
  });
  assert.ok(whole.every(byte => byte === 7));
}
console.log('fill complete');
