'use strict'
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const [left, right] = require('../http2/duplex.cjs')()
const version = process.argv[2]
const protocol = { minVersion: version, maxVersion: version, ca: read('ca.pem') }
const passphrase = read('identity.pass')
const context = tls.createSecureContext({
  ...protocol, pfx: read('server.p12'), passphrase: passphrase.toString(),
})
const server = new tls.TLSSocket(left, { secureContext: context, isServer: true, requestCert: true })
const client = tls.connect({
  ...protocol, socket: right, servername: 'localhost', pfx: [{ buf: read('client.p12'), passphrase }],
})
if (!passphrase.equals(read('identity.pass'))) throw new Error('input modified')
passphrase.fill(0)
let complete = false
client.once('secureConnect', () => {
  const leaf = client.getPeerX509Certificate()
  const signer = leaf.issuerCertificate
  if (!client.authorized || leaf.subject !== 'CN=localhost' || !signer ||
      !leaf.verify(signer.publicKey) || signer.subject !== 'CN=node-mbt-test-intermediate') {
    throw new Error('missing PKCS#12 certificate chain')
  }
  client.write('ready')
})
server.on('data', chunk => {
  const clientCert = server.getPeerX509Certificate()
  if (clientCert.subject !== 'CN=node-mbt-client' || chunk.toString() !== 'ready') {
    throw new Error('unexpected client identity or body')
  }
  server.end('accepted')
})
let answer = ''
client.on('data', chunk => { answer += chunk.toString() })
client.once('end', () => {
  if (answer !== 'accepted') throw new Error('unexpected response')
  console.log('authenticated', version, answer)
  complete = true
  client.end()
})
process.once('exit', () => { if (!complete) process.exitCode = 1 })
