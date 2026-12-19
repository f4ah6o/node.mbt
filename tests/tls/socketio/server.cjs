'use strict'
const https = require('node:https')
const read = require('node:fs').readFileSync
const { Server } = require('socket.io')

function start(listen = true) {
  const server = https.createServer({
    cert: read('server.pem'), key: read('server.key'), ca: read('ca.pem'), requestCert: true,
    minVersion: 'TLSv1.3',
  })
  let authenticated = false
  server.on('secureConnection', socket => {
    if (!socket.authorized || socket.getPeerCertificate().subject.CN !== 'node-mbt-client') {
      throw new Error('unauthenticated transport')
    }
    authenticated = true
  })
  const io = new Server(server, { serveClient: false, perMessageDeflate: { threshold: 256 } })
  const channel = io.of('/measure')
  channel.use((socket, next) => {
    if (!authenticated || !socket.handshake.secure || socket.handshake.auth.group !== 'trial') {
      return next(new Error('bad handshake'))
    }
    next()
  })
  channel.on('connection', socket => {
    let count = 0
    socket.on('aggregate', ({ values, label }, ack) => {
      ++count
      ack({ sum: values.reduce((a, b) => a + b, 0), label, transport: socket.conn.transport.name })
    })
    socket.on('reverse', (data, ack) => {
      ++count
      ack(Buffer.from(data).reverse())
    })
    socket.conn.once('close', () => {
      if (count !== 2) throw new Error('incomplete Socket.IO exchange')
      io.close(() => {
        if (!listen) return server.emit('drained', [count])
        console.log('handled', count)
        console.log('CLOSED')
      })
    })
  })
  server.on('error', err => {
    console.error('LISTEN_ERROR', err.code)
    process.exitCode = 1
  })
  if (listen) server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port))
  return server
}

module.exports = start
if (require.main === module) start()
