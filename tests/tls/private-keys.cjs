'use strict';
// The TLS runner supplies two freshly generated identities in a temporary
// directory. Only types, boolean comparisons and error codes are reported.
const { createPrivateKey, createPublicKey, X509Certificate, KeyObject, scryptSync } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const source = readFileSync('server.key');
const cert = new X509Certificate(readFileSync('server.pem'));
const server = createPrivateKey(source);
const passphrase = Buffer.from([12, 38, 0, 74, 255]);
const formats = [['pkcs8', 'pem'], ['pkcs8', 'der'], ['sec1', 'pem']];
// Export once per producer into the runner's fresh private directory.
// Independent random salts/IVs can legitimately yield different OpenSSL
// reasons for a wrong password; compare the exact same bytes instead.
if (process.argv[2] === '--prepare-shared') {
  const producer = process.argv[3];
  assert(['reference', 'native'].includes(producer));
  for (const [type, format] of formats) {
    const key = server.export({type, format, cipher: 'aes-256-cbc', passphrase});
    assert.equal(typeof key === 'string', format === 'pem');
    assert.equal(Buffer.isBuffer(key), format === 'der');
    writeFileSync('private-' + producer + '-' + type + '.' + format, key,
      {mode: 0o600, flag: 'wx'});
    if (Buffer.isBuffer(key)) key.fill(0);
  }
  source.fill(0);
  return;
}
const other = createPrivateKey(readFileSync('client.key'));
const alias = createPrivateKey(new DataView(source.buffer, source.byteOffset, source.length));
const direct = createPublicKey(source);
const fromObject = createPublicKey(server);
source.fill(0);
console.log('metadata', server instanceof KeyObject, server.constructor.name, server.type,
  server.asymmetricKeyType, server.asymmetricKeyDetails.namedCurve,
  server.symmetricKeySize, Object.keys(server).length, JSON.stringify(server) === '{}');
console.log('matching', cert.checkPrivateKey(server), cert.checkPrivateKey(other),
  server.equals(alias), server.equals(other), server.equals(fromObject), fromObject.equals(direct),
  cert.publicKey.equals(fromObject), direct.equals(createPublicKey({key: server})));
for (const type of ['pkcs8', 'sec1']) {
  for (const format of ['pem', 'der']) {
    for (const encrypted of [false, true]) {
      if (encrypted && type === 'sec1' && format === 'der') continue;
      const opts = encrypted ? {cipher: 'aes-256-cbc', passphrase} : {};
      const key = server.export({ type, format, ...opts });
      const imported = createPrivateKey({ key, type, format, ...opts });
      console.log('roundtrip', type, format, encrypted,
        typeof key === 'string', Buffer.isBuffer(key), server.equals(imported), cert.checkPrivateKey(imported),
        direct.equals(createPublicKey(imported)));
      if (Buffer.isBuffer(key)) key.fill(0);
    }
  }
}
// Both runtimes consume each producer's encrypted exports. The negative
// check is still mandatory for every export format and both producers;
// compare the actual error code verbatim, never a list of allowed codes.
for (const producer of ['reference', 'native']) {
  for (const [type, format] of formats) {
    const key = readFileSync('private-' + producer + '-' + type + '.' + format);
    const imported = createPrivateKey({key, type, format, passphrase});
    assert(server.equals(imported) && cert.checkPrivateKey(imported));
    let rejection;
    try { createPrivateKey({key, type, format, passphrase: Buffer.from('wrong password')}); }
    catch (error) { rejection = error; }
    assert(rejection, 'wrong password was accepted');
    assert.equal(rejection.constructor, Error);
    console.log('wrong-password', producer, type, format, rejection.constructor.name, rejection.code);
    if (type === 'pkcs8' && format === 'der') {
      assert.throws(() => createPrivateKey({key, type, format}), {
        name: 'TypeError', code: 'ERR_MISSING_PASSPHRASE',
        message: 'Passphrase required for encrypted key',
      });
      console.log('missing-password', producer, type, format, 'ERR_MISSING_PASSPHRASE');
    }
    key.fill(0);
  }
}
// Synthetic, fixed PBES2 envelopes that decrypt to invalid ASN.1, not
// private keys. The first decoder error must survive the OpenSSL queue.
const prefix = '305d304906092a864886f70d01050d303c301b06092a864886f70d01050c300e0408010203040506070802020800301d060960864801650304012a0410000102030405060708090a0b0c0d0e0f0410';
const malformed = [
  ['1cf595a19b7dc2f687b41479dd4c8c1e', 'ERR_OSSL_ASN1_WRONG_TAG'],
  ['bd729b67cdb35fe58c7d26d76c426335', 'ERR_OSSL_ASN1_FIELD_MISSING'],
  ['08074a7ab1ea89bcdbf25b41fe7d507c', 'ERR_OSSL_ASN1_HEADER_TOO_LONG'],
];
for (const [suffix, code] of malformed) {
  const key = Buffer.from(prefix + suffix, 'hex');
  assert.throws(() => createPrivateKey({key, type: 'pkcs8', format: 'der',
    passphrase: Buffer.from('wrong password')}), {name: 'Error', code});
  console.log('malformed encrypted DER', code);
}
// Explicit empty bytes are not an omitted passphrase.
const encryptedProbe = Buffer.from(prefix + malformed[0][0], 'hex');
assert.throws(() => createPrivateKey({key: encryptedProbe, type: 'pkcs8', format: 'der'}), {
  name: 'TypeError', code: 'ERR_MISSING_PASSPHRASE', message: 'Passphrase required for encrypted key',
});
for (const password of [Buffer.alloc(0), Buffer.from('x')]) {
  assert.throws(() => createPrivateKey({key: encryptedProbe, type: 'pkcs8', format: 'der', passphrase: password}),
    {name: 'Error', code: 'ERR_OSSL_BAD_DECRYPT'});
}
console.log('malformed encrypted DER missing/empty/wrong passphrase distinct');
for (const [hex, code] of [
  ['3103020100', 'ERR_OSSL_ASN1_WRONG_TAG'],
  ['3003020100', 'ERR_OSSL_ASN1_FIELD_MISSING'],
  ['300102', 'ERR_OSSL_ASN1_HEADER_TOO_LONG'],
  ['ff', 'ERR_OSSL_ASN1_NOT_ENOUGH_DATA'],
]) {
  assert.throws(() => createPrivateKey({key: Buffer.from(hex, 'hex'),
    type: 'pkcs8', format: 'der'}), {name: 'Error', code});
  console.log('malformed plain DER', code);
}
const errorOf = f => {
  try { f(); return 'accepted'; } catch (e) { return [e.constructor.name, e.code]; }
};
for (const op of [
  () => createPrivateKey(null), () => createPrivateKey({}),
  () => createPrivateKey(server), () => createPrivateKey('not key data'),
  () => createPrivateKey({key: 'not key data', format: 'der'}),
  () => server.export({ type: 'spki', format: 'der' }),
  () => server.export({ type: 'pkcs1', format: 'pem' }),
  () => cert.checkPrivateKey(direct),
  () => scryptSync('one', 'two', 1, { N: 32, maxmem: 8 }),
]) console.log('error', JSON.stringify(errorOf(op)));
console.log('queue clean', server.equals(createPrivateKey(readFileSync('server.key'))));
