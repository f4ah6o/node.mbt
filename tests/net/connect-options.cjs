'use strict'
const net = require('node:net')
const { once } = require('node:events')
const host = '127.0.0.1'

function never() { throw new Error('unexpected connection') }
for (const args of [[], [undefined], [null], [-1], ['-1'], [''], ['0x11'], ['0x'],
  [0, host, never], [{ port: 42 }, never]]) {
  const result = net._normalizeArgs(args)
  const [options, callback] = result
  console.log('args', JSON.stringify([Object.keys(options), options, callback === never,
    Object.getOwnPropertySymbols(result).map(key => [key.description, result[key]])]))
}

// Synchronous validation takes place before a connection or lookup is
// submitted. Missing arguments and bad endpoint values leave different states.
for (const options of [{}, [{ port: -1 }, never], { port: undefined }, { port: null },
  { port: true }, { port: false }, { port: [] }, { port: {} }, { port: 3n },
  { port: ' ' }, { port: '0x' }, { port: 1.25 }, { port: 65536 }, { port: NaN },
  { port: true, host: [] }, { port: -1, host: host + '\0suffix' },
  { port: -1, localAddress: 'not-an-ip' }, { port: -1, localPort: '0' },
  { port: 0, lookup: true }, { port: 0, family: '4' }, { port: 0, hints: 1 },
  { port: 0, autoSelectFamily: 1 }, { path: {} }, { port: false, path: 1 },
  ...[0, 1.25, 2 ** 31, NaN, '1'].map(autoSelectFamilyAttemptTimeout =>
    ({ port: 0, autoSelectFamilyAttemptTimeout }))]) {
  const socket = new net.Socket()
  try {
    socket.connect(options, never)
    throw new Error('invalid arguments accepted')
  } catch (err) {
    if (!err.code) throw err
    console.log('invalid', err.name, err.code, err.message, socket.pending,
      socket.connecting, socket.readyState, socket.listenerCount('connect'))
  } finally {
    socket.destroy()
  }
}

async function run() {
  const server = net.createServer(peer => peer.end('ack'))
  server.listen(0, host)
  await once(server, 'listening')
  const socket = new net.Socket()
  try {
    try { socket.connect({ port: -1 }) }
    catch (err) { console.log('first', err.code, socket.connecting) }
    const options = {
      host, port: '0x' + server.address().port.toString(16),
      // A literal IP must not consult the resolver or its options.
      lookup: false, family: 'unused', hints: 'unused',
    }
    const events = []
    socket.on('lookup', never)
    socket.on('ready', () => events.push('ready'))
    socket.on('data', chunk => events.push(chunk.toString()))
    const args = net._normalizeArgs([options, () => events.push('connect')])
    if (socket.connect(args) !== socket) throw new Error('missing socket return value')
    await once(socket, 'close')
    console.log('retry', events.join(','), socket.pending, socket.connecting, socket.readyState)
  } finally {
    socket.destroy()
    await server[Symbol.asyncDispose]()
  }
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
