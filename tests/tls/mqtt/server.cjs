'use strict'
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const { Duplex } = require('node:stream')
const { protocolVersion, websocket } = require('./app-settings.json')

// Aedes consumes one read(null) per readable event. Deliver a batch at a
// time, preserving backpressure when several TLS records arrive together.
// MQTT DISCONNECT destroys the broker stream. Finish TLS explicitly so the
// peer receives close_notify before the underlying transport closes.
function brokerTransport(socket) {
  let needRead = false, queued = false
  function readNext() {
    if (!needRead || queued || transport.destroyed) return
    queued = true
    setImmediate(() => {
      queued = false
      if (!needRead || transport.destroyed) return
      const bytes = socket.read(socket.readableLength)
      if (bytes) {
        needRead = false
        transport.push(bytes)
      }
    })
  }
  const transport = new Duplex({
    read() { needRead = true; readNext() },
    write(bytes, encoding, done) { socket.write(bytes, done) },
    destroy(err, done) {
      if (err) { socket.destroy(); return done(err) }
      if (socket.destroyed || socket.writableEnded) return done()
      socket.removeListener('readable', readNext)
      socket.resume()
      socket.end(done)
    },
  })
  socket.on('error', err => transport.destroy(err))
  socket.on('readable', readNext)
  socket.on('end', () => transport.push(null))
  return transport
}

async function start(listen = true) {
  const { Aedes } = await import('aedes')
  const broker = await Aedes.createBroker()
  const identities = new Set()
  let verified = 0, disconnected = 0, published = 0
  const options = {
    ca: read('ca.pem'), cert: read('server.pem'), key: read('server.key'),
    requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3',
  }
  function verify(socket) {
    if (!socket.authorized || socket.getPeerCertificate().subject.CN !== 'node-mbt-client') {
      throw new Error('missing MQTT client identity')
    }
    verified++
  }
  let server, wss
  if (websocket) {
    const { WebSocketServer, createWebSocketStream } = require('ws')
    server = require('node:https').createServer({ ...options, ALPNProtocols: ['http/1.1'] })
    wss = new WebSocketServer({ server, path: '/mqtt', perMessageDeflate: false })
    wss.on('connection', (ws, req) => {
      verify(req.socket)
      if (ws.protocol !== 'mqtt' || req.socket.alpnProtocol !== 'http/1.1') {
        throw new Error('incorrect MQTT transport')
      }
      broker.handle(brokerTransport(createWebSocketStream(ws)))
    })
  } else {
    server = tls.createServer(options, socket => {
      verify(socket)
      broker.handle(brokerTransport(socket))
    })
  }
  broker.on('clientReady', client => {
    if (client.version !== protocolVersion) throw new Error('incorrect MQTT protocol version')
    identities.add(client.id)
  })
  broker.on('publish', (packet, client) => {
    if (client && packet.topic.startsWith('lab/')) {
      published++
      check()
    }
  })
  broker.on('clientDisconnect', () => { disconnected++; check() })
  function check() {
    if (disconnected !== 3 || published !== 3) return
    setImmediate(() => broker.close(() => {
      if (identities.size !== 3 || verified !== 3 || published !== 3) {
        throw new Error('incorrect broker totals')
      }
      function finish() {
        if (!listen) return server.emit('drained', [identities.size, verified, published])
        console.log('handled', identities.size, verified, published)
        server.close(() => console.log('CLOSED'))
      }
      if (wss) wss.close(finish)
      else finish()
    }))
  }
  if (listen) {
    server.on('error', err => { console.error('LISTEN_ERROR', err.code); process.exitCode = 1 })
    server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port))
  }
  return server
}
module.exports = start
if (require.main === module) start().catch(err => {
  console.error('server failed', err.code || err.name)
  process.exitCode = 1
})
