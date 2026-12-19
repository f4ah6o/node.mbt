'use strict'
// All key material is ephemeral. Compare API metadata and verification
// outcomes without writing keys, JWK values, or MACs to the transcript.
const crypto = require('node:crypto')
const { KeyObject, subtle } = crypto
const { isDeepStrictEqual } = require('node:util')
const spec = { name: 'HMAC', hash: 'SHA-256', length: 256 }
const message = Buffer.from('認証チェック')

async function test() {
  const aes = crypto.generateKeySync('aes', { length: 256 })
  const hmac = await new Promise((resolve, reject) => {
    crypto.generateKey('hmac', { length: 263 }, (err, key) => err ? reject(err) : resolve(key))
  })
  console.log('node', aes.type, aes.symmetricKeySize, hmac.type, hmac.symmetricKeySize)
  const key = await subtle.generateKey(spec, true, ['verify', 'sign'])
  const object = KeyObject.from(key)
  console.log('web', key instanceof CryptoKey, key.type, key.extractable, JSON.stringify(key.algorithm),
    key.usages.join(','), Object.prototype.toString.call(key), Object.keys(key).length,
    object instanceof KeyObject, object !== KeyObject.from(key), object.equals(KeyObject.from(key)))
  const raw = await subtle.exportKey('raw', key)
  const jwk = await subtle.exportKey('jwk', key)
  const copy = await subtle.importKey('raw', raw, spec, true, ['sign'])
  const verify = await subtle.importKey('jwk', jwk, spec, false, ['verify'])
  const repeated = await subtle.importKey('raw', raw, spec, false, ['verify'])
  const other = await subtle.generateKey(spec, false, ['verify'])
  new Uint8Array(raw).fill(0)
  const converted = object.toCryptoKey(spec, true, ['sign', 'verify'])
  console.log('format', raw.byteLength, jwk.kty, jwk.alg, jwk.ext, jwk.key_ops.join(','),
    object.equals(KeyObject.from(copy)), object.equals(KeyObject.from(converted)))
  console.log('equal', isDeepStrictEqual(key, converted), isDeepStrictEqual(key, copy),
    isDeepStrictEqual(verify, repeated), isDeepStrictEqual(verify, other), isDeepStrictEqual(copy, verify))
  const tag = await subtle.sign('HMAC', copy, message)
  const actual = crypto.createHmac('sha256', object).update(message).digest()
  const ok = await subtle.verify('HMAC', verify, tag, message)
  const changed = await subtle.verify('HMAC', verify, tag, Buffer.from('別の文書'))
  const valid = crypto.timingSafeEqual(actual, tag)
  if (!ok || changed || !valid) throw new Error('HMAC API mismatch')
  console.log('verify', tag.byteLength, ok, changed, valid, await subtle.verify('HMAC', key, actual, message))
  for (const hash of ['SHA-256', 'SHA-384', 'SHA-512']) {
    const generated = await subtle.generateKey({ name: 'hmac', hash }, false, ['sign', 'verify'])
    const mac = await subtle.sign('hmac', generated, message)
    console.log('default', hash, generated.algorithm.length, mac.byteLength,
      await subtle.verify('hmac', generated, mac, message))
  }
  for (const call of [
    () => crypto.generateKeySync('aes', { length: 129 }),
    () => crypto.generateKeySync('hmac', { length: '256' }),
    () => subtle.exportKey('raw', verify),
    () => subtle.verify(spec, copy, tag, message),
    () => subtle.generateKey(spec, true, ['encrypt']),
    () => subtle.generateKey(spec, false, []),
    () => subtle.generateKey({ name: 'HMAC', hash: 'unknown' }, true, ['verify']),
    () => subtle.importKey('raw', Buffer.alloc(0), spec, true, ['verify']),
    () => subtle.importKey('jwk', { ...jwk, ext: false }, spec, true, ['verify']),
  ]) {
    let failed = false
    try { await call() } catch (err) { failed = true; console.log('rejected', err.name, err.code) }
    if (!failed) throw new Error('unexpected key operation accepted')
  }
}
let completed = false
test().then(() => { completed = true }, err => { console.error(err.name, err.code); process.exitCode = 1 })
process.on('exit', () => { if (!completed) process.exitCode = 1 })
