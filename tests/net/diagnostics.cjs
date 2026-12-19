'use strict'
const dc = require('node:diagnostics_channel')
const net = require('node:net')
const tls = require('node:tls')
const dgram = require('node:dgram')
const udp = [], clients = [], accepted = []
dc.subscribe('udp.socket', ({ socket }) => udp.push(socket))
dc.subscribe('net.client.socket', ({ socket }) => clients.push(socket))
dc.subscribe('net.server.socket', ({ socket }) => accepted.push(socket))

if (process.argv[2] === 'offline') {
  const datagram = dgram.createSocket('udp4')
  console.log('UDP', udp.length, udp[0] === datagram)
  datagram.close()
  const options = { port: -1, host: '127.0.0.1' }
  for (const connect of [net.connect, tls.connect]) {
    try { connect(options) } catch (err) { console.log('invalid', err.code) }
  }
  console.log('clients', clients.length, ...clients.map(socket => socket.constructor.name))
} else {
  const events = []
  const connected = []
  const timings = []
  const { PerformanceObserver } = require('node:perf_hooks')
  const observer = new PerformanceObserver(items => timings.push(...items.getEntriesByType('net')))
  observer.observe({ type: 'net' })
  const server = net.createServer(socket => {
    connected.push(socket)
    if (accepted.includes(socket)) throw new Error('server trace preceded connection')
    socket.end('ack')
  })
  const trace = dc.tracingChannel('net.server.listen')
  const handlers = {
    asyncStart({ server: current, options }) {
      events.push(['start', current === server, current.listening, options.customOption])
    },
    asyncEnd({ server: current }) {
      events.push(['end', current === server, current.listening])
    },
    error({ error }) { throw error },
  }
  trace.subscribe(handlers)
  let complete = false
  server.listen({ port: 0, host: '127.0.0.1', customOption: true }, async () => {
    events.push(['listening', server.listening])
    trace.unsubscribe(handlers)
    const { port } = server.address()
    for (const connect of [net.connect, net.createConnection, (...args) => new net.Socket().connect(...args)]) {
      const client = connect(port, '127.0.0.1')
      if (clients.at(-1) !== client) throw new Error('unpublished client socket')
      let data = ''
      client.on('data', bytes => { data += bytes })
      await new Promise(resolve => client.on('close', resolve))
      if (data !== 'ack') throw new Error('incomplete connection')
    }
    server.close(() => {
      if (accepted.length !== 3 || clients.length !== 3 || accepted.some((s, i) => s !== connected[i])) {
        throw new Error('incorrect socket count or identity')
      }
      observer.disconnect()
      if (timings.length !== 3 || timings.some(entry => entry.name !== 'connect' || entry.duration < 0 ||
          entry.detail.host !== '127.0.0.1' || entry.detail.port !== port)) {
        throw new Error('incorrect connect timings')
      }
      console.log(JSON.stringify(events), accepted.length, clients.length, timings.length)
      complete = true
    })
  })
  process.once('exit', () => { if (!complete) process.exitCode = 1 })
}
