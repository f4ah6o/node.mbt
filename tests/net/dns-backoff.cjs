'use strict'
const { createSocket } = require('node:dgram')
const { Resolver } = require('node:dns/promises')
const server = createSocket('udp4')
const host = '127.0.0.1'
const { port } = server.bindSync({ address: host, port: 0 })
const requests = { uncapped: 0, capped: 0 }
const finished = []
const timeout = 80
const tries = 5

// Deliberately leave both private questions unanswered. Compare completion
// order and actual datagram counts, with no dependence on a wall-clock bound.
server.on('message', packet => {
  const label = packet.subarray(13, 13 + packet[12]).toString().toLowerCase()
  if (!Object.hasOwn(requests, label)) throw new Error('unexpected question')
  requests[label]++
})
async function query(label, maxTimeout) {
  const resolver = new Resolver({ timeout, tries, maxTimeout })
  resolver.setServers([host + ':' + port])
  try { await resolver.resolve4(label + '.dns.test'); throw new Error('unexpected answer') }
  catch (err) {
    if (err.code !== 'ETIMEOUT') throw err
    finished.push(label)
  }
}
Promise.all([query('uncapped', 0), query('capped', timeout)]).then(() => {
  console.log('order', finished.join(','), JSON.stringify(requests))
  if (finished[0] !== 'capped' || Object.values(requests).some(n => n !== tries)) {
    throw new Error('unexpected retry schedule')
  }
}).catch(err => {
  console.error(err.code || err.message)
  process.exitCode = 1
}).finally(() => server.close())
