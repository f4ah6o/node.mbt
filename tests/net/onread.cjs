const net = require('node:net')
const payload = Buffer.concat([Buffer.from('日本語'), Buffer.from([0,1,127,128,255])])
const server = net.createServer(peer => peer.end(payload))
server.listen(0, '127.0.0.1', () => {
  const storage = Buffer.alloc(7, 0xaa)
  const view = storage.subarray(1, 6)
  const received = []
  let shared = true, bounded = true, paused = false
  const client = new net.Socket({ onread: {
    buffer: view,
    callback(length, buffer) {
      shared &&= this === client && buffer === view
      bounded &&= length <= view.length && length > 0
      received.push(Buffer.from(buffer.subarray(0, length)))
      if (received.length === 1) {
        setImmediate(() => {
          paused = client.isPaused()
          client.resume()
        })
        return false
      }
      return true
    },
  } })
  client.once('close', () => {
    const data = Buffer.concat(received)
    if (!data.equals(payload) || storage[0] !== 0xaa || storage[6] !== 0xaa) throw new Error('invalid direct read')
    console.log('onread', shared, bounded, paused, client.bytesRead, data.toString('hex'))
    server.close()
  })
  client.connect(server.address().port, '127.0.0.1')
})
