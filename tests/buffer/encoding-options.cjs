'use strict';

const assert = require('node:assert/strict');
const { inspect } = require('node:util');

for (const label of ['\tutf8\r', 'utf-16le', 'latin1', 'shift_jis']) {
  const visits = [];
  class Decoder extends TextDecoder {
    get fatal() { throw new Error('Do not read public accessors while constructing'); }
  }
  const decoder = new Decoder({
    [Symbol.toPrimitive](hint) { visits.push(hint); return label; },
  }, {
    get fatal() { visits.push('fatal'); return true; },
    get ignoreBOM() { visits.push('ignore'); return false; },
  });
  const text = decoder.decode(Uint8Array.of(65, 66), {
    get stream() { visits.push('stream'); return false; },
  });
  console.log(decoder.encoding, text, visits.join(','));
  const data = new ArrayBuffer(8);
  const view = new DataView(data, 2, 4);
  data.transfer();
  assert.equal(decoder.decode(view), '');
  assert.equal(decoder.decode(data), '');
}

for (const label of ['\u00a0UTF-8', 'iso-2022-cn-ext', 'hz-gb-2312']) {
  assert.throws(() => new TextDecoder(label), err => {
    console.log(err.name, err.code, err.message);
    return err.code === 'ERR_ENCODING_NOT_SUPPORTED';
  });
}
const encoder = new TextEncoder();
assert.throws(() => encoder.encode(Symbol('text')), TypeError);
for (const method of ['encode', 'encodeInto']) {
  const bytes = new Uint8Array(4);
  assert.throws(() => encoder[method].call({}, 'test', bytes), TypeError);
  assert.deepEqual(Array.from(bytes), [0, 0, 0, 0]);
}

for (const decoder of [new TextDecoder('utf8', { fatal: true }), new TextDecoder('utf-16be')]) {
  console.log(inspect(decoder, { depth: -1 }), inspect(decoder, { showHidden: true }));
  assert.throws(() => decoder[inspect.custom].call(encoder, 2, {}), { code: 'ERR_INVALID_THIS' });
}
