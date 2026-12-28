'use strict';

const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const assert = require('node:assert/strict');

// Fixed test material makes the two independent CLI runs comparable.
const data = (length, start) => Buffer.from(Array.from({ length }, (_, i) => start + i));
const key = data(16, 3);
const iv = data(12, 32);
const message = data(35, 51);
const header = new DataView(message.buffer, message.byteOffset + 1, 3);

function failure(fn) {
  try { fn(); } catch (error) {
    console.log(error.name, error.code, error.message);
    return;
  }
  assert.fail('operation unexpectedly succeeded');
}

for (const name of ['aes-128-gcm', 'aes-128-ccm', 'aes-128-ocb', 'chacha20-poly1305']) {
  const secret = crypto.createSecretKey(name === 'chacha20-poly1305' ? data(32, 12) : key);
  const options = { authTagLength: 12 };
  const cipher = crypto.Cipheriv(name, secret, iv, options);
  assert(cipher instanceof Transform);
  failure(() => cipher.getAuthTag());
  assert.equal(cipher.setAAD(header, { plaintextLength: message.length }), cipher);
  const encrypted = Buffer.concat([cipher.update(message), cipher.final()]);
  const tag = cipher.getAuthTag();
  console.log(name, encrypted.toString('hex'), tag.toString('hex'));
  cipher.getAuthTag().fill(0);
  assert.deepEqual(cipher.getAuthTag(), tag);
  failure(() => cipher.final());
  failure(() => cipher.update('late'));
  for (const valid of [true, false]) {
    const decipher = new crypto.Decipheriv(name, secret, iv, options);
    const copy = Buffer.from(tag);
    if (!valid) copy[1] ^= 1;
    failure(() => decipher.setAuthTag(copy.subarray(1)));
    assert.equal(decipher.setAuthTag(copy), decipher);
    copy.fill(0);
    failure(() => decipher.setAuthTag(tag));
    decipher.setAAD(header, { plaintextLength: encrypted.length });
    const prefix = decipher.update(encrypted);
    if (valid) {
      const decoded = Buffer.concat([prefix, decipher.final()]);
      assert.deepEqual(decoded, message);
    } else {
      failure(() => decipher.final());
    }
  }
}

const ccm = ['aes-128-ccm', key, iv, { authTagLength: 10 }];
const sender = crypto.createCipheriv(...ccm);
assert.equal(sender.final().length, 0);
for (const input of [undefined, Buffer.alloc(0)]) {
  const receiver = crypto.createDecipheriv(...ccm).setAuthTag(sender.getAuthTag());
  if (input === undefined) failure(() => receiver.final());
  else {
    assert.equal(receiver.update(input).length, 0);
    failure(() => receiver.update(input));
    assert.equal(receiver.final().length, 0);
  }
}
failure(() => crypto.createCipheriv('aes-128-ccm', key, data(13, 2), { authTagLength: 12 })
  .setAAD(header, { plaintextLength: 65536 }));
failure(() => crypto.createCipheriv('unknown', key, iv));
const incomplete = crypto.createCipheriv('aes-128-cbc', key, data(16, 1));
incomplete.setAutoPadding(false).update(message);
failure(() => incomplete.final());
