'use strict';

const crypto = require('node:crypto');
const { once } = require('node:events');
const { PassThrough, Transform } = require('node:stream');
const assert = require('node:assert/strict');

async function collect(cipher, inputs) {
  const chunks = [];
  const events = [];
  const ended = once(cipher, 'end');
  cipher.on('data', value => { chunks.push(value); events.push(value.length); });
  cipher.once('finish', () => events.push('finish'));
  cipher.once('end', () => events.push('end'));
  const source = new PassThrough();
  source.pipe(cipher);
  for (const input of inputs) source.write(input);
  source.end();
  await ended;
  console.log(cipher.constructor.name, events.join(','));
  return Buffer.concat(chunks);
}

async function main() {
  const iv = Buffer.alloc(16, 54);
  const source = Buffer.from('view and string inputs across blocks × 日本語');
  const bytes = new Uint8Array(23).fill(11);
  const key = new DataView(bytes.buffer, 2, 16);
  for (const name of ['aes-128-cbc', 'aes-128-ctr']) {
    const info = crypto.getCipherInfo(name);
    assert.equal(crypto.getCipherInfo(info.nid).name, name);
    assert.equal(crypto.getCipherInfo(name, { keyLength: 17 }), undefined);
    assert.equal(crypto.getCiphers().includes(name), true);
    const cipher = crypto.createCipheriv(name, key, iv);
    assert(cipher instanceof Transform);
    const encrypted = await collect(cipher, [source.subarray(0, 7), source.subarray(7, 19), source.subarray(19)]);
    const output = await collect(crypto.createDecipheriv(name, key, iv),
      [encrypted.subarray(0, 3), encrypted.subarray(3)]);
    assert.deepEqual(output, source);
    for (const [first, second] of [['binary','latin1'], ['ucs-2','utf16le'], ['base64','base64'], ['hex','hex']]) {
      const instance = crypto.createCipheriv(name, key, iv);
      const result = instance.update(source.subarray(0, 21), undefined, first) +
        instance.update(source.subarray(21), undefined, second) + instance.final(second);
      console.log(name, first, JSON.stringify(result));
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
