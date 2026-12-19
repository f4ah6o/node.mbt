// Compare generated facts and relationships only. No key material, raw
// certificates, hashes or varying timestamps enter the differential output.
const { X509Certificate, KeyObject, createHash, createPublicKey } = require('node:crypto')
const read = require('node:fs').readFileSync
const leaf = new X509Certificate(read('server.pem'))
const root = new X509Certificate(read('ca.pem'))
const other = new X509Certificate(read('other-ca.pem'))
const copy = new X509Certificate(leaf.raw)
const legacy = leaf.toLegacyObject()
console.log('subject', leaf.subject, leaf.issuer, leaf.subjectAltName, leaf.version, leaf.serialNumber)
console.log('time', leaf.validFromDate instanceof Date, leaf.validToDate > leaf.validFromDate,
  leaf.validFrom === legacy.valid_from, leaf.validTo === legacy.valid_to)
console.log('extensions', JSON.stringify(leaf.extensions.map(ext => [ext.oid, ext.critical, Buffer.isBuffer(ext.value)])))
console.log('usage', leaf.keyUsage.join(','), leaf.checkIssued(root), leaf.checkIssued(other), root.ca, leaf.ca)
console.log('matches', leaf.checkHost('LOCALHOST'), leaf.checkHost('mismatch.test'),
  leaf.checkIP('127.0.0.1'), leaf.checkIP('::1'), leaf.checkEmail('test@localhost'))
console.log('names', leaf.subjectName.rdns[0][0].value, leaf.issuerName.rdns[0][0].oid,
  Buffer.isBuffer(leaf.subjectName.raw), Buffer.isBuffer(leaf.issuerName.raw))
console.log('signature', leaf.signatureAlgorithm, leaf.signatureAlgorithmOid,
  leaf.signature.algorithm.oid, Buffer.isBuffer(leaf.signature.value), Buffer.isBuffer(leaf.tbs))
console.log('pem', leaf.toJSON() === leaf.toString(), leaf.toString() === copy.toString(),
  leaf.raw.equals(copy.raw), leaf.raw === leaf.raw, legacy.raw.equals(copy.raw))
console.log('legacy', legacy.subject.CN, legacy.issuer.CN, legacy.bits, legacy.nistCurve, legacy.asn1Curve,
  Buffer.isBuffer(legacy.pubkey), legacy.subjectaltname === leaf.subjectAltName)
for (const [field, algorithm] of [['fingerprint','sha1'], ['fingerprint256','sha256'], ['fingerprint512','sha512']]) {
  const hash = createHash(algorithm).update(leaf.raw).digest('hex').toUpperCase().match(/../g).join(':')
  console.log(field, leaf[field] === hash, legacy[field] === hash)
}
const key = leaf.publicKey
console.log('key', key instanceof KeyObject, key.type, key.asymmetricKeyType, key.asymmetricKeyDetails.namedCurve,
  key.equals(copy.publicKey), key.equals(root.publicKey))
const pem = key.export({ type: 'spki', format: 'pem' })
const der = key.export({ type: 'spki', format: 'der' })
console.log('spki', typeof pem, Buffer.isBuffer(der),
  Buffer.from(pem.split('\n').slice(1, -2).join(''), 'base64').equals(der))
const offset = Buffer.concat([Buffer.from([255]), der, Buffer.from([0])])
console.log('import', createPublicKey(pem).equals(key), createPublicKey(leaf.toString()).equals(key),
  createPublicKey({ type: 'spki', format: 'der', key: offset.subarray(1, -1) }).equals(key),
  leaf.verify(createPublicKey(read('ca.pem'))), leaf.verify(createPublicKey(read('other-ca.pem'))))
console.log('verify', leaf.verify(root.publicKey), leaf.verify(other.publicKey), root.verify(root.publicKey))
for (const bad of [
  () => new X509Certificate('bad certificate'),
  () => new X509Certificate({}),
  () => leaf.checkIP('bad'),
  () => leaf.checkHost('bad\0host'),
  () => leaf.checkIssued(null),
  () => leaf.checkPrivateKey(key),
  () => leaf.verify(null),
  () => createPublicKey(key),
  () => createPublicKey('not a key'),
  () => createPublicKey({ key: der, format: 'der' }),
]) {
  try { bad(); console.log('unexpected success') }
  catch (err) { console.log(err.name, err.code) }
}
