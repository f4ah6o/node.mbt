'use strict';
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

for (const [name, arity] of Object.entries({
  map:2, filter:2, flatMap:2, drop:1, take:1,
  some:1, every:1, find:2, forEach:2, reduce:3, toArray:1,
})) {
  const desc = Object.getOwnPropertyDescriptor(Readable.prototype, name);
  assert.equal(desc.enumerable, false);
  assert.ok(desc.configurable && desc.writable);
  assert.equal(desc.value.length, arity);
  assert.equal(desc.value.name, name);
  assert.equal(Object.getPrototypeOf(desc.value), Function.prototype);
  assert.throws(() => new desc.value(), { name:'TypeError', code:'ERR_ILLEGAL_CONSTRUCTOR' });
}

let complete = false;
process.on('exit', () => assert.ok(complete));
(async () => {
  const data = () => Readable.from([1, 2, 3]);
  const invalid = { name:'TypeError', code:'ERR_INVALID_ARG_TYPE' };
  assert.throws(() => data().map(x => x, []), invalid);
  await assert.rejects(data().every(x => x, { signal:{} }), invalid);
  assert.deepEqual(await data().map(x => x * 2, null).toArray(), [2, 4, 6]);
  assert.deepEqual(await data().filter(x => x % 2, { signal:null }).toArray(), [1, 3]);
  assert.deepEqual(await data().drop(1n).take(0.1).toArray(), [2]);
  assert.deepEqual(await data().drop(1.5).toArray(), [3]);
  assert.throws(() => data().take(-0.1), { name:'RangeError', code:'ERR_OUT_OF_RANGE' });
  const trace = [];
  const input = new Readable({
    objectMode:true, highWaterMark:0,
    read() { trace.push('read'); this.push(1); },
    destroy(e, cb) { trace.push(e?.code); cb(e); },
  });
  assert.deepEqual(await input.take(0).toArray(), []);
  assert.deepEqual(trace, ['read', 'ABORT_ERR']);
  assert.ok(input.destroyed);
  assert.equal(await data().reduce((a, b) => a + b), 6);
  assert.equal(await data().reduce((a, b) => (a ?? 10) + b, undefined), 16);
  console.log('readable operators ok');
  complete = true;
})().catch(error => { console.error(error); process.exitCode = 1; });
