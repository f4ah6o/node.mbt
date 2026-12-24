'use strict';
/**
 * Comprehensive UTF-8 fast-path & Buffer/TextCodec/StringDecoder differential test.
 * Covers sizes 0..1048576, 8-byte/64-byte boundaries, invalid/overlong/truncated UTF-8,
 * lone surrogates, BOM/ignoreBOM/fatal/stream, encodeInto, Buffer.write partial writes,
 * subarray, nonzero byteOffset, SharedArrayBuffer, and detached ArrayBuffer.
 */
const assert = require('node:assert/strict');
const { StringDecoder } = require('node:string_decoder');

const SIZES = [0, 1, 7, 8, 9, 15, 16, 63, 64, 65, 1920, 4096, 65536, 1048576];

// 1. Valid ASCII + multibyte UTF-8 round-trip across all boundary sizes
for (const targetBytes of SIZES) {
  // Pure ASCII
  const ascii = 'a'.repeat(targetBytes);
  const bAscii = Buffer.from(ascii, 'utf8');
  assert.equal(bAscii.length, targetBytes);
  assert.equal(Buffer.byteLength(ascii, 'utf8'), targetBytes);
  assert.equal(bAscii.toString('utf8'), ascii);
  assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(bAscii), ascii);

  // Mixed 1/2/3/4-byte UTF-8 (a=1, é=2, 漢=3, 😀=4 -> 10 bytes per unit)
  const unit = 'a\u00e9\u6f22\u{1F600}';
  const reps = Math.floor(targetBytes / 10);
  const rem = targetBytes % 10;
  const mixed = unit.repeat(reps) + 'z'.repeat(rem);
  const bMixed = Buffer.from(mixed, 'utf8');
  assert.equal(bMixed.length, targetBytes);
  assert.equal(Buffer.byteLength(mixed, 'utf8'), targetBytes);
  assert.equal(bMixed.toString('utf8'), mixed);
  assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(bMixed), mixed);
}

// 2. Invalid, overlong, truncated, out-of-range, and UTF-16 surrogate byte sequences
const invalidCases = [
  { name: 'lone continuation', bytes: [0x80], expected: '\uFFFD' },
  { name: '0xFF', bytes: [0xFF], expected: '\uFFFD' },
  { name: 'overlong 2-byte NUL', bytes: [0xC0, 0x80], expected: '\uFFFD\uFFFD' },
  { name: 'overlong 2-byte /', bytes: [0xC1, 0xBF], expected: '\uFFFD\uFFFD' },
  { name: 'overlong 3-byte', bytes: [0xE0, 0x80, 0x80], expected: '\uFFFD\uFFFD\uFFFD' },
  { name: 'UTF-16 high surrogate U+D800', bytes: [0xED, 0xA0, 0x80], expected: '\uFFFD\uFFFD\uFFFD' },
  { name: 'UTF-16 low surrogate U+DFFF', bytes: [0xED, 0xBF, 0xBF], expected: '\uFFFD\uFFFD\uFFFD' },
  { name: 'overlong 4-byte', bytes: [0xF0, 0x80, 0x80, 0x80], expected: '\uFFFD\uFFFD\uFFFD\uFFFD' },
  { name: 'above U+10FFFF', bytes: [0xF4, 0x90, 0x80, 0x80], expected: '\uFFFD\uFFFD\uFFFD\uFFFD' },
  { name: 'truncated 2-byte', bytes: [0xC2], expected: '\uFFFD' },
  { name: 'truncated 3-byte', bytes: [0xE2, 0x82], expected: '\uFFFD' },
  { name: 'truncated 4-byte', bytes: [0xF0, 0x9F, 0x98], expected: '\uFFFD' },
  { name: 'prefix+invalid+suffix >=64B', bytes: [...Buffer.from('A'.repeat(64)), 0xED, 0xA0, 0x80, ...Buffer.from('B'.repeat(16))], expected: 'A'.repeat(64) + '\uFFFD\uFFFD\uFFFD' + 'B'.repeat(16) },
];

