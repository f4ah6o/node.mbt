'use strict'
const net = require('node:net')
const { once } = require('node:events')
const host = process.argv[2]
function result(fn) {
  try { return fn() }
  catch (err) { return [err.name, err.code, err.errno, err.syscall, err.message] }
}
for (const Ctor of [net.Socket, net.Server]) {
  for (const values of [[1000], [undefined], [-2000], [1000, 'x'], [1000, 2000, -3000, 4000]]) {
    const reads = []
    let i = 0
    const options = {
      get noDelay() { reads.push('delay'); return true },
      get keepAliveInitialDelay() { reads.push('initial'); return values[Math.min(i++, values.length - 1)] },
      get keepAlive() { reads.push('keep'); return true },
      get typeOfService() { reads.push('tos'); return 16 },
      get allowHalfOpen() { reads.push('half'); return true },
    }
    const settings = result(() => {
      const value = new Ctor(options)
      try { return [value.getTypeOfService?.(), value.keepAliveInitialDelay, value.allowHalfOpen] }
      finally { value.destroy?.() }
    })
    console.log(Ctor.name, JSON.stringify(settings), reads.join(','))
  }
}
// Signed millisecond conversions should be visible even without a kernel fd.
const calls = []
const injected = new net.Socket({ manualStart: true, handle: {
  setKeepAlive(...args) { calls.push(args); return -22 },
  close(cb) { cb() },
} })
for (const args of [
  [true, -2001, -1999, -3], [true, 2147483648000, 4294967297000, 4],
  [true, NaN, Infinity, 'x'], [true, 1n], [true, 1000, 1n], [true, '5300', '3900', 4],
  [true, Object(1n)], [true, Symbol('delay')], [true, Object.create(null)],
  [{ enable: true, initialDelay: -2100, interval: -1500, count: 200 }], [false],
]) {
  console.log('hook', JSON.stringify(result(() => injected.setKeepAlive(...args) === injected)),
    JSON.stringify(calls.splice(0)))
}
injected.destroy()

// A handle may acquire its option methods after the first call. A missing
// method does not mark a TCP option as applied.
const handle = { close(cb) { cb() } }
const lazy = new net.Socket({ handle, manualStart: true })
function configure() {
  lazy.setNoDelay(true).setKeepAlive(true, 1000, 3000, 5).setTypeOfService(64)
}
configure()
for (const name of ['setNoDelay', 'setKeepAlive', 'setTypeOfService']) {
  handle[name] = (...args) => { calls.push([name, ...args]); return 0 }
}
configure()
lazy.setNoDelay(false).setKeepAlive(false).setTypeOfService(32)
console.log('lazy', JSON.stringify(calls), lazy.getTypeOfService())
lazy.destroy()

function traffic(socket, phase) {
  console.log(phase, JSON.stringify([
    result(() => socket.getTypeOfService()),
    result(() => socket.setTypeOfService(32) === socket),
    result(() => socket.getTypeOfService()),
    result(() => socket.setTypeOfService(32) === socket),
  ]))
}
function inspect(handle, phase) {
  console.log(phase, JSON.stringify([
    result(() => handle.setNoDelay(true)),
    result(() => handle.setTypeOfService(32)),
    result(() => handle.getTypeOfService()),
    ...[[true, 0], [true, 1, 0], [true, 1, 1, 0], [false, 0, 0, 0],
      [true, 1, 1, 3], [true, 32768], [true, 1, 1, 128], [true, 1, 32768, 4]]
      .map(args => result(() => handle.setKeepAlive(...args))),
  ]))
}
async function run() {
  const server = net.createServer(peer => peer.resume())
  server.listen(0, host)
  await once(server, 'listening')
  const { port } = server.address()
  const socket = net.connect({ host, port })
  try {
    traffic(socket, 'pending')
    socket.setKeepAlive(true, 1000, 1000, 128)
    await once(socket, 'connect')
    const handle = socket._handle
    traffic(socket, 'open')
    for (const args of [[true, 1000, 32768000, 3], [true, 1000, 2000, 128], [true, 32768000], [false]]) {
      console.log('public', JSON.stringify(result(() => socket.setKeepAlive(...args) === socket)))
    }
    inspect(handle, 'live handle')
    socket.end()
    await once(socket, 'close')
    traffic(socket, 'closed')
    inspect(handle, 'retained handle')
    // A TOS error while applying options is reported before connect, except
    // when the descriptor is not available yet (EBADF).
    for (const status of [-9, -22]) {
      const events = []
      const client = net.connect({ host, port, typeOfService: 16 })
      client._handle.setTypeOfService = value => { events.push(value); return status }
      client.on('error', err => events.push([err.code, err.errno, err.syscall]))
      client.on('connect', () => { events.push('connect'); client.end() })
      client.on('ready', () => events.push('ready'))
      await new Promise(resolve => client.once('close', resolve))
      console.log('connect', status, JSON.stringify(events))
    }
  } finally {
    socket.destroy()
    await server[Symbol.asyncDispose]()
  }
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
