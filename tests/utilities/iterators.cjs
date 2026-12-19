'use strict';
const { inspect } = require('node:util');
const assert = require('node:assert/strict');
const show = it => console.log(JSON.stringify([
  inspect(it), inspect(it, { maxArrayLength: 1 }), inspect(it, { depth: 0 }),
  inspect(it, { depth: -1 }), inspect(it, { showHidden: true })
]));
for (const collection of [
  new Map([[1, 'one'], [2, { key: 2 }], [3, 'three']]),
  new Set([1, 2, 3])
]) {
  for (const type of ['keys', 'entries', 'values']) {
    const iter = collection[type]();
    const expected = [...collection[type]()];
    assert.deepEqual(iter.next().value, expected.shift());
    show(iter);
    assert.deepEqual([...iter], expected);
    show(iter);
  }
  const iterator = collection.entries();
  iterator.next();
  collection.delete(1);
  collection.delete(2);
  if (collection instanceof Map) collection.set(4, 'added');
  else collection.add(4);
  show(iterator);
  assert.deepEqual([...iterator], [...collection.entries()]);
}
