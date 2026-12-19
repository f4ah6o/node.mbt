'use strict'
const { Resolver } = require('node:dns/promises')
const { createSocket } = require('node:dgram')
const host = '127.0.0.1'
const visits = []
const servers = [createSocket('udp4'), createSocket('udp4')]
const endpoints = servers.map((socket, index) => {
  const address = socket.bindSync({ address: host, port: 0 })
  socket.on('message', (packet, source) => {
    visits.push(index)
    const test = packet.subarray(13, 13 + packet[12]).toString().toLowerCase()
    // First server either replies with the requested status code or does
    // not respond at all. The second server supplies one valid A record.
    if (!index && test === 'timeout') return
    const rcode = index ? 0 : Number(test)
    let end = 12
    while (packet[end]) end += 1 + packet[end]
    const header = Buffer.alloc(12)
    header.writeUInt16BE(packet.readUInt16BE(0), 0)
    header.writeUInt16BE(0x8180 | rcode, 2)
    header.writeUInt16BE(1, 4)
    header.writeUInt16BE(index, 6)
    const question = packet.subarray(12, end + 5)
    const answer = index ? Buffer.from([192,12,0,1,0,1,0,0,0,45,0,4,192,0,2,7]) : Buffer.alloc(0)
    socket.send(Buffer.concat([header, question, answer]), source.port, source.address)
  })
  return address.address + ':' + address.port
})
async function query(test) {
  visits.length = 0
  const resolver = new Resolver({ timeout: 500, tries: 1 })
  resolver.setServers(endpoints)
  return resolver.resolve4(test + '.dns.test', { ttl: true })
}
async function run() {
  for (const [code, expected] of [[2, 'ESERVFAIL'], [3, 'ENOTFOUND'], [4, 'ENOTIMP'], [5, 'EREFUSED']]) {
    let error
    try { await query(code) } catch (err) { error = err }
    console.log('status', code, error?.code, visits.join(','))
    if (error?.code !== expected || visits.join(',') !== '0') throw new Error('bad DNS status handling')
  }
  const records = await query('timeout')
  console.log('resolved', visits.join(','), JSON.stringify(records))
  if (visits.join(',') !== '0,1' || records[0]?.address !== '192.0.2.7' || records[0]?.ttl !== 45) {
    throw new Error('bad DNS failover')
  }
}
run().catch(err => {
  console.error('resolution failed', err.code || err.message)
  process.exitCode = 1
}).finally(() => {
  for (const socket of servers) socket.close()
})
