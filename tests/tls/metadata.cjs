'use strict'
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const [left, right] = require('../http2/duplex.cjs')()
const version = process.argv[2]
const details = process.argv[3] === 'details'
const config = { minVersion: version, maxVersion: version, ca: read('ca.pem') }
const server = new tls.TLSSocket(left, {
  isServer: true, requestCert: true, rejectUnauthorized: true,
  secureContext: tls.createSecureContext({
    ...config, key: read('server.key'), cert: read('server.pem'),
  }),
})
const client = tls.connect({
  ...config, socket: right, servername: 'localhost',
  key: read('client.key'), cert: read('client.pem'),
})
function state(socket) {
  if (socket.disableRenegotiation() !== undefined) throw new Error('unexpected return value')
  return [socket.getSharedSigalgs(), socket.getEphemeralKeyInfo(), socket.getCipher()]
}
function active(socket) {
  const [algorithms, info, cipher] = state(socket)
  if (!Array.isArray(algorithms) || !algorithms.length ||
      algorithms.some(name => !/^[^+]+\+[^+]+$/.test(name)) ||
      socket.getProtocol() !== version || !cipher?.standardName || !cipher?.name) {
    throw new Error('incomplete TLS metadata')
  }
  if (socket === server) {
    if (info !== null) throw new Error('unexpected server metadata')
  } else if (!socket.authorized || !info?.type || !info?.name ||
             (info.type !== 'TLSGroup' && !(Number.isInteger(info.size) && info.size > 0))) {
    throw new Error('incomplete client metadata')
  }
  const saved = JSON.stringify([algorithms, info, cipher])
  algorithms.push('changed')
  if (info) info.name = 'changed'
  cipher.name = 'changed'
  if (JSON.stringify(state(socket)) !== saved) throw new Error('socket exposed mutable state')
  return details ? JSON.parse(saved) : [socket.getProtocol(), 'copied', info !== null]
}

const initial = [state(client), state(server)]
let onClient, onServer, response = '', closed = 0
server.on('secure', () => {
  onServer = active(server)
  server.end('verified')
})
client.on('secureConnect', () => { onClient = active(client) })
client.on('data', chunk => { response += chunk })
client.on('end', () => client.end())
for (const socket of [client, server]) socket.once('close', () => {
  if (++closed < 2) return
  if (!onClient || !onServer || response !== 'verified') throw new Error('incomplete handshake')
  console.log(JSON.stringify({ initial, onClient, onServer, closed: [state(client), state(server)] }))
})
process.on('exit', () => { if (closed !== 2) process.exitCode = 1 })
