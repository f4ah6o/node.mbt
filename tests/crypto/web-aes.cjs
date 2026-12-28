'use strict';

const { subtle } = require('node:crypto');
const hooks = require('node:async_hooks');
const bytes = (n, offset = 0) => Uint8Array.from({ length:n }, (_, i) => (i + offset) & 255);
const warnings = [];
process.on('warning', warning => warnings.push([warning.name, warning.message]));

async function observe(label, result) {
  try {
    const value = await result;
    console.log(label, value instanceof ArrayBuffer ? Buffer.from(value).toString('hex') : value);
  } catch (err) { console.log(label, err.constructor.name, err.name, err.code, err.message); }
}

(async () => {
  const trace = [];
  const hook = hooks.createHook({ init(id, type, trigger, resource) {
    if (type === 'CIPHERREQUEST')
      trace.push([type, resource.constructor.name, trigger === hooks.executionAsyncId()]);
  } }).enable();
  try {
    for (const name of ['AES-CTR', 'AES-CBC', 'AES-GCM', 'AES-OCB']) {
      const format = name === 'AES-OCB' ? 'raw-secret' : 'raw';
      const key = await subtle.importKey(format, bytes(20).subarray(2, 18), name, false,
        ['encrypt', 'decrypt']);
      const algorithm = name === 'AES-CTR' ? { name, counter:bytes(16), length:64 } :
        { name, iv:bytes(name === 'AES-CBC' ? 16 : 12), additionalData:bytes(7) };
      for (const size of [0, 15, 16, 33]) {
        const input = bytes(size, 33);
        const p = subtle.encrypt(algorithm, key, input);
        input.fill(0);
        const encrypted = await p;
        const result = await subtle.decrypt(algorithm, key, encrypted);
        console.log('roundtrip', name, size, Buffer.from(encrypted).toString('hex'),
          Buffer.from(result).equals(bytes(size, 33)));
      }
      if (name === 'AES-CTR') {
        for (const length of [0, 1, 2, 7, 8, 9, 64, 127, 128, 129, 256]) {
          const counter = new Uint8Array(16).fill(255);
          await observe('length ' + length, subtle.encrypt({ name, counter, length }, key, bytes(41)));
        }
      } else if (name !== 'AES-CBC') {
        for (const tagLength of [32, 64, 80, 96, 128, 129])
          await observe('tag ' + tagLength, subtle.encrypt({ ...algorithm, tagLength }, key, bytes(31)));
        await observe('truncated', subtle.decrypt(algorithm, key, bytes(8)));
      }
      // Authentication and padding failures must never return plaintext.
      const sealed = new Uint8Array(await subtle.encrypt(algorithm, key, bytes(31)));
      if (name === 'AES-GCM' || name === 'AES-OCB') {
        for (const [label, offset] of [['ciphertext', 0], ['tag', sealed.length - 1]]) {
          const modified = sealed.slice();
          modified[offset] ^= 1;
          await observe('tampered ' + name + ' ' + label, subtle.decrypt(algorithm, key, modified));
        }
        await observe('tampered ' + name + ' aad', subtle.decrypt({ ...algorithm, additionalData:bytes(8) }, key, sealed));
      } else if (name === 'AES-CBC') {
        await observe('invalid CBC length', subtle.decrypt(algorithm, key, sealed.subarray(0, -1)));
      }
      await observe('nonextractable ' + name, subtle.exportKey(format, key));
      const denied = await subtle.importKey(format, bytes(16), name, false, ['decrypt']);
      denied.usages.push('encrypt');
      await observe('permission', subtle.encrypt(algorithm, denied, bytes(3)));
    }
  } finally { hook.disable(); }
  console.log('jobs', JSON.stringify(trace));
  const kw = await subtle.importKey('raw', bytes(24), 'AES-KW', false, ['wrapKey', 'unwrapKey']);
  const target = await subtle.importKey('raw', bytes(16, 1), 'AES-GCM', true, ['encrypt']);
  for (const format of ['raw', 'raw-secret', 'jwk']) {
    const cipher = await subtle.wrapKey(format, target, kw, 'AES-KW');
    const copy = await subtle.unwrapKey(format, cipher, kw, 'AES-KW', 'AES-GCM', true, ['encrypt']);
    const same = Buffer.from(await subtle.exportKey('raw', copy)).equals(bytes(16, 1));
    console.log('wrap', format, cipher.byteLength, same);
    const damaged = new Uint8Array(cipher.slice(0)); damaged[0] ^= 1;
    await observe('tampered wrap ' + format, subtle.unwrapKey(format, damaged, kw, 'AES-KW', 'AES-GCM', true, ['encrypt']));
  }
  console.log('warnings', JSON.stringify(warnings));
})().catch(error => { console.error(error); process.exitCode = 1; });
