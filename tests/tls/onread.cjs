'use strict'
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const payload = Buffer.alloc(32771)
for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + 29) & 255
const mode = process.argv[2]
const burst = mode === 'burst'
const first = 4096
const server = tls.createServer({
  cert: read('server.pem'), key: read('server.key'),
}, peer => {
  if (!peer.setMaxSendFragment(first)) throw new Error('unable to set TLS fragment size')
  if (burst) return peer.end(payload)
  // The client must drain the authenticated record before explicitly asking
  // for more. Pausing the transport cannot defer already decrypted plaintext.
  peer.once('data', ack => {
    if (ack.length !== 1 || ack[0] !== 1) throw new Error('invalid continuation')
    peer.end(payload.subarray(first))
  })
  peer.write(payload.subarray(0, first))
})
server.on('tlsClientError', err => { throw err })
let complete = false
server.listen(0, '127.0.0.1', () => {
  const storage = Buffer.alloc(99, 0xaa)
  let view = storage.subarray(1, 98)
  const received = []
  let resumed = false, ended = false, closed = false
  const client = tls.connect({
    host: '127.0.0.1', port: server.address().port, servername: 'localhost', ca: read('ca.pem'),
    onread: {
      buffer: mode === 'dynamic' ? () => (view = Buffer.alloc(83)) : view,
      callback(n, buf) {
        if (this !== client || buf !== view || n < 1 || n > buf.length || !client.authorized) {
          throw new Error('invalid authenticated buffer delivery')
        }
        received.push(Buffer.from(buf.subarray(0, n)))
        if (received.length === 1) {
          if (mode === 'explicit') client.pause()
          setImmediate(() => {
            if (!burst && (ended || !Buffer.concat(received).equals(payload.subarray(0, first)))) {
              throw new Error('did not drain the initial record')
            }
            resumed = true
            if (!client.destroyed) client.resume()
            if (!burst) client.write(Buffer.from([1]))
            finish()
          })
          return mode === 'explicit'
        }
        return true
      },
    },
  })
  client.on('data', () => { throw new Error('duplicate delivery') })
  client.on('end', () => { ended = true })
  function finish() {
    if (!closed || !resumed) return
    const reply = Buffer.concat(received)
    if (!ended || !reply.equals(payload) || client.bytesRead !== reply.length ||
        storage[0] !== 0xaa || storage[98] !== 0xaa) throw new Error('invalid TLS onread payload')
    console.log('onread', mode, reply.length, client.bytesRead, ended)
    complete = true
  }
  client.on('close', hadError => server.close(() => {
    if (hadError) throw new Error('TLS error')
    closed = true
    finish()
  }))
})
process.on('exit', () => { if (!complete) process.exitCode = 1 })
