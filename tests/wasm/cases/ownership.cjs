'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const W = WebAssembly;
const moduleObject = new W.Module(fs.readFileSync('local.wasm'));
function retain(i) {
  const { exports: api } = new W.Instance(moduleObject);
  api.save(0, i);
  if (i % 3 === 0) return api.memory.toResizableBuffer();
  if (i % 3 === 1) return api.memory.buffer;
  return api.load;
}
const kept = Array.from({ length: 24 }, (_, i) => retain(i));
gc();
for (let i = 0; i < kept.length; ++i) {
  const value = kept[i];
  if (typeof value === 'function') {
    assert.equal(value(0), i);
  } else {
    if (value.resizable) value.resize(2 * 65536);
    assert.equal(new Uint8Array(value)[0], i);
  }
}
kept.length = 0;
gc();
console.log('retained memory and functions');
