'use strict'
const { createSocket } = require('node:dgram')
const host = process.argv[2]
const type = host === '::1' ? 'udp6' : 'udp4'
const target = { address: host, port: 0 }
const server = createSocket(type)
const client = createSocket(type)
const events = []
const peer = server.bindSync(target)
if (peer.address !== host || peer.port < 1 || peer.port !== server.address().port) {
  throw new Error('missing synchronous address')
}
const local = client.bindSync(target)
const result = client.connectSync(peer.port, host)
const remote = client.remoteAddress()
if (remote.port !== peer.port || remote.address !== peer.address || client.address().port !== local.port) {
  throw new Error('invalid remote address')
}
console.log('synchronous', peer.family, local.family, remote.family, typeof result)
server.on('listening', () => events.push('listening'))
client.on('listening', () => events.push('sender'))
client.on('connect', () => {
  events.push('connected')
  client.send('hello')
})
server.once('message', (message, source) => {
  if (source.port !== local.port || message.toString() !== 'hello') throw new Error('invalid UDP packet')
  events.push('received')
  client.disconnect()
  client.close()
  server.close()
})
const stopped = createSocket(type)
stopped.bindSync(target)
stopped.connectSync(peer.port, host)
stopped.on('connect', () => { throw new Error('late connect') })
stopped.on('listening', () => { throw new Error('late listening') })
stopped.close()
const pending = createSocket(type)
pending.bind(target, () => pending.close())
try { pending.connectSync(peer.port, host); throw new Error('bind was not pending') }
catch (err) {
  if (err.code !== 'ERR_SOCKET_ALREADY_BOUND') throw err
  console.log('pending', err.code)
}
process.on('beforeExit', () => {
  if (!events.includes('received')) throw new Error('no message')
  console.log('events', events.join(','))
})