for (const tc of invalidCases) {
  const buf = Buffer.from(tc.bytes);
  assert.equal(buf.toString('utf8'), tc.expected, `Buffer.toString mismatch for ${tc.name}`);
  assert.equal(new TextDecoder('utf-8').decode(buf), tc.expected, `TextDecoder mismatch for ${tc.name}`);
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(buf), TypeError, `fatal must throw for ${tc.name}`);
}

// 3. BOM handling (default strip vs ignoreBOM: true)
const bomBytes = Buffer.from([0xEF, 0xBB, 0xBF, 0x68, 0x69]);
assert.equal(new TextDecoder('utf-8').decode(bomBytes), 'hi');
assert.equal(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bomBytes), '\uFEFFhi');
assert.equal(bomBytes.toString('utf8'), '\uFEFFhi');

// 4. Streaming TextDecoder & StringDecoder across split multibyte sequences
const rocket = Buffer.from('🚀こんにちは世界', 'utf8');
{
  const td = new TextDecoder('utf-8');
  let out = '';
  for (let i = 0; i < rocket.length; i++) {
    out += td.decode(rocket.subarray(i, i + 1), { stream: true });
  }
  out += td.decode();
  assert.equal(out, '🚀こんにちは世界');
}
{
  const sd = new StringDecoder('utf8');
  let out = '';
  for (let i = 0; i < rocket.length; i++) {
    out += sd.write(rocket.subarray(i, i + 1));
  }
  out += sd.end();
  assert.equal(out, '🚀こんにちは世界');
}

// 5. TextEncoder.encodeInto & Buffer.write partial writes without splitting UTF-8 code points
{
  const enc = new TextEncoder();
  const dest = new Uint8Array(5);
  const res = enc.encodeInto('a🚀b', dest);
  assert.deepEqual(res, { read: 3, written: 5 });
  assert.deepEqual(Array.from(dest), [0x61, 0xF0, 0x9F, 0x9A, 0x80]);

  const destSmall = new Uint8Array(4);
  const resSmall = enc.encodeInto('a🚀b', destSmall);
  assert.deepEqual(resSmall, { read: 1, written: 1 });
}
{
  const b = Buffer.alloc(5, 0x2E);
  const written = b.write('a🚀b', 0, 4, 'utf8');
  assert.equal(written, 1);
  assert.equal(b[0], 0x61);
  assert.equal(b[1], 0x2E);
}

// 6. Subarray, non-zero byteOffset, and SharedArrayBuffer
{
  const backing = Buffer.from('PREFIX' + 'こんにちは世界'.repeat(12) + 'SUFFIX', 'utf8');
  const sub = backing.subarray(6, backing.length - 6);
  assert.equal(sub.byteOffset, 6);
  assert.equal(sub.toString('utf8'), 'こんにちは世界'.repeat(12));
  assert.equal(new TextDecoder('utf-8').decode(sub), 'こんにちは世界'.repeat(12));
}
if (typeof SharedArrayBuffer === 'function') {
  const sab = new SharedArrayBuffer(128);
  const u8 = new Uint8Array(sab, 8, 96);
  const src = Buffer.from('A'.repeat(48) + '日本語テスト'.repeat(2) + 'B'.repeat(12), 'utf8');
  u8.set(src.subarray(0, 96));
  const expected = Buffer.from(src.subarray(0, 96)).toString('utf8');
  assert.equal(Buffer.from(sab, 8, 96).toString('utf8'), expected);
}

// 7. Detached ArrayBuffer safety (if transfer() is supported)
if (typeof ArrayBuffer.prototype.transfer === 'function') {
  const ab = new ArrayBuffer(16);
  const view = new Uint8Array(ab);
  view.fill(0x41);
  ab.transfer();
  assert.equal(new TextDecoder('utf-8').decode(view), '');
}

console.log('utf8_fastpath_diff: PASS');
