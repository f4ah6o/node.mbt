'use strict';

const ab = new ArrayBuffer(12);
const words = new Uint16Array(ab, 2, 2);
words.set([0x1234, 0xff]);
const original = {
  bytes: Buffer.from(ab, 1, 7), words, ab, view: new DataView(ab, 2, 4),
  time: new Date(42), pattern: /x/g, amount: 123n, sparse: [, 42, ,],
};
original.self = original;
original.map = new Map([[words, new Set([words, original])]]);
Object.defineProperty(original, '__proto__', { value: 'field', enumerable: true });
const copy = structuredClone(original, { transfer: [ab] });
copy.words[1] = 42;
console.log(JSON.stringify({
  source: [ab.byteLength, words.length, original.bytes.length],
  types: [copy.bytes.constructor.name, Buffer.isBuffer(copy.bytes), copy.view instanceof DataView],
  sharedViews: [copy.ab === copy.bytes.buffer, copy.words.buffer === copy.ab,
    copy.view.getUint16(0, true), copy.bytes.byteOffset, copy.words.byteOffset, [...copy.bytes]],
  graph: [copy.self === copy, copy.map.get(copy.words).has(copy), copy.map.get(copy.words).has(copy.words)],
  fields: [Object.hasOwn(copy, '__proto__'), copy.__proto__, copy.time.getTime(), copy.pattern.toString(),
    String(copy.amount), copy.sparse.length, Object.keys(copy.sparse)],
}));

const sab = new SharedArrayBuffer(4);
const twin = structuredClone({ sab, u8: new Uint8Array(sab) });
twin.u8[1] = 0x71;
console.log(JSON.stringify([twin.sab !== sab, twin.u8.buffer === twin.sab, new Uint8Array(sab)[1]]));
const kept = new ArrayBuffer(4);
const pooled = Buffer.from('x');
for (const test of [
  () => structuredClone(1, { transfer: [kept, kept] }),
  () => structuredClone([kept, () => {}], { transfer: [kept] }),
  () => structuredClone([kept, Symbol('s')], { transfer: [kept] }),
  () => structuredClone(pooled, { transfer: [pooled.buffer] }),
  () => structuredClone(ab),
]) {
  try { test(); console.log('no error'); }
  catch (e) { console.log(JSON.stringify([e.name, e.code, kept.byteLength])); }
}

const expandable = new ArrayBuffer(12, { maxByteLength: 32 });
const tracked = new Uint16Array(expandable, 2);
const frozen = new Uint16Array(expandable, 2, 5);
const trackingData = new DataView(expandable, 3);
const variable = structuredClone({ expandable, tracked, frozen, trackingData });
variable.expandable.resize(24);
console.log(JSON.stringify([variable.expandable.resizable, variable.tracked.length,
  variable.frozen.length, variable.trackingData.byteLength, tracked.length]));
