'use strict';

const assert = require('node:assert/strict');
const { Readable, Writable } = require('node:stream');
const input = new Readable({ read() {} });
const queue = input.readableBuffer;
function note() {
  assert.equal(input.readableBuffer, queue);
  const state = input._readableState;
  console.log(state.length, state.bufferIndex, queue.map(item => item?.toString() ?? null));
}
input.push('abc');
input.push('def');
input.push('ghi');
note();
assert.equal(String(input.read()), 'abc');
note();
input.unshift('xy');
note();
assert.equal(String(input.read(4)), 'xyde');
note();
input.push(null);
assert.equal(String(input.read(8)), 'fghi');
note();

const source = new Readable({ read() {}, objectMode: true });
const list = source.readableBuffer;
for (let i = 0; i < 5000; i++) source.push(i);
for (let i = 0; i < 4500; i++) {
  assert.equal(source.read(), i);
  if (i === 1024 || i === 4095 || i === 4499) {
    assert.equal(source.readableBuffer, list);
    console.log(i, source._readableState.bufferIndex, list.length);
  }
}
const sink = new Writable({ objectMode: true, write(item, encoding, next) { next(); } });
source.pipe(sink);
console.log(Object.keys(source._readableState), source._readableState.pipeOnData.name);
source.unpipe(sink);
console.log('unpipe', source._readableState.pipeOnData, source._readableState.pipePause);
