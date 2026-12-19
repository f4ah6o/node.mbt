'use strict'
const net = require('node:net')
const { once } = require('node:events')

function refused(action, message) {
  try { action() }
  catch (err) {
    console.log(err.name, err.code, message ? err.message : '')
    return
  }
  throw new Error('expected a rejected bind operation')
}

function consumed(owner) {
  for (const method of ['address', 'fd', 'close']) refused(() => owner[method](), true)
  owner[Symbol.dispose]()
}

function invalid() {
  for (const options of [
    null, 0, [], { host: 'localhost' }, { host: 123 }, { ipv6Only: 1 },
    { reusePort: 'false' }, { port: 65536 }, { path: false }, { path: 'unused', port: 0 },
  ]) refused(() => new net.BoundSocket(options), true)
}

async function roundTrip(host) {
  const options = { host, port: 0, ipv6Only: host === '::1' }
  const unused = new net.BoundSocket(options)
  const local = unused.address()
  console.log('reserved', local.address, local.family, local.port > 0,
    unused.fd() >= 0, unused.address() === local)
  unused[Symbol.dispose]()
  consumed(unused)

  const fixed = new net.BoundSocket(options)
  const conflict = new net.Socket({ handle: fixed })
  consumed(fixed)
  refused(() => conflict.connect({ host, port: local.port, localPort: 0 }), false)
  const released = once(conflict, 'close')
  conflict.destroy()
  await released

  const destination = new net.BoundSocket(options)
  const source = new net.BoundSocket(options)
  const serverPort = destination.address().port
  const clientPort = source.address().port
  const payload = Buffer.alloc(65537, 91)
  payload[0] = 0
  payload[65536] = 255
  const server = net.createServer({ allowHalfOpen: true }, peer => {
    if (peer.remotePort !== clientPort || peer.localPort !== serverPort) throw new Error('binding mismatch')
    const chunks = []
    peer.on('data', chunk => chunks.push(chunk))
    peer.on('end', () => {
      const incoming = Buffer.concat(chunks)
      if (!payload.equals(incoming)) throw new Error('short request')
      peer.end(incoming.reverse())
    })
  })
  server.listen(host === '::1' ? { handle: destination, backlog: 8 } : destination)
  consumed(destination)
  await once(server, 'listening')
  const client = new net.Socket({ handle: source })
  consumed(source)
  const response = []
  client.on('data', chunk => response.push(chunk))
  const done = once(client, 'close')
  client.connect({ host, port: serverPort }, () => client.end(payload))
  console.log('adopted', server.address().port === serverPort, client.localAddress,
    client.localPort === clientPort, client.connecting)
  await done
  const bytes = Buffer.concat(response)
  if (!bytes.equals(payload.reverse())) throw new Error('short response')
  console.log('echo', bytes.length, bytes[0], bytes[bytes.length - 1])
  await server[Symbol.asyncDispose]()
}
if (!process.argv[2]) invalid()
else {
  let finished = false
  roundTrip(process.argv[2]).then(() => { finished = true }, err => console.error(err.code || err.message))
  process.on('exit', () => { if (!finished) process.exitCode = 1 })
}
