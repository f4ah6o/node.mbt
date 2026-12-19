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
