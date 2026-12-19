'use strict'
// A fresh private CA issues both identities and the three signed test CRLs.
// No external trust source, OCSP network access or session reuse is involved.
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const [a, b] = require('../http2/duplex.cjs')()
const revoked = process.argv[2]
const version = process.argv[3]
const sni = revoked.startsWith('sni-')
const clean = revoked === 'clean' || revoked === 'sni-clean'
const rejectClient = revoked === 'client' || revoked === 'sni-client'
const missingTrust = revoked === 'sni-default'
const settings = { minVersion: version, maxVersion: version, ca: read('ca.pem') }
let malformed
try { tls.createSecureContext({ ...settings, crl: 'not a CRL' }) }
catch (err) { malformed = err.code }
if (!malformed) throw new Error('invalid CRL accepted')
const server = tls.createServer({
  ...settings, key: read('server.key'), cert: read('server.pem'), requestCert: true,
  crl: [read(rejectClient ? 'client.crl' : 'clean.crl')],
})
if (sni) {
  const selected = { key: read('alternate.key'), cert: read('alternate.pem') }
  if (!missingTrust) {
    selected.ca = read('ca.pem')
    selected.crl = read(rejectClient ? 'client.crl' : 'clean.crl')
  }
  // The SNI context uses its own authorities. Omitting ca must not inherit
  // the private test authority that authenticated a different service.
  server.addContext('*.service.test', selected)
}
let verifiedServer = false, verifiedClient = false, serverBytes = 0, done = false
let active
server.on('secureConnection', peer => {
  active = peer
  if (!peer.authorized || rejectClient || missingTrust) throw new Error('client verification did not run')
  verifiedClient = true
  peer.on('error', err => { if (clean) throw err })
  peer.on('data', data => {
    if (!clean) throw new Error('rejected connection transferred application data')
    serverBytes += data.length
    peer.write(data)
  })
})
server.emit('connection', a)
const client = tls.connect({
  ...settings, socket: b, servername: sni ? 'worker.service.test' : 'localhost',
  key: read('client.key'), cert: read('client.pem'),
  crl: read(revoked === 'server' ? 'server.crl' : 'clean.crl'),
})
function complete(verifier, code) {
  if (done) return
  const expected = missingTrust ? 'SELF_SIGNED_CERT_IN_CHAIN' : 'CERT_REVOKED'
  if (!clean && (code !== expected || serverBytes)) {
    throw new Error('expected ' + expected + ', received ' + code)
  }
  done = true
  console.log(version, revoked, verifier, code, serverBytes, malformed)
  client.destroy()
  active?.destroy()
  a.destroy()
  b.destroy()
}
server.on('tlsClientError', (err, socket) => {
  if (rejectClient || missingTrust) {
    console.log('rejected peer', err.code, err.message, socket.authorized)
    complete('server', socket.authorizationError)
  }
  else if (clean) throw err
})
client.on('error', err => {
  if (revoked === 'server') complete('client', err.code)
  else if (clean) throw err
})
client.on('secureConnect', () => {
  if (!client.authorized || revoked === 'server') throw new Error('server verification did not run')
  verifiedServer = true
  if (clean) client.write('echo')
})
client.on('data', data => {
  if (!verifiedClient || !verifiedServer || data.toString() !== 'echo' || serverBytes !== 4) {
    throw new Error('invalid authenticated echo')
  }
  complete('both', 'accepted')
})
process.on('exit', () => { if (!done) process.exitCode = 1 })
