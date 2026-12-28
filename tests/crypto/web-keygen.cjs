'use strict';

// All generated key material stays within the operation. Compare shapes,
// SPKI/PKCS8 round trips, object identities and hook ordering only.
const { subtle, createPrivateKey, createPublicKey, KeyObject } = require('node:crypto');
const hooks = require('node:async_hooks');

(async () => {
  const trace = [];
  const hook = hooks.createHook({ init(id, type, trigger, resource) {
    if (type === 'KEYPAIRGENREQUEST' || type === 'KEYGENREQUEST')
      trace.push([type, resource.constructor.name, trigger === hooks.executionAsyncId()]);
  } }).enable();
  try {
    for (const [name, usages] of [
      ['ECDH', ['deriveBits','deriveKey']], ['ECDSA', ['verify','sign']],
      ['RSA-PSS', ['sign','verify']], ['RSA-OAEP', ['encrypt','decrypt']],
      ['Ed25519', ['sign','verify']], ['X25519', ['deriveBits']],
      ['AES-GCM', ['decrypt','encrypt']], ['AES-KW', ['wrapKey','unwrapKey']],
    ]) {
      const options = { name, namedCurve:'P-256', length:128,
        hash:'SHA-256', modulusLength:2048, publicExponent:Uint8Array.of(1, 0, 1) };
      const generated = await subtle.generateKey(options, true, usages);
      const keys = generated.privateKey ? [generated.privateKey, generated.publicKey] : [generated];
      for (const key of keys) {
        const [a,b] = structuredClone([key,key]);
        console.log(name, key.type, key.extractable, key.usages.join(','),
          a !== key, a === b, a instanceof CryptoKey, a.algorithm !== key.algorithm,
          JSON.stringify(a.algorithm) === JSON.stringify(key.algorithm),
          KeyObject.from(a).equals(KeyObject.from(key)));
      }
      if (generated.privateKey) {
        const encoded = await subtle.exportKey('pkcs8', generated.privateKey);
        const privateKey = createPrivateKey({ key: Buffer.from(encoded), format:'der', type:'pkcs8' });
        new Uint8Array(encoded).fill(0);
        const expected = Buffer.from(await subtle.exportKey('spki', generated.publicKey));
        const pub = createPublicKey(privateKey);
        console.log('projection', pub.type, expected.equals(pub.export({ type:'spki', format:'der' })));
      }
    }
  } finally { hook.disable(); }
  console.log(JSON.stringify(trace));
  for (const algorithm of [
    {name:'ECDH'}, {name:'ECDH', namedCurve:'P-128'},
    {name:'AES-CBC', length:127}, {name:'RSA-PSS'},
  ]) {
    try { await subtle.generateKey(algorithm, false, ['sign']); console.log('accepted'); }
    catch (e) { console.log(e.constructor.name, e.name, e.code, e.message); }
  }
})().catch(e => { console.error(e.name, e.code); process.exitCode = 1; });
