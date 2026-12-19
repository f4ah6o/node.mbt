const net = require('node:net')
const server = net.createServer(socket => {
  socket.setTimeout(20, () => {
    console.log('timeout')
    socket.setTimeout(0).end('timed out')
  })
})
server.listen(0, '127.0.0.1', () => {
  const client = net.connect(server.address().port, '127.0.0.1')
  const bytes = []
  client.on('data', b => bytes.push(b))
  client.on('close', () => server.close(() => console.log(Buffer.concat(bytes).toString())))
})
