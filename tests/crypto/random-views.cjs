'use strict';

const crypto = require('node:crypto');

function shadow(value) {
  for (const name of ['byteOffset', 'byteLength', 'length', 'buffer', 'BYTES_PER_ELEMENT', Symbol.toStringTag])
    Object.defineProperty(value, name, { get() { throw Error('unexpected property ' + String(name)); } });
}

async function main() {
  for (const Backing of [ArrayBuffer, SharedArrayBuffer]) {
    for (const Type of [Uint8Array, Uint16Array, Uint32Array, BigInt64Array, Float32Array, DataView]) {
      for (const async of [true, false]) {
        const width = Type.BYTES_PER_ELEMENT || 1;
        const backing = new Backing(128);
        const all = new Uint8Array(backing);
        const view = new Type(backing, 16, 96 / width);
        shadow(view);
        shadow(backing);
        const result = async ? await new Promise((resolve, reject) =>
          crypto.randomFill(view, 16 / width, 64 / width, (err, value) => err ? reject(err) : resolve(value)))
          : crypto.randomFillSync(view, 16 / width, 64 / width);
        // Compare the observable range and identity, never the random bytes.
        console.log(Backing.name, Type.name, async, result === view,
          all.subarray(0, 32).every(byte => byte === 0),
          all.subarray(32, 96).some(byte => byte !== 0),
          all.subarray(96).every(byte => byte === 0));
      }
    }
  }
  const small = new Uint8Array(32);
  const large = new Uint8Array(65537);
  Object.defineProperty(small, 'byteLength', {value: 100000});
  Object.defineProperty(large, 'byteLength', {value: 1});
  for (const call of [
    () => crypto.getRandomValues(small) === small,
    () => crypto.webcrypto.getRandomValues(large),
    () => crypto.getRandomValues(new DataView(new ArrayBuffer(8))),
    () => crypto.getRandomValues(new Uint8Array(new SharedArrayBuffer(8))),
    () => crypto.getRandomValues(new Uint8Array(new ArrayBuffer(8, {maxByteLength: 16}))),
    () => crypto.webcrypto.getRandomValues(),
    () => crypto.webcrypto.getRandomValues.call({}, small),
    () => crypto.getRandomValues(),
  ]) {
    try { console.log('return', typeof call()); }
    catch (e) { console.log('throw', e.name, e.code, e.message, e instanceof QuotaExceededError); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
