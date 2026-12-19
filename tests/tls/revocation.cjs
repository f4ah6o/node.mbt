'use strict'
// A fresh private CA issues both identities and the three signed test CRLs.
// No external trust source, OCSP network access or session reuse is involved.
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const [a, b] = require('../http2/duplex.cjs')()
const revoked = process.argv[2]
const version = process.argv[3]
const settings = { minVersion: version, maxVersion: version, ca: read('ca.pem') }
let malformed
try { tls.createSecureContext({ ...settings, crl: 'not a CRL' }) }
catch (err) { malformed = err.code }
if (!malformed) throw new Error('invalid CRL accepted')
const server = tls.createServer({
  ...settings, key: read('server.key'), cert: read('server.pem'), requestCert: true,
  crl: [read(revoked === 'client' ? 'client.crl' : 'clean.crl')],
})
let verifiedServer = false, verifiedClient = false, serverBytes = 0, done = false
let active
server.on('secureConnection', peer => {
  active = peer
  if (!peer.authorized || revoked === 'client') throw new Error('client verification did not run')
  verifiedClient = true
  peer.on('error', err => { if (revoked === 'clean') throw err })
  peer.on('data', data => {
    if (revoked !== 'clean') throw new Error('revoked connection transferred application data')
    serverBytes += data.length
    peer.write(data)
  })
})
server.emit('connection', a)
const client = tls.connect({
  ...settings, socket: b, servername: 'localhost', key: read('client.key'), cert: read('client.pem'),
  crl: read(revoked === 'server' ? 'server.crl' : 'clean.crl'),
})
function complete(verifier, code) {
  if (done) return
  if (revoked !== 'clean' && (code !== 'CERT_REVOKED' || serverBytes)) {
    throw new Error('expected CERT_REVOKED, received ' + code)
  }
  done = true
  console.log(version, revoked, verifier, code, serverBytes, malformed)
  client.destroy()
  active?.destroy()
  a.destroy()
  b.destroy()
}
server.on('tlsClientError', (err, socket) => {
  if (revoked === 'client') {
    console.log('rejected peer', err.code, err.message, socket.authorized)
    complete('server', socket.authorizationError)
  }
  else if (revoked === 'clean') throw err
})
client.on('error', err => {
  if (revoked === 'server') complete('client', err.code)
  else if (revoked === 'clean') throw err
})
client.on('secureConnect', () => {
  if (!client.authorized || revoked === 'server') throw new Error('server verification did not run')
  verifiedServer = true
  if (revoked === 'clean') client.write('echo')
})
client.on('data', data => {
  if (!verifiedClient || !verifiedServer || data.toString() !== 'echo' || serverBytes !== 4) {
    throw new Error('invalid authenticated echo')
  }
  complete('both', 'accepted')
})
process.on('exit', () => { if (!done) process.exitCode = 1 })
