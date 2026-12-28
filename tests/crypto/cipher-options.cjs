'use strict';

const { createCipheriv, createDecipheriv, getCipherInfo, webcrypto } = require('node:crypto');
const assert = require('node:assert/strict');

const warnings = [];
process.on('warning', ({name, code, message}) => {
  warnings.push(code);
  console.log(name, code, message);
});
const material = Buffer.alloc(16, 31);
const nonce = Buffer.alloc(12, 17);
for (const name of ['AES128', 'aes-128-gcm', 'aes-128-ccm', 'aes-128-ocb', 'unknown']) {
  for (const ivLength of [0, 6, 12, 14, 16]) {
    console.log(name, ivLength, JSON.stringify(getCipherInfo(name, { ivLength })));
  }
}
for (const [name, value] of [['authTagLength', 1.5], ['ctsMode', true], ['ctsMode', 'CS4'],
  ['xtsStandard', 'GB'], ['authTagLength', 3]]) {
  const reads = [];
  const options = new Proxy({ [name]: value }, {
    get(target, key) { reads.push(String(key)); return target[key]; },
  });
  let error;
  try { createCipheriv('aes-128-gcm', material, nonce, options); }
  catch (e) { error = e; }
  assert(error);
  console.log(name, reads.join(' '), error.name, error.code, error.message);
}

async function exercise() {
  const key = await webcrypto.subtle.importKey('raw', material, 'AES-GCM', true, ['encrypt', 'decrypt']);
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const message = Buffer.from('cipher and Web Crypto interoperability');
  const encrypted = Buffer.concat([cipher.update(message), cipher.final()]);
  const tag = cipher.getAuthTag();
  const fromLegacy = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key,
    Buffer.concat([encrypted, tag]));
  assert.deepEqual(Buffer.from(fromLegacy), message);
  const otherIV = Buffer.alloc(12, 43);
  const fromWeb = Buffer.from(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: otherIV }, key, message));
  const decipher = createDecipheriv('aes-128-gcm', key, otherIV);
  decipher.setAuthTag(fromWeb.subarray(-16));
  assert.deepEqual(Buffer.concat([decipher.update(fromWeb.subarray(0, -16)), decipher.final()]), message);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(warnings, ['DEP0203']);
  console.log('interop', fromWeb.length, encrypted.length, tag.length);
}
exercise().catch(error => { console.error(error); process.exitCode = 1; });
