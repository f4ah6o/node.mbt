'use strict';
// The TLS runner supplies two freshly generated identities in a temporary
// directory. Only types, boolean comparisons and error codes are reported.
const { createPrivateKey, createPublicKey, X509Certificate, KeyObject, scryptSync } = require('node:crypto');
const { readFileSync } = require('node:fs');
const source = readFileSync('server.key');
const cert = new X509Certificate(readFileSync('server.pem'));
const server = createPrivateKey(source);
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
const passphrase = Buffer.from([12, 38, 0, 74, 255]);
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
      if (encrypted) {
        try { createPrivateKey({ key, type, format, passphrase: Buffer.from('wrong password') });
          console.log('wrong-password accepted'); }
        catch (error) { console.log('wrong-password', error.constructor.name, error.code); }
      }
      if (Buffer.isBuffer(key)) key.fill(0);
    }
  }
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
