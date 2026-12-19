'use strict'
const { Resolver } = require('node:dns/promises')
const { createSocket } = require('node:dgram')
const loopback = '127.0.0.1'
const service = '_https._tcp.service.test'
const target = 'worker.service.test'
const canonical = 'endpoint.service.test'
const join = (...parts) => Buffer.concat(parts)
const word = n => Buffer.from([n >> 8, n & 255])
const label = text => join(Buffer.from([Buffer.byteLength(text)]), Buffer.from(text))
const name = host => join(...host.split('.').map(label), Buffer.from([0]))
const owner = Buffer.from([0xc0, 12])
const record = (who, type, body) => join(who, word(type), word(1), word(0), word(45), word(body.length), body)

// The test driver publishes only the UDP port. The application listener's
// independently allocated TCP port is available to the client through SRV.
function serve(tcpPort) {
  const socket = createSocket('udp4')
  const seen = []
  socket.on('message', (packet, peer) => {
    if (peer.address !== loopback) throw new Error('unexpected resolver source')
    let offset = 12
    const labels = []
    while (packet[offset]) {
      const size = packet[offset++]
      labels.push(packet.subarray(offset, offset + size).toString())
      offset += size
    }
    const host = labels.join('.').toLowerCase()
    const type = packet.readUInt16BE(++offset)
    const question = packet.subarray(12, offset + 4)
    const records = []
    if (host === service && type === 33) {
      records.push(record(owner, type, join(word(2), word(5), word(tcpPort), name(target))))
    } else if (host === service && type === 16) {
      records.push(record(owner, type, join(label('path='), label('/frames'))))
    } else if (host === target && type === 1) {
      records.push(record(owner, 5, name(canonical)), record(name(canonical), 1, Buffer.from([127, 0, 0, 1])))
    } else throw new Error('unexpected discovery question')
    seen.push(type)
    socket.send(join(packet.subarray(0, 2), word(0x8180), word(1), word(records.length), word(0), word(0),
      question, ...records), peer.port, peer.address)
  })
  const { port } = socket.bindSync({ address: loopback, port: 0 })
  return {
    port,
    close(done) {
      if (seen.join(',') !== '33,16,1') throw new Error('incomplete discovery')
      console.log('questions', seen.join(','))
      socket.close(done)
    },
  }
}

async function resolve(udpPort, deferredAddress = false) {
  const resolver = new Resolver({ timeout: 1000, tries: 1 })
  resolver.setServers([loopback + ':' + udpPort])
  const [srv] = await resolver.resolveSrv(service)
  if (srv.name !== target || srv.priority !== 2 || srv.weight !== 5 || !srv.port) {
    throw new Error('unexpected DNS service')
  }
  const [txt] = await resolver.resolveTxt(service)
  if (txt.join('') !== 'path=/frames') throw new Error('unexpected service metadata')
  const endpoint = { port: srv.port, servername: srv.name, path: txt.join('').slice(5) }
  endpoint.lookup = async () => {
    const [a] = await resolver.resolve4(srv.name, { ttl: true })
    if (a.address !== loopback || a.ttl !== 45) throw new Error('unexpected service address')
    console.log('discovered', srv.name, a.address, a.ttl, txt.join(''))
    endpoint.address = a.address
    return { address: a.address, family: 4, ttl: a.ttl * 1000 }
  }
  if (!deferredAddress) await endpoint.lookup()
  return endpoint
}

module.exports = { serve, resolve }
