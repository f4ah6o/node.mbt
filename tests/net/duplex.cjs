const net = require('node:net')
const ip = process.argv[2]
const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => {
  if (!socket.isPaused()) throw new Error('pauseOnConnect ignored')
  const data = []
  socket.on('data', c => data.push(c))
  socket.on('end', () => {
    const all = Buffer.concat(data)
    socket.write(all.subarray(0, 2))
    socket.end(all.subarray(2))
  })
  socket.resume()
})
server.listen({ port: 0, host: ip }, () => {
  const port = server.address().port
  const client = net.createConnection({ port, host: ip, allowHalfOpen: true })
  const parts = [], events = []
  client.on('connect', () => {
    if (client.remotePort !== port || client.localPort <= 0) throw new Error('invalid socket address')
    events.push([client.localFamily, client.remoteFamily, client.pending, client.connecting])
  })
  client.on('data', part => parts.push(part))
  client.on('end', () => events.push(Buffer.concat(parts).toString('hex')))
  client.on('close', hadError => {
    events.push([hadError, client.bytesRead, client.bytesWritten])
    server.close(() => console.log(JSON.stringify(events)))
  })
  client.cork()
  client.write(Buffer.from([12, 1, 2, 0, 255, 13]).subarray(1, 5))
  client.write('日本語')
  client.uncork()
  client.end('done')
})
