'use strict';

const crypto = require('node:crypto');
const hashes = crypto.getHashes();
console.log(JSON.stringify(hashes));
hashes.length = 0;
console.log(crypto.getHashes().length);
for (const name of ['sha256', 'sha-256', 'RSA-SHA256', 'sha256WithRSAEncryption',
  'sha512-256', 'SHA3-256', 'blake2b512', 'ripemd160', 'sm3']) {
  const data = new DataView(Uint8Array.of(0, 2, 4, 6, 8).buffer, 1, 3);
  for (const operation of [
    () => crypto.createHash(name).update(data).digest('hex'),
    () => crypto.createHmac(name, 'fixture').update(data).digest('hex'),
  ]) {
    try { console.log(name, operation()); }
    catch (error) { console.log(name, error.name, error.code); }
  }
}
