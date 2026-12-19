'use strict'
const net = require('node:net')
const controller = new AbortController()
const observations = {}
let first, done = false
const server = net.createServer({ pauseOnConnect: true }, peer => {
  if (first) throw new Error('connection limit exceeded')
  first = peer
  observations.paused = peer.isPaused()
  peer.once('data', chunk => {
    if (chunk.toString() !== 'a') throw new Error('bad input')
    connect('second')
  })
  setImmediate(() => peer.resume())
})
server.maxConnections = 1
const closed = new Promise(resolve => server.once('close', resolve))
const clients = []
function connect(name) {
  const socket = net.connect(server.address().port, '127.0.0.1')
  const chunks = []
  socket.on('data', part => chunks.push(part))
  clients.push(new Promise(resolve => socket.once('close', hadError => {
    observations[name] = [hadError, Buffer.concat(chunks).toString()]
    resolve()
  })))
  if (name === 'first') socket.write('a')
}
server.on('drop', info => {
  observations.drop = [info.localAddress, info.localFamily, info.localPort === server.address().port,
    info.remoteAddress, info.remoteFamily, info.remotePort > 0]
  server.getConnections((err, count) => {
    if (err) throw err
    observations.active = count
    controller.abort()
    observations.listening = server.listening
    first.end('accepted')
  })
})
server.listen({ port: 0, host: '127.0.0.1', signal: controller.signal }, () => connect('first'))
closed.then(async () => {
  await Promise.all(clients)
  const { paused, drop, active, listening, first, second } = observations
  if (!drop || active !== 1 || listening || first[1] !== 'accepted' || second[1]) {
    throw new Error('incorrect server lifecycle')
  }
  console.log(JSON.stringify({ paused, drop, active, listening, first, second }))
  done = true
})
process.on('exit', () => { if (!done) process.exitCode = 1 })
