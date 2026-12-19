'use strict'
const tls = require('node:tls')
const { Duplex } = require('node:stream')
const read = require('node:fs').readFileSync
// A silent peer leaves the server waiting for the first TLS record.
const raw = new Duplex({ read() {}, write(value, encoding, cb) { cb() } })
const guard = setTimeout(() => { throw new Error('missing handshake timeout') }, 2000)
const server = tls.createServer({
  key: read('server.key'), cert: read('server.pem'), handshakeTimeout: 20,
}, () => { throw new Error('unexpected secure connection') })
let reports = 0
server.on('tlsClientError', (err, peer) => {
  if (++reports !== 1 || peer.authorized) throw new Error('incorrect handshake error')
  console.log('timeout', err.name, err.code, err.message, peer.encrypted, peer.destroyed, peer.authorized)
  peer.destroy()
})
raw.on('close', () => {
  clearTimeout(guard)
  console.log('closed', reports)
})
server.emit('connection', raw)
