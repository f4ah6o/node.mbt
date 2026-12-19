'use strict'
// A pair of ordinary streams first agree to switch protocols. TLS then
// takes ownership of the same paused streams, with no extra connection.
const net = require('node:net')
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const tcp = process.argv[2] === 'tcp'
const options = { ca: read('ca.pem'), minVersion: 'TLSv1.3', ALPNProtocols: ['switch'] }
const input = Buffer.alloc(65537)
for (let i = 0; i < input.length; ++i) input[i] = (i * 13 + 19) & 255
let listener, clientInfo, serverInfo, done = false, closed = 0

function expect(raw, text, next) {
  let data = ''
  function consume(chunk) {
    data += chunk.toString()
    if (!text.startsWith(data)) throw new Error('invalid protocol switch')
    if (data !== text) return
    raw.removeListener('data', consume)
    raw.pause()
    next()
  }
  raw.on('data', consume)
}

function verified(socket, name) {
  const peer = socket.getPeerCertificate()
  if (!socket.authorized || peer.subject.CN !== name || socket.alpnProtocol !== 'switch' ||
      socket.getProtocol() !== 'TLSv1.3') throw new Error('wrong peer or protocol')
  return [name, socket.getProtocol(), socket.alpnProtocol]
}

function finished(error) {
  if (error) throw new Error('transport closed with error')
  if (++closed < 2) return
  function report() {
    console.log(JSON.stringify([clientInfo, serverInfo, closed]))
    done = true
  }
  if (listener) listener.close(report)
  else report()
}

const secure = tls.createServer({
  ...options, cert: read('server.pem'), key: read('server.key'),
  requestCert: true, rejectUnauthorized: true,
}, socket => {
  serverInfo = verified(socket, 'node-mbt-client')
  const parts = []
  let total = 0
  socket.on('data', chunk => {
    parts.push(chunk)
    total += chunk.length
    if (total < input.length) return
    const bytes = Buffer.concat(parts)
    if (!bytes.equals(input) || socket.bytesRead !== bytes.length) throw new Error('incorrect request')
    serverInfo.push(total)
    socket.end(bytes.reverse())
  })
  socket.once('close', finished)
})
secure.on('tlsClientError', err => { throw err })
function accept(raw) {
  expect(raw, 'SWITCH TLS\n', () => {
    raw.write('READY FOR TLS\n', () => secure.emit('connection', raw))
  })
}

function dial(raw) {
  expect(raw, 'READY FOR TLS\n', () => {
    const client = tls.connect({
      ...options, servername: 'localhost', socket: raw, key: read('client.key'), cert: read('client.pem'),
    })
    const response = []
    client.once('secureConnect', () => {
      clientInfo = verified(client, 'localhost')
      client.write(input.subarray(0, 3))
      client.write(input.subarray(3))
    })
    client.on('data', part => response.push(part))
    client.once('end', () => {
      if (!Buffer.concat(response).reverse().equals(input) ||
          client.bytesWritten !== input.length) throw new Error('incorrect response')
      clientInfo.push(client.bytesRead, client.bytesWritten)
      client.end()
    })
    client.once('close', finished)
  })
  raw.write('SWITCH ')
  raw.write('TLS\n')
}
if (tcp) {
  listener = net.createServer(accept).listen(0, '127.0.0.1', () => {
    dial(net.connect(listener.address().port, '127.0.0.1'))
  })
} else {
  const [left, right] = require('../http2/duplex.cjs')()
  accept(left)
  dial(right)
}
process.once('exit', () => { if (!done) process.exitCode = 1 })
