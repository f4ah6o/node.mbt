'use strict';
const assert = require('node:assert/strict');

for (const key of ['indexOf', 'lastIndexOf', 'includes']) {
  const search = Buffer.prototype[key];
  console.log(key, search.length);
  for (const receiver of [{}, new Uint8Array([42]), new Uint8ClampedArray([42])]) {
    try { console.log(search.call(receiver, '*', 0, 1)); }
    catch (error) { console.log(error.name, error.code, error.message); }
  }
  for (const needle of ['*', Buffer.from('*'), new Uint8ClampedArray([42]), null]) {
    for (const encoding of ['', 'bad-encoding', 'latin1']) {
      try { console.log(search.call(Buffer.from('**'), needle, 0, 1, encoding)); }
      catch (error) { console.log(error.name, error.code, error.message); }
    }
  }
}

// Place an odd-length view at a non-zero offset. The offset is
// relative to this view even if the exclusive end truncates a code unit.
const data = Buffer.concat([Buffer.from([41, 42]), Buffer.from('*Z**Z', 'utf16le')]).subarray(2, 11);
const wide = Buffer.from('*', 'utf16le');
const odd = data.subarray(1);
assert.equal(odd.indexOf(42, 1, 4), 3);
assert.equal(odd.lastIndexOf(Buffer.from([42]), 5, 5), 3);
assert.equal(data.indexOf('*', 1, 'ucs2'), 4);
assert.equal(data.indexOf(wide, 1, 'ucs2'), 0);
assert.equal(data.lastIndexOf('*', -3, 'ucs2'), 4);
assert.equal(data.lastIndexOf(wide, -3, 'ucs2'), 6);
assert.equal(data.includes('*', 1, 5, 'utf16le'), false);
assert.equal(data.includes(42, -4, 7), true);
assert.equal(data.lastIndexOf('', 99, 5, 'ucs2'), 4);

for (const codec of ['UTF-16LE', 'ucs2', 'utf8']) {
  for (const value of ['*', 'Z*', wide, new Uint8Array([42, 0, 1]), 298, '', Buffer.alloc(0)]) {
    for (const start of [undefined, -Infinity, -10, -5, -1, 0, 1, 2.5, 7, 9, Infinity]) {
      const results = [];
      for (const end of [undefined, -1, 0, 1, 2, 3.5, 6, 7, 9, 15, 2 ** 62, 2 ** 63, Infinity, NaN]) {
        const first = data.indexOf(value, start, end, codec);
        assert.equal(data.includes(value, start, end, codec), first !== -1);
        results.push(first, data.lastIndexOf(value, start, end, codec));
      }
      console.log(results.join(','));
    }
  }
}
