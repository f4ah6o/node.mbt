'use strict';

const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { serialize, deserialize } = require('node:v8');
const [, , command, filename] = process.argv;

function graph() {
  const shared = { alias: true };
  const sparse = new Array(1003);
  sparse[4] = shared;
  sparse[1001] = undefined;
  sparse.label = '東京';
  const error = new RangeError('outside');
  error.stack = 'stack data';
  error.cause = error;
  const value = {
    dense: [null, undefined, false, true, -1, 0, -0, NaN, Infinity, -Infinity, 1.125,
      -2147483648, 2147483647, 2147483648, Number.MAX_SAFE_INTEGER],
    text: ['abc\0é', 'こんにちは', '𐐀', '\ud800', '\udcff', 'x'.repeat(128), '雪'.repeat(80)],
    integers: [0n, 1n, -15n, (1n << 81n) + 1n, -(2n ** 100n), 0xffffffffffffffffn],
    wrappers: [Object(17), Object('text'), Object(4n), Object(true), Object(false)],
    date: new Date('2000-01-01T00:00:00Z'), pattern: /a[b-c]雪/dgimsuy,
    error, shared, sparse,
    keys: { 2: 'number', '01': 'padded', constructor: 23, ['__proto__']: { ordinary: true } },
    set: new Set([shared, sparse]), map: new Map([[shared, sparse], [sparse, error]])
  };
  value.self = value;
  value.map.set(value, value.set);
  return value;
}
if (command === 'write') {
  writeFileSync(filename, serialize(graph()));
  console.log('graph written');
} else {
  const bytes = readFileSync(filename);
  const padded = Buffer.alloc(bytes.length + 7);
  padded.set(bytes, 3);
  const actual = deserialize(new DataView(padded.buffer, padded.byteOffset + 3, bytes.length));
  const expected = graph();
  for (const name of ['dense', 'text', 'integers', 'date', 'keys'])
    assert.deepEqual(actual[name], expected[name]);
  assert.equal(actual.self, actual);
  assert.equal(actual.map.get(actual), actual.set);
  assert.equal(actual.map.get(actual.shared), actual.sparse);
  assert.equal(actual.map.get(actual.sparse), actual.error);
  assert.equal(actual.set.has(actual.shared), true);
  assert.equal(actual.error instanceof RangeError, true);
  assert.equal(actual.error.cause, actual.error);
  assert.equal(actual.error.stack, 'stack data');
  assert.equal(actual.error.message, 'outside');
  assert.equal(Object.hasOwn(actual.sparse, 0), false);
  assert.equal(Object.hasOwn(actual.sparse, 1001), true);
  assert.equal(actual.sparse.length, 1003);
  assert.equal(actual.sparse[4], actual.shared);
  assert.equal(actual.sparse.label, '東京');
  assert.equal(Object.getPrototypeOf(actual.keys), Object.prototype);
  assert.equal(Object.hasOwn(actual.keys, '__proto__'), true);
  assert.equal(actual.pattern.source, expected.pattern.source);
  assert.equal(actual.pattern.flags, expected.pattern.flags);
  for (let i = 0; i < actual.wrappers.length; ++i) {
    assert.equal(actual.wrappers[i].constructor, expected.wrappers[i].constructor);
    assert.equal(actual.wrappers[i].valueOf(), expected.wrappers[i].valueOf());
  }
  console.log('graph read');
}
