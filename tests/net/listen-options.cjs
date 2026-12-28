'use strict'
const net = require('node:net')
const stream = require('node:stream')
const { once } = require('node:events')
const host = '127.0.0.1'

for (const options of [false, true, {}, { host }, { fd: -1 }, { path: 1 }, { path: '123' },
  { port: true }, { port: [] }, { port: 'abc' }, { port: -1, path: 'invalid' }]) {
  const server = net.createServer()
  try {
    server.listen(options, () => { throw new Error('unexpected listen') })
    throw new Error('invalid listener options accepted')
  } catch (err) {
    if (!err.code) throw err
    console.log(err.name, err.code, err.message, server.listenerCount('listening'), server.listening)
  }
}

async function run() {
  const previous = stream.getDefaultHighWaterMark(false)
  stream.setDefaultHighWaterMark(false, 8192)
  const server = net.createServer({ highWaterMark: -1, keepAlive: true, keepAliveInitialDelay: 2950 },
    peer => peer.end(String(peer.readableHighWaterMark)))
  stream.setDefaultHighWaterMark(false, previous)
  console.log('settings', server.keepAlive, server.keepAliveInitialDelay, server.highWaterMark)
  // The configured port takes precedence over path even if port is null.
  const options = { port: null, host, path: 'unused' }
  server.listen(options)
  await once(server, 'listening')
  console.log('ready', server.listening, options.port, server._connectionKey)
  try { server.listen({ host, port: -1 }) }
  catch (err) { console.log('duplicate', err.name, err.code, err.message) }
  const client = net.connect(server.address().port, host)
  let reply = ''
  client.on('data', chunk => { reply += chunk })
  await once(client, 'close')
  await server[Symbol.asyncDispose]()
  console.log('reply', reply, server.listening, server.address())
  await new Promise(resolve => server.close(err => {
    console.log('closed', err.code, err.message)
    resolve()
  }))
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
