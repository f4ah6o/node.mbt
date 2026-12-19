// The test driver opens all peers before sending the second fragment.
const net = require('node:net')
const totals = []
const peers = []
let accepted = 0, closed = 0, stopped = false
function report() {
  // Server close and the final accepted socket's close may be observed in
  // either order. Verify both, independently of event ordering.
  if (stopped && closed === 4) {
    console.log('closed', closed, accepted, server.listening, JSON.stringify(totals.sort((a, b) => a - b)))
  }
}
const server = net.createServer({ allowHalfOpen: true, highWaterMark: 1024 }, socket => {
  ++accepted
  peers.push(socket)
  socket.setNoDelay().setKeepAlive(true, 1000).setTimeout(5000, () => {
    socket.destroy(new Error('inactive peer'))
  })
  const chunks = []
  socket.on('data', chunk => {
    if (!Buffer.isBuffer(chunk)) throw new Error('expected Buffer')
    chunks.push(chunk)
    if (chunks.length === 1) {
      socket.pause()
      socket.write(Buffer.from([1, 0xa5, 2]).subarray(1, 2))
      setImmediate(() => socket.resume())
    }
  })
  socket.on('end', () => {
    const body = Buffer.concat(chunks)
    if (body.length && chunks.length < 2) throw new Error('missing second fragment')
    if (body.length !== socket.bytesRead) throw new Error('wrong read count')
    totals.push(body.length)
    if (!body.length) return socket.end()
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(body.length)
    socket.write(prefix)
    setImmediate(() => socket.end(body.reverse()))
  })
  socket.on('close', () => { closed++; report() })
  if (accepted === 4) {
    server.getConnections((err, count) => {
      if (err) throw err
      if (count !== 4) throw new Error('incorrect active count')
      console.log('active', count)
      for (const peer of peers) peer.write('R')
    })
    server.close(() => {
      stopped = true
      report()
    })
  }
})
server.listen(0, '127.0.0.1', () => {
  const a = server.address()
  if (a.address !== '127.0.0.1' || a.family !== 'IPv4' || a.port < 1) throw new Error('invalid bind address')
  console.log('ready', a.port)
})
