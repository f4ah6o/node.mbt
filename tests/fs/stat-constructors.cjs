'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');

fs.writeFileSync('file', 'data');
for (const bigint of [false, true]) {
  const Stat = fs.statSync('file', { bigint }).constructor;
  const fields = Array.from({ length: 10 }, (_, index) => bigint ? BigInt(index + 1) : index + 1);
  const times = bigint ?
    [-1234567891n, 0n, 2600101n, 3234567809n] :
    [-2, 765432109, 0, 0, 0, 2600101, 3, 234567809];
  const value = new Stat(...fields, ...times);
  console.log(Stat.name, Stat.length, value instanceof fs.Stats, Object.keys(value).join(','));
  console.log(String(value.mode), String(value.size), String(value.atimeMs), String(value.atimeNs),
    String(value.mtimeMs), String(value.ctimeMs), String(value.birthtimeMs));
  assert.equal(value.atimeInstant.epochNanoseconds, -1234567891n);
  assert.equal(value.birthtimeInstant.epochNanoseconds, 3234567809n);
}

let created = false;
const watcher = fs.watchFile('missing', { bigint: true, interval: 5 }, (now, before) => {
  assert.equal(now.constructor, before.constructor);
  assert.equal(now.constructor.name, 'BigIntStats');
  if (!created) {
    const empty = new now.constructor(...Array(14).fill(0n));
    assert.deepEqual(now, empty);
    assert.deepEqual(before, empty);
    fs.writeFileSync('missing', 'created');
    created = true;
  } else {
    assert.equal(before.size, 0n);
    assert.equal(now.size, 7n);
    fs.unwatchFile('missing');
    watcher.stop();
  }
});
watcher.on('stop', () => console.log('done'));
