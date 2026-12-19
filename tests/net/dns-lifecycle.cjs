'use strict'
const dns = require('node:dns')
const promises = dns.promises
const { createSocket } = require('node:dgram')
const { promisify } = require('node:util')
const loopback = '127.0.0.1'

function zone(last) {
  const socket = createSocket('udp4')
  const { port } = socket.bindSync({ address: loopback, port: 0 })
  const waiting = []
  let ready
  const pending = new Promise(resolve => { ready = resolve })
  socket.on('message', (packet, peer) => {
    const first = packet.subarray(13, 13 + packet[12]).toString().toLowerCase()
    if (first.startsWith('wait')) {
      waiting.push(first)
      if (waiting.length === 2) ready()
      return
    }
    let end = 12
    while (packet[end]) end += packet[end] + 1
    const header = Buffer.from([0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0])
    const answer = Buffer.from([192, 12, 0, 1, 0, 1, 0, 0, 0, 10, 0, 4, 192, 0, 2, last])
    socket.send(Buffer.concat([packet.subarray(0, 2), header, packet.subarray(12, end + 5), answer]),
      peer.port, peer.address)
  })
  return { endpoints: [loopback + ':' + port], pending, waiting, close: () => socket.close() }
}

async function run(a, b) {
  const options = { timeout: 1500, tries: 1 }
  const callbacks = new dns.Resolver(options)
  const independent = new promises.Resolver(options)
  callbacks.setServers(a.endpoints)
  independent.setServers(a.endpoints)
  let count = 0
  const blocked = ['wait1', 'wait2'].map(name => new Promise((resolve, reject) => {
    const req = callbacks.resolve4(name + '.dns.test', function(err) {
      count++
      if (this !== req || err?.code !== 'ECANCELLED') return reject(new Error('unexpected cancellation'))
      resolve([err.hostname, err.code, err.syscall])
    })
  }))
  const other = independent.resolve4('independent.dns.test')
  await a.pending
  callbacks.cancel()
  callbacks.cancel()
  const canceled = await Promise.all(blocked)
  console.log('canceled', JSON.stringify(canceled), a.waiting.sort().join(','))
  console.log('independent', JSON.stringify(await other))
  callbacks.setServers(b.endpoints)
  const reused = await promisify(callbacks.resolve4.bind(callbacks))('reused.dns.test')
  if (count !== 2 || reused[0] !== '192.0.2.8') throw new Error('resolver did not recover')

  // The module's current functions and previously captured functions can
  // outlive different default resolvers. All requests remain loopback-only.
  dns.setServers(a.endpoints)
  const old = promisify(dns.resolve4)
  const previous = promises.resolve4
  dns.setServers(b.endpoints)
  const results = await Promise.all([
    old('one.dns.test'), previous('two.dns.test'),
    promisify(dns.resolve4)('three.dns.test'), promises.resolve4('four.dns.test'),
    independent.resolve4('five.dns.test'), Promise.resolve(reused),
  ])
  console.log('resolvers', JSON.stringify(results))
  if (results.map(item => item[0].split('.').at(-1)).join(',') !== '7,7,8,8,7,8') {
    throw new Error('unexpected resolver binding')
  }
}
const first = zone(7)
const second = zone(8)
run(first, second).catch(err => {
  console.error('dns', err.code || err.message)
  process.exitCode = 1
}).finally(() => { first.close(); second.close() })
