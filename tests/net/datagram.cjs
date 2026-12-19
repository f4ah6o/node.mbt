const udp = require('node:dgram')
const host = process.argv[2], type = host === '::1' ? 'udp6' : 'udp4'
const server = udp.createSocket(type)
const client = udp.createSocket(type)
const responses = [], sent = []
let closed = 0
function report() {
  if (++closed === 2) {
    console.log(JSON.stringify([responses, sent]))
    setImmediate(() => setImmediate(() => checkHandles(0, false)))
  }
}
function checkHandles(count, clientRef) {
  const handles = process._getActiveHandles()
  const resources = process.getActiveResourcesInfo().filter(x => x === 'UDPWrap')
  if (handles.includes(server) !== (count > 0) || handles.includes(client) !== clientRef ||
      resources.length !== count) throw new Error('UDP reference tracking mismatch')
}
server.on('message', (packet, peer) => {
  if (peer.size !== packet.length || !Buffer.isBuffer(packet) || peer.address !== host) throw new Error('UDP framing mismatch')
  server.send(packet.reverse(), peer.port, peer.address)
})
client.on('message', (packet, peer) => {
  const dst = client.remoteAddress()
  if (dst.port !== peer.port || dst.address !== peer.address) throw new Error('incorrect remote')
  responses.push([peer.family, packet.toString('hex')])
  if (responses.length === 1) client.send([Buffer.from([0, 255]), 'hi'], checkSent)
  else if (responses.length === 2) client.send(Buffer.alloc(0), checkSent)
  else {
    client.disconnect()
    client.close(report)
    server.close(report)
  }
})
function checkSent(err, size) {
  if (err) throw err
  sent.push(size)
}
server.bind(0, host, () => {
  const { address, port } = server.address()
  if (address !== host || !port || server.getRecvBufferSize() <= 0) throw new Error('invalid UDP listener')
  client.connect(port, host, () => {
    checkHandles(2, true)
    client.ref().unref()
    checkHandles(1, false)
    client.ref()
    checkHandles(2, true)
    client.send(Buffer.from([1, 2, 3, 4, 5]), 1, 3, checkSent)
  })
})
