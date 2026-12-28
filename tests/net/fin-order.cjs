'use strict'
const net = require('node:net')
const { once } = require('node:events')
const host = process.argv[2]

async function exchange(allowHalfOpen, data, clientFirst) {
  const server = net.createServer({ allowHalfOpen })
  const events = []
  let peerClosed, passedCheck = false
  function observe(socket, side) {
    for (const event of ['data', 'end', 'finish', 'close']) {
      socket.on(event, value => {
        if (event === 'close') setImmediate(() => { passedCheck = true })
        if (event === 'end') events.push(['afterCheck', passedCheck])
        events.push([side, event, server._connections,
          event === 'data' ? value.toString() : value])
      })
    }
  }
  server.on('connection', peer => {
    observe(peer, 'server')
    peerClosed = once(peer, 'close')
    if (clientFirst) peer.once('end', () => peer.end())
    else peer.end(data)
  })
  server.listen({ host, port: 0 })
  await once(server, 'listening')
  const client = new net.Socket()
  observe(client, 'client')
  const closed = once(client, 'close')
  client.connect({ host, port: server.address().port })
  if (clientFirst) client.once('connect', () => client.end(data))
  await closed
  const count = await new Promise((resolve, reject) => {
    server.getConnections((err, n) => err ? reject(err) : resolve(n))
  })
  await peerClosed
  await new Promise(resolve => server.close(resolve))
  console.log(allowHalfOpen, data, clientFirst, count, JSON.stringify(events))
}

async function run() {
  for (const allowHalfOpen of [false, true]) {
    for (const data of [undefined, 'ok']) {
      for (const clientFirst of [false, true]) {
        await exchange(allowHalfOpen, data, clientFirst)
      }
    }
  }
}
let done = false
run().then(() => { done = true }, err => console.error(err.code || err.message))
process.on('exit', () => { if (!done) process.exitCode = 1 })
