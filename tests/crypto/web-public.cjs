'use strict';

// Compare key identity and SPKI locally. Neither runtime prints key bytes.
const { subtle } = require('node:crypto');
const { types } = require('node:util');

(async () => {
  for (const [name, priv, pub] of [
    ['ECDSA', 'sign', ['verify']], ['ECDH', 'deriveBits', []],
    ['RSA-OAEP', 'decrypt', ['wrapKey', 'encrypt']], ['Ed25519', 'sign', ['verify']],
  ]) {
    const algorithm = { name, namedCurve: 'P-256', hash: 'SHA-256', modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]) };
    const { privateKey, publicKey } = await subtle.generateKey(algorithm, false, [priv]);
    const expected = Buffer.from(await subtle.exportKey('spki', publicKey));
    privateKey.algorithm.name = 'unrelated';
    const projected = await subtle.getPublicKey(privateKey, pub);
    const actual = Buffer.from(await subtle.exportKey('spki', projected));
    console.log(name, SubtleCrypto.supports('getPublicKey', name), projected.type,
      projected.algorithm.name, projected.extractable, projected.usages.join(','),
      projected !== publicKey, actual.equals(expected));
    for (const [key, usage] of [[privateKey, [priv]], [publicKey, []], [privateKey, ['unknown']]]) {
      try { await subtle.getPublicKey(key, usage); console.log('accepted'); }
      catch (error) { console.log(error.name, error.code, error.message); }
    }
  }
  const getter = Object.getOwnPropertyDescriptor(CryptoKey.prototype, 'type').get;
  const receiver = Object.create(CryptoKey.prototype);
  console.log('receiver', receiver instanceof CryptoKey, types.isCryptoKey(receiver));
  try { getter.call(receiver); } catch (error) { console.log(error.name, error.code); }
  for (const op of ['sign', 'generateKey', 'digest', 'exportKey', 'getPublicKey', 'deriveKey']) {
    const fn = subtle[op];
    const promise = fn.call(receiver);
    try { await promise; }
    catch (error) {
      console.log(op, fn.constructor.name, fn.length, promise instanceof Promise, error.name, error.code);
    }
  }
  try { await subtle.digest('\u017fha-256', new Uint8Array()); }
  catch (error) { console.log(error.name, error.code); }
})().catch(error => { console.error(error.name, error.code); process.exitCode = 1; });
