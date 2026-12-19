'use strict';
const assert = require('node:assert/strict');
const { isMarkedAsUntransferable } = require('node:worker_threads');
const { inspect } = require('node:util');
const api = require('node:buffer');

const alignments = [1, 2, 4, 8, 16, 32, 64, 128, 512, 4096, 65536];
for (const allocate of [Buffer.allocUnsafe, Buffer.allocUnsafeSlow]) {
  const dimensions = [];
  for (const width of alignments) {
    for (const size of [0, 1, 7, 8, 65, 4096, 32768, 42001]) {
      const block = allocate(size, width);
      assert.equal(block.length, size);
      assert.ok(block.byteOffset + size <= block.buffer.byteLength);
      block.fill(0xab);
      if (size) {
        assert.equal(block[0], 0xab);
        assert.equal(block.at(-1), 0xab);
      }
      if (size % 8 === 0) {
        assert.equal(new BigUint64Array(block.buffer, block.byteOffset).byteLength,
                     block.buffer.byteLength - block.byteOffset);
      }
      dimensions.push([size, width, block.buffer.byteLength, isMarkedAsUntransferable(block.buffer)]);
    }
  }
  console.log(allocate.name, allocate.length, JSON.stringify(dimensions));
  for (const width of [0, -1, 3, 100, 1.5, NaN, Infinity, 2 ** 30 + 1, null, '64', 64n, {}, [], true]) {
    assert.throws(() => allocate(0, width), error => {
      console.log(JSON.stringify([error.name, error.code, error.message]));
      return true;
    });
  }
}

// An aligned position is relative to the start of the allocation, whose
// actual address varies with the allocator. Compare offsets in the same pool.
const blocks = [], anchors = new Map();
for (let i = 0; i < 1024; i++) {
  const width = [64, 8, 16, 32][i % 4];
  const block = Buffer.allocUnsafe(23, width);
  if (width === 64) anchors.set(block.buffer, block.byteOffset);
  if (anchors.has(block.buffer))
    assert.equal((block.byteOffset - anchors.get(block.buffer)) % width, 0);
  blocks.push(block.fill(i & 255));
}
for (let i = 0; i < blocks.length; i++) assert.ok(blocks[i].every(x => x === (i & 255)));
console.log('non-overlap', blocks.length);

const old = api.INSPECT_MAX_BYTES;
try {
  const data = Buffer.from([1, 2, 3]);
  data.label = 'ok';
  Object.defineProperty(data, 'extra', { value: 7 });
  for (const max of [0, 1, 2, 2.5, Infinity]) {
    api.INSPECT_MAX_BYTES = max;
    console.log(String(max), data.inspect(), inspect(data), inspect(data, { showHidden: true }));
  }
  for (const max of [null, -1, 'none', NaN]) {
    assert.throws(() => { api.INSPECT_MAX_BYTES = max; }, error => {
      console.log(error.name, error.code, error.message);
      return true;
    });
    assert.equal(api.INSPECT_MAX_BYTES, Infinity);
  }
} finally {
  api.INSPECT_MAX_BYTES = old;
}
