'use strict';

const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { serialize, deserialize } = require('node:v8');
const [, , command, filename] = process.argv;
const types = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
  Int32Array, Uint32Array, Float32Array, Float64Array, DataView, Buffer, BigInt64Array,
  BigUint64Array, Float16Array];
const input = Uint8Array.from({ length: 99 }, (_, i) => i ^ 42);
const views = types.map(Ctor => Ctor === Buffer ? Buffer.from(input.buffer, 8, 31) :
  new Ctor(input.buffer, 8, 7));

if (command === 'write') {
  const data = serialize([views, views[0], views[10], input.buffer]);
  writeFileSync(filename, data);
  console.log('views written');
} else {
  const bytes = readFileSync(filename);
  for (const pad of [0, 1, 6, 7]) {
    const container = new Uint8Array(bytes.length + pad);
    container.set(bytes, pad);
    const [items, int8, buf, buffer] = deserialize(container.subarray(pad));
    assert.equal(items[0], int8);
    assert.equal(items[10], buf);
    assert.equal(Buffer.isBuffer(buf), true);
    assert.deepEqual(new Uint8Array(buffer), input);
    for (let i = 0; i < items.length; ++i) {
      const current = items[i];
      assert.equal(current.constructor, types[i]);
      assert.equal(current.byteLength, views[i].byteLength);
      const raw = new Uint8Array(current.buffer, current.byteOffset, current.byteLength);
      assert.deepEqual(raw, input.subarray(8, 8 + current.byteLength));
    }
  }
  console.log('14 view types read');
}
