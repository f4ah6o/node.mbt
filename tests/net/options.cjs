'use strict'
const net = require('node:net')
const host = process.argv[2]
if (!host) {
  for (const value of [undefined, null, '5', NaN, -1, 0, 12, 255, 256, 0.5]) {
    try {
      const socket = new net.Socket({ typeOfService: value })
      console.log('constructor', value, socket.getTypeOfService())
      socket.destroy()
    } catch (err) { console.log('constructor', value, err.name, err.code) }
    const socket = new net.Socket()
    try {
      console.log('set', value, socket.setTypeOfService(value) === socket, socket.getTypeOfService())
    } catch (err) { console.log('set', value, err.name, err.code) }
    socket.destroy()
  }
} else {
  const server = net.createServer(peer => {
    peer.setTypeOfService(40)
    const parts = []
    let size = 0
    peer.on('data', chunk => {
      parts.push(chunk)
      size += chunk.length
      if (size > 4) throw new Error('unexpected application data')
      if (size === 4) peer.end(Buffer.concat([Buffer.from([peer.getTypeOfService()]), ...parts]))
    })
  })
  server.listen(0, host, () => {
    const client = new net.Socket({ typeOfService: 16 })
    client.setKeepAlive({ enable: true, initialDelay: 3000, interval: 1000, count: 3 })
    const chunks = []
    const settings = []
    client.on('data', chunk => chunks.push(chunk))
    client.on('close', hadError => server.close(() => {
      const result = Buffer.concat(chunks)
      if (!result.equals(Buffer.from([40, 16, 0, 44, 120]))) throw new Error('unexpected traffic class')
      console.log(host, hadError, result.toString('hex'), JSON.stringify(settings))
    }))
    client.connect(server.address().port, host, () => {
      // Observe the public millisecond-to-second conversion while forwarding
      // each operation to the original native socket.
      const apply = client._handle.setKeepAlive
      client._handle.setKeepAlive = function(...args) {
        settings.push(args)
        return apply.apply(this, args)
      }
      client.setKeepAlive(true, 5500, 2999, 6)
      client.setKeepAlive({ enable: true, initialDelay: 7100, interval: 4000, count: 9 })
      client.setKeepAlive(false)
      const values = [client.getTypeOfService()]
      for (const n of [0, 44, 120]) values.push(client.setTypeOfService(n).getTypeOfService())
      client.write(Buffer.from(values))
    })
  })
}
