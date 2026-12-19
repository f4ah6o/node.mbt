'use strict';

const b = require('node:buffer');
const view = new Uint8Array([0xca, 0x00, 0x80, 0xff, 0x00, 0xfe]);
const a = Buffer.from(view.buffer, 1, 4);
const copy = Buffer.from(a);
const part = a.subarray(1, -1);
part[0] = 7;
a.slice(-2)[0] = 19;
view[4] = 0x7e;
console.log(JSON.stringify({
  exports: b.Buffer === Buffer && require('buffer') === b,
  shared: [a.buffer === view.buffer, a.byteOffset, part.byteOffset, part.length, part[1]],
  shapes: [a instanceof Uint8Array, Buffer.isBuffer(part), Buffer.isBuffer(view),
    a.constructor.name, a.parent === a.buffer, a.offset, Buffer.isBuffer(a.map(x => x))],
  view: [...view], a, copy, jsonRoundTrip: Buffer.from(JSON.parse(JSON.stringify(a))),
  rawBytes: Buffer.copyBytesFrom(new Uint16Array([0x1122, 0x3344, 0x5566]), 1, 2),
  elements: Buffer.from(new Uint16Array([0x1122, 0x3344, 0x5566])),
  arrayLike: Buffer.from({ length: 3, 0: 256, 2: -1 }),
  fromValue: Buffer.from({ valueOf: () => 'é' }),
}));

const duplicate = Buffer.from('0123456789');
const copied = duplicate.copy(duplicate, 2, 0, 7);
const pattern = Buffer.alloc(11, 'aabb', 'hex');
pattern.fill(pattern.subarray(1, 4), 3, 9);
const item = Buffer.from('x.😄.x.😄.x');
const wide = Buffer.from('cdab🙂cd', 'utf16le');
const cat = [Buffer.from('A'), Uint8Array.of(0, 255), Buffer.from('BCD')];
console.log(JSON.stringify({
  overlap: [copied, duplicate.toString()],
  fill: pattern.toString('hex'),
  concat: [Buffer.concat(cat, 8), Buffer.concat(cat, 3), Buffer.concat(cat), Buffer.concat([], 4)],
  find: [item.indexOf('😄'), item.indexOf('😄', 3), item.lastIndexOf('x', -2),
    item.indexOf(Buffer.from('A')), item.indexOf(0x178), item.includes(Uint8Array.of(46)),
    item.lastIndexOf(''), item.indexOf('', 100), item.indexOf('', -100), item.indexOf('x', -3),
    wide.indexOf('ab', 3, 'ucs2'), wide.lastIndexOf('cd', 'utf16le')],
  compare: [copy.compare(a), Buffer.compare(a, copy), part.equals(Uint8Array.of(7, 19)),
    item.compare(Buffer.from('x'), 0, 1, 7, 8), a.compare(view, 1, 5)],
  inspect: a.inspect(), swaps: [16, 32, 64].map(width =>
    Buffer.from('0123456789abcdef', 'hex')['swap' + width]().toString('hex')),
}));

const variable = new ArrayBuffer(10, { maxByteLength: 20 });
const tracking = Buffer.from(variable, 1);
const fixed = Buffer.from(variable, 1, 9);
const sizes = [];
for (const length of [10, 15, 5, 10]) {
  variable.resize(length);
  sizes.push([tracking.byteLength, fixed.byteLength]);
}
console.log(JSON.stringify(sizes));

// The first offset depends on the allocator's base address. Observe
// alignment, backing extent and neighboring allocation spacing instead.
const pools = new Map();
for (let i = 0; i < 64; ++i) {
  const block = Buffer.allocUnsafe(8129);
  if (!pools.has(block.buffer)) pools.set(block.buffer, []);
  pools.get(block.buffer).push(block.byteOffset);
}
const fresh = [...pools.entries()].slice(1);
console.log(JSON.stringify([
  Buffer.poolSize, fresh.length > 1,
  fresh.every(([ab, offsets]) => ab.byteLength === Buffer.poolSize + 64 &&
    offsets[0] < 64 && offsets.every((offset, i) => offset % 8 === 0 &&
      (!i || offset - offsets[i - 1] === 8136))),
]));
