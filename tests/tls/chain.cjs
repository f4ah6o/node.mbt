// Test trust construction independently of TCP scheduling. Only the leaf and
// intermediate travel on the wire. The client trusts the test root exclusively.
'use strict'
const tls = require('node:tls')
const { X509Certificate } = require('node:crypto')
const read = require('node:fs').readFileSync
const [left, right] = require('../http2/duplex.cjs')()
const mode = process.argv[2]
const observeMismatch = process.argv[3] === 'observe'
const root = new X509Certificate(read('ca.pem'))
const leaf = read('server.pem')
const cert = mode === 'complete' ? Buffer.concat([leaf, read('intermediate.pem')]) : leaf
const server = new tls.TLSSocket(left, {
  isServer: true,
  secureContext: tls.createSecureContext({ cert, key: read('server.key') }),
})
const identity = mode === 'ip-mismatch' ? { host: '::1' }
  : { servername: mode === 'dns-mismatch' ? 'other.test.' : 'localhost' }
let peer, failed, done = false, checked = 0, bytes = 0
// The DNS and IP cases exercise the built-in identity checker. The chain
// cases observe when the additional application check is called.
if (!mode.endsWith('-mismatch') || observeMismatch) {
  identity.checkServerIdentity = function (host, chain) {
    checked++
    const issuer = chain.issuerCertificate
    console.log('verify', host, chain.subject.CN, issuer?.subject.CN, issuer?.issuerCertificate?.subject.CN)
    const err = tls.checkServerIdentity(host, chain)
    if (err || mode !== 'application') return err
    // The certificate is trusted and matches the host. An additional
    // application policy may still reject it before secureConnect.
    console.log('context', this.servername === host, Buffer.isBuffer(this.ca), client.authorized)
    return Object.assign(new Error('application policy'), { code: 'ERR_APP_POLICY' })
  }
}
const client = tls.connect({ socket: right, ...identity, ca: read('ca.pem') })
server.on('error', err => { if (mode === 'complete') throw err })
server.on('data', chunk => {
  bytes += chunk.length
  server.write(chunk)
})
client.on('secureConnect', () => {
  if (mode !== 'complete' || !client.authorized) throw new Error('incorrect chain verification')
  peer = client.getPeerX509Certificate()
  const self = server.getX509Certificate()
  console.log('identity', peer.subject, peer.raw.equals(self.raw), peer.issuerCertificate?.subject)
  client.write('ok')
})
client.on('data', chunk => {
  if (chunk.toString() !== 'ok') throw new Error('invalid application data')
  client.destroy()
})
client.on('error', err => { failed = err })
client.on('close', () => {
  server.destroy()
  if (mode === 'complete') {
    if (failed || !peer || checked !== 1 || bytes !== 2) throw new Error('incomplete round trip')
    // The certificate must outlive its SSL connection, including the issuer.
    const issuer = peer.issuerCertificate
    if (!peer.verify(issuer.publicKey) || !issuer.verify(root.publicKey)) throw new Error('broken issuer chain')
    console.log('after close', peer.checkIssued(issuer), issuer.checkIssued(root), issuer.issuerCertificate?.subject)
    // v8 snapshots the certificate, not the mutable public .raw buffer.
    const { serialize, deserialize } = require('node:v8')
    const original = Buffer.from(peer.raw)
    peer.raw.fill(0)
    const copy = deserialize(serialize(peer))
    const signer = copy.issuerCertificate
    if (!(copy instanceof X509Certificate) || !copy.raw.equals(original) || !copy.checkIssued(signer) ||
        !copy.verify(signer.publicKey) || !signer.verify(root.publicKey)) throw new Error('incomplete certificate copy')
    console.log('copied', copy.subject, signer.subject, signer.issuerCertificate?.subject)
  } else {
    if (client.authorized || !failed || bytes) {
      throw new Error('verification failure ignored')
    }
    if (mode === 'application') {
      if (checked !== 1 || failed.code !== 'ERR_APP_POLICY' || client.authorizationError !== failed.code) {
        throw new Error('unexpected policy result')
      }
    } else if (!observeMismatch && checked) throw new Error('unverified chain reached application check')
    if (mode.endsWith('-mismatch')) {
      if (failed.code !== 'ERR_TLS_CERT_ALTNAME_INVALID' || !failed.cert?.raw) throw new Error('missing peer identity')
      console.log('error', failed.host, failed.reason, failed.message, failed.cert.subject.CN,
        failed.cert.issuerCertificate?.subject.CN, client.authorizationError)
    }
    console.log('rejected', failed.code, checked, bytes)
  }
  done = true
})
process.on('exit', () => { if (!done) process.exitCode = 1 })
