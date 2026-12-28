'use strict'
const net = require('node:net')
const { once } = require('node:events')
const { setImmediate: turn } = require('node:timers/promises')
const active = socket => process._getActiveHandles().filter(item => item === socket).length
function observe(socket) {
  return [socket.connecting, socket.readyState, socket.bufferSize, socket._handle?.hasRef(), active(socket)]
}
async function run() {
  const host = '127.0.0.1'
  const server = net.createServer(peer => peer.end('ready'))
  server.listen(0, host)
  await once(server, 'listening')
  try {
    for (const bound of [false, true]) {
      const handle = bound ? new net.BoundSocket({ host, port: 0 }) : undefined
      const socket = new net.Socket({ handle })
      const rejected = []
      const port = server.address().port
      const reason = new Error('synthetic lookup error')
      try {
        for (const options of [{ port: -1 }, { port, hints: 1 }, { port, family: '4' },
          { port, get hints() { throw reason } }, { port, lookup() { throw reason } }]) {
          try { socket.connect(options) }
          catch (error) {
            rejected.push([error === reason ? 'lookup' : error.code, ...observe(socket)])
          }
        }
        socket.unref()
        rejected.push(['unref', ...observe(socket)])
        socket.ref()
        await turn()
        gc()
        const bytes = []
        const before = socket._handle
        socket.on('data', chunk => bytes.push(chunk))
        socket.connect({ host, port })
        const same = before === socket._handle
        await once(socket, 'close')
        console.log(bound, JSON.stringify(rejected), same, Buffer.concat(bytes).toString(), JSON.stringify(observe(socket)))
      } finally {
        socket.destroy()
      }
    }
  } finally {
    await server[Symbol.asyncDispose]()
  }
}
let finished = false
run().then(() => { finished = true }, err => console.error(err))
process.on('exit', () => { if (!finished) process.exitCode = 1 })
