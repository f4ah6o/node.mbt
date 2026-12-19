'use strict'
// Report only metadata and boolean comparisons. No exported bytes or keyed
// digests are part of the evidence.
const crypto = require('node:crypto')
const { createSecretKey, KeyObject, X509Certificate } = crypto
const read = require('node:fs').readFileSync
const source = Buffer.alloc(17, 42)
const key = createSecretKey(source)
const same = createSecretKey(new DataView(source.buffer, source.byteOffset, source.length))
const different = createSecretKey(Buffer.alloc(source.length))
source.fill(0)
const short = createSecretKey(new Uint8Array(2))
const empty = createSecretKey(Buffer.alloc(0))
const pub = new X509Certificate(read('server.pem')).publicKey
console.log('type', key instanceof KeyObject, Object.prototype.toString.call(key),
  key.constructor.name, key.type, key.symmetricKeySize, key.asymmetricKeyType,
  Object.keys(key).length, JSON.stringify(key) === '{}')
console.log('equality', KeyObject.prototype.equals.call(key, same), key.equals(different),
  key.equals(short), key.equals(pub), pub.equals(key), empty.equals(createSecretKey(new ArrayBuffer(0))))
const exported = key.export()
const jwk = key.export({ format: 'jwk' })
console.log('export', Buffer.isBuffer(exported), key.equals(createSecretKey(exported)),
  jwk.kty === 'oct', key.equals(createSecretKey(Buffer.from(jwk.k, 'base64url'))))
exported.fill(0)
console.log('copies', key.equals(same), key.export({ format: 'buffer' }).equals(Buffer.alloc(17, 42)),
  createSecretKey('2a'.repeat(17), 'hex').equals(key))
const tag = secret => crypto.createHmac('sha256', secret).update('message').digest()
console.log('HMAC', crypto.timingSafeEqual(tag(key), tag(same)),
  crypto.timingSafeEqual(tag(key), tag(Buffer.alloc(17, 42))), crypto.timingSafeEqual(tag(key), tag(different)))
for (const operation of [
  () => createSecretKey(null),
  () => createSecretKey([1, 2]),
  () => createSecretKey(key),
  () => key.export(null),
  () => key.export({ format: 'pem' }),
  () => key.equals(null),
  () => KeyObject.from(key),
  () => crypto.createHmac('sha256', pub),
]) {
  try { operation(); console.log('unexpected acceptance') }
  catch (err) { console.log('invalid', err.name, err.code) }
}
