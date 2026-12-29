'use strict';
const { strict: assert } = require('node:assert');
const enc = new TextEncoder();
const unit = 'A\0é水🙂\ud800?\udc00🦉';
const template = Buffer.from('4100c3a9e6b0b4f09f9982efbfbd3fefbfbdf09fa689', 'hex');

for (const count of [2, 512, 16384]) {
  const text = unit.repeat(count);
  const expected = Buffer.alloc(template.length * count, template);
  const encoded = Buffer.from(text);
  assert.deepEqual(encoded, expected);
  assert.equal(Buffer.byteLength(text), expected.length);
  assert.equal(Buffer.byteLength(text, 'unknown'), expected.length);
  assert.equal(Buffer.stringLength(encoded), text.length);
  assert.deepEqual(enc.encode(text), new Uint8Array(expected));
  const lengths = [0, 1, 7, 4095, 4096, 4097, expected.length - 3, expected.length - 1, expected.length + 5];
  for (const size of lengths.filter(size => size >= 0)) {
    let written = Math.min(size, expected.length);
    while (written < expected.length && (expected[written] & 192) === 128) written--;
    const output = Buffer.alloc(size + 10, 0xff);
    const region = output.subarray(5, 5 + size);
    assert.equal(output.write(text, 5, size, 'utf8'), written);
    const prefix = expected.subarray(0, written);
    assert.deepEqual(region.subarray(0, written), prefix);
    output.fill(0xff);
    const result = enc.encodeInto(text, region);
    assert.deepEqual(result, { read: prefix.toString().length, written });
    assert.deepEqual(region.subarray(0, written), prefix);
    assert.ok(output.subarray(0, 5).every(x => x === 255));
    assert.ok(output.subarray(5 + written).every(x => x === 255));
  }
  console.log('encoded', text.length, encoded.length);
}
for (const size of [4095, 4096, 32767, 32768, 65536]) {
  const data = 'a'.repeat(size - 1) + '\ud800';
  const bytes = Buffer.from(data);
  assert.equal(bytes.length, size + 2);
  assert.equal(bytes.subarray(-3).toString('hex'), 'efbfbd');
  assert.equal(Buffer.stringLength(bytes), size);
  console.log('boundary', size, bytes.length);
}

// UTF-16LE is a sequence of code units. Keep NUL and lone surrogates
// intact, even on unaligned views and when a limit falls between a pair.
for (const unit of ['A\0éÿ', 'a\ud83d\ude42\udc01水\ud801']) {
  for (const count of [7, 8, 9, 1025, 8193]) {
    const text = unit.repeat(count);
    const expected = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; ++i) {
      const value = text.charCodeAt(i);
      expected[2 * i] = value & 255;
      expected[2 * i + 1] = value >>> 8;
    }
    assert.deepEqual(Buffer.from(text, 'utf-16le'), expected);
    for (const size of [1, 63, 64, 65, 66, 67, expected.length + 1]) {
      const length = Math.min(size & ~1, expected.length);
      const dest = Buffer.alloc(size + 5, 0xa5);
      const view = dest.subarray(2);
      assert.equal(view.write(text, 1, size, 'ucs-2'), length);
      assert.deepEqual(dest.subarray(3, 3 + length), expected.subarray(0, length));
      assert.equal(dest[2], 0xa5);
      assert.ok(dest.subarray(3 + length).every(byte => byte === 0xa5));
      assert.equal(view.toString('UTF16LE', 1, 1 + length + 1), text.slice(0, length / 2));
    }
    console.log('code units', text.length, expected.length);
  }
}
