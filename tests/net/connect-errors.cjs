'use strict'
const net = require('node:net')
const { once } = require('node:events')
const host = process.argv[2]
const other = host === '::1' ? '127.0.0.1' : '::1'

function multiple(name, options, callback) {
  const records = [host, other].map(address => ({ address, family: net.isIP(address) }))
  process.nextTick(callback, null, records)
}

async function run() {
  const server = net.createServer(peer => peer.destroy())
  server.listen(0, host)
  await once(server, 'listening')
  // Keep both ports reserved. The destination refuses TCP connections and
  // the source can be shared by an outgoing socket with SO_REUSEADDR.
  const source = new net.BoundSocket({ host, port: 0 })
  const destination = new net.BoundSocket({ host, port: 0 })
  const busy = server.address().port
  const reserved = source.address().port
  const port = destination.address().port
  const ports = new Map([[busy, 'busy'], [reserved, 'source'], [port, 'destination']])
  const identify = n => ports.get(n) ?? (n > 0 ? 'ephemeral' : n)
  function describe(error) {
    let message = error.message
    for (const [n, label] of ports) message = message.replaceAll(':' + n, ':' + label)
    return [error.name, error.code, error.errno, error.syscall, error.address, identify(error.port),
      error.localAddress, identify(error.localPort), message, Object.keys(error), error.errors?.map(describe)]
  }
  try {
    for (const options of [
      { host, port, localAddress: host, localPort: busy },
      { host, port, localAddress: other },
      { host, port, localAddress: host, localPort: reserved },
      { host, port, localAddress: host },
      { host, port },
      { host, port: 0 },
      { host: 'synthetic.test', port: 0, lookup: multiple },
    ]) {
      const events = []
      const socket = new net.Socket()
      function record(name, ...values) {
        events.push([name, socket.connecting, socket.pending, socket.readyState,
          socket.localAddress, identify(socket.localPort), ...values])
      }
      let lastError
      socket.on('connectionAttempt', (ip, p, family) => record('attempt', ip, identify(p), family))
      socket.on('connectionAttemptFailed', (ip, p, family, err) => {
        lastError = err
        record('failed', ip, identify(p), family, describe(err))
      })
      socket.on('error', err => record('error', err === lastError, describe(err)))
      socket.on('close', failed => record('close', failed))
      socket.on('connect', () => { throw new Error('unexpected connection') })
      socket.connect(options)
      await new Promise(resolve => socket.on('close', resolve))
      console.log(JSON.stringify(events))
    }
  } finally {
    source.close()
    destination.close()
    await server[Symbol.asyncDispose]()
  }
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
