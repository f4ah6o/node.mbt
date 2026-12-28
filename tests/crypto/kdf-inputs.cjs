'use strict';

const crypto = require('node:crypto');
const {promisify} = require('node:util');
const pbkdf2 = promisify(crypto.pbkdf2);
const hkdf = promisify(crypto.hkdf);
const show = result => [result.constructor.name, Buffer.from(result).toString('hex')];

async function main() {
  console.log('api', crypto.getFips(), crypto.pbkdf2.length, crypto.pbkdf2Sync.length,
    crypto.hkdf.length, crypto.hkdfSync.length);
  const backing = Uint8Array.of(250, 10, 0, 12, 16, 251);
  const shared = new SharedArrayBuffer(backing.length);
  new Uint8Array(shared).set(backing);
  for (const source of ['', '雪\u0000🙂', Buffer.alloc(0), backing.buffer, shared,
    Buffer.from(backing).subarray(1, 4), new DataView(shared, 2, 3),
    new Uint16Array(backing.buffer, 2, 2)]) {
    const pass = [source, source, 3, 21, 'SHA-256'];
    const key = ['sha384', source, source, source, 29];
    console.log(JSON.stringify([
      show(crypto.pbkdf2Sync(...pass)), show(await pbkdf2(...pass)),
      show(crypto.hkdfSync(...key)), show(await hkdf(...key)),
    ]));
  }

  const key = crypto.createSecretKey(backing.subarray(1, 5));
  // The native handle can be used even when JS export isn't available.
  key.export = () => { throw Error('unexpected key export'); };
  for (const length of [1, 19, 32, 41, 127]) {
    const args = ['sha256', key, '', Buffer.alloc(1024, 17), length];
    console.log(JSON.stringify([show(crypto.hkdfSync(...args)), show(await hkdf(...args))]));
  }

  // Mutate every input before the job has a chance to finish on this loop.
  for (const derive of [pbkdf2, hkdf]) {
    const source = Uint8Array.of(6, 5, 4, 3, 2, 1);
    const salt = Uint8Array.of(12, 13, 14);
    const info = Uint8Array.of(19, 20);
    const pending = derive === pbkdf2
      ? derive(source, salt, 37, 28, 'sha256')
      : derive('sha256', source, salt, info, 28);
    source.fill(0);
    salt.fill(0);
    info.fill(0);
    console.log(JSON.stringify(show(await pending)));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
