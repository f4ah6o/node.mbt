'use strict';

const crypto = require('node:crypto');
console.log(JSON.stringify([process.versions.openssl, process.versions.uv]));
const hashes = crypto.getHashes();
console.log(JSON.stringify(hashes));
hashes.length = 0;
console.log(crypto.getHashes().length);
for (const name of ['sha256', 'sha-256', 'RSA-SHA256', 'sha256WithRSAEncryption',
  'sha512-256', 'SHA3-256', 'blake2b512', 'ripemd160', 'sm3',
  'keccak-224', 'keccak-256', 'keccak-384', 'keccak-512',
  'sha-256/192', 'sha2-256/192', 'sha256-192']) {
  const data = new DataView(Uint8Array.of(0, 2, 4, 6, 8).buffer, 1, 3);
  for (const operation of [
    () => crypto.createHash(name).update(data).digest('hex'),
    () => crypto.createHmac(name, 'fixture').update(data).digest('hex'),
  ]) {
    try { console.log(name, operation()); }
    catch (error) { console.log(name, error.name, error.code); }
  }
}
