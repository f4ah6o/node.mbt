'use strict'
const net = require('node:net')
const host = '127.0.0.1'
const expected = process.argv[2] === 'data' ? Buffer.from([0, 7, 11, 255]) : Buffer.alloc(0)
const timer = setTimeout(() => { throw new Error('pending socket did not drain') }, 4000)
const server = net.createServer({ pauseOnConnect: true, allowHalfOpen: true }, peer => {
  const handle = peer._handle
  if (handle.hasPendingRead()) throw new Error('idle connection was readable')
  // Only release the writer after checking that the peer starts idle.
  peer.write('R')
  function poll() {
    if (!handle.hasPendingRead()) return setTimeout(poll, 1)
    if (!handle.hasPendingRead() || peer.bytesRead !== 0) throw new Error('probe consumed data')
    console.log('pending', process.argv[2], peer.bytesRead)
    const chunks = []
    peer.on('data', chunk => {
      chunks.push(chunk)
      if (peer.bytesRead === expected.length) {
        if (handle.hasPendingRead()) throw new Error('unexpected bytes after payload')
        peer.write('A')
      }
    })
    peer.on('end', () => {
      if (!Buffer.concat(chunks).equals(expected)) throw new Error('missing payload')
      console.log('end', peer.bytesRead)
      peer.end()
    })
    peer.resume()
  }
  poll()
})
server.listen(0, host, () => {
  const socket = net.connect(server.address().port, host)
  socket.on('data', chunk => {
    if (chunk.toString() === 'R') {
      if (expected.length) socket.write(expected)
      else socket.end()
    } else if (chunk.toString() === 'A' && expected.length) socket.end()
    else throw new Error('unexpected synchronization message')
  })
  socket.on('close', () => server.close(() => { clearTimeout(timer); console.log('closed') }))
})
