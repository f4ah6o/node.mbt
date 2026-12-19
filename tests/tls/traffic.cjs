'use strict'
// Count plaintext over a splitting Duplex. Handshake traffic, record
// boundaries and close_notify bytes must not enter application totals.
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const [a, b] = require('../http2/duplex.cjs')()
const version = process.argv[2]
const protocol = { minVersion: version, maxVersion: version }
const server = new tls.TLSSocket(a, {
  isServer: true,
  secureContext: tls.createSecureContext({ ...protocol, key: read('server.key'), cert: read('server.pem') }),
})
const client = tls.connect({ ...protocol, socket: b, ca: read('ca.pem'), servername: 'localhost' })
const data = Buffer.alloc(65537)
for (let i = 0; i < data.length; i++) data[i] = (i * 31 + 5) & 255
const expected = Buffer.concat([Buffer.from('first日本'), Buffer.from([0, 255]), data])
const chunks = []
const report = {}
function state(socket) {
  return [socket.bytesRead, socket.bytesWritten, socket.writableLength, socket.bufferSize,
    socket.getProtocol(), !!socket.getCipher(), socket.isSessionReused(), socket.readyState,
    socket.pending, socket.connecting]
}
report.initial = state(client)
report.sizes = ['1024', 1.2, -1, 511, 512, 16384, 16385, 1024].map(size => {
  try { return client.setMaxSendFragment(size) } catch (err) { return err.code }
})
client.write('first')
report.pending = state(client)
client.on('secureConnect', () => {
  if (!client.authorized || !client.setMaxSendFragment(1024)) throw new Error('could not set TLS record size')
  report.connected = state(client)
  client.cork()
  client.write('日本')
  client.write('00ff', 'hex')
  client.write(data)
  report.corked = state(client)
  client.uncork()
})
let received = 0
server.on('data', chunk => {
  chunks.push(chunk)
  received += chunk.length
  if (received < expected.length) return
  if (!Buffer.concat(chunks).equals(expected) || server.bytesRead !== expected.length) {
    throw new Error('incorrect application traffic')
  }
  report.received = state(server)
  server.end('complete')
})
let reply = ''
client.on('data', chunk => { reply += chunk.toString() })
client.on('end', () => client.end())
let closes = 0
for (const socket of [server, client]) socket.once('close', () => {
  if (++closes < 2) return
  if (reply !== 'complete' || client.bytesWritten !== expected.length ||
      client.bytesRead !== reply.length || server.bytesWritten !== reply.length) {
    throw new Error('incorrect closed socket counters')
  }
  console.log(JSON.stringify([report, state(client), state(server)]))
})
process.once('exit', () => { if (closes !== 2) process.exitCode = 1 })
