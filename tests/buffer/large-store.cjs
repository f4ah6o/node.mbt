'use strict';
const assert = require('node:assert/strict');

// Only touch a few pages, including distinct addresses with equal low bits.
for (const size of [2 ** 31 + 33, 2 ** 32 + 33]) {
  const store = new ArrayBuffer(size);
  const all = new DataView(store);
  assert.equal(store.maxByteLength, size);
  assert.equal(store.resizable, false);
  assert.equal(all.byteLength, size);
  all.setUint32(25, 0x12345678);
  assert.equal(all.getUint32(size - 8), 0);
  all.setUint32(size - 8, 0x89abcdef);
  const tail = new Uint8Array(store, size - 8);
  const word = tail.subarray(2, 4);
  assert.equal(word.byteOffset, size - 6);
  assert.deepEqual([...word], [0xcd, 0xef]);
  const buf = Buffer.from(store, size - 4, 4);
  buf.writeUInt32BE(0xabcdef01);
  assert.equal(buf.byteOffset, size - 4);
  assert.equal(all.getUint32(25), 0x12345678);
  assert.deepEqual([...new Uint8Array(store.slice(-5))], [0xef, 0xab, 0xcd, 0xef, 1]);
  assert.equal(new DataView(store, size, 0).byteOffset, size);
  assert.throws(() => all.getUint32(size - 3), RangeError);
  assert.throws(() => new Uint16Array(store, size - 1, 1), RangeError);
  assert.throws(() => new Uint8Array(store, size + 1), RangeError);

  const moved = store.transferToFixedLength();
  assert.equal(store.detached, true);
  assert.equal(tail.byteLength, 0);
  assert.throws(() => all.getUint8(0), TypeError);
  assert.equal(new DataView(moved).getUint32(size - 4), 0xabcdef01);
  const prefix = moved.transfer(32);
  assert.equal(moved.detached, true);
  assert.equal(new DataView(prefix).getUint32(25), 0x12345678);
  console.log(size, prefix.byteLength, [...new Uint8Array(prefix, 25, 4)]);
}
