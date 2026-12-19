// A half-close must finish writing before the socket and server close.
const net = require('node:net')
const server = net.createServer(socket => {
  console.log('accepted', socket.readyState, socket.pending, socket.connecting,
    socket.remoteAddress, socket.remoteFamily, socket.remotePort > 0)
  socket.end('xyz')
})
server.once('error', e => { throw e })
server.listen(0, '127.0.0.1', () => {
  const { port, address, family } = server.address()
  console.log('listening', address, family, port > 0, server.listening)
  const client = net.connect(port, '127.0.0.1')
  console.log('connecting', client.readyState, client.pending, client.connecting)
  for (const k of ['connect', 'ready', 'data', 'end', 'finish', 'close', 'error']) {
    client.on(k, e => console.log('client', k, String(e), client.readyState,
      client.pending, client.connecting, client.destroyed, client.bytesWritten, client.bytesRead))
  }
  client.on('close', () => server.close(() => console.log('closed', server.address(), server.listening)))
})
console.log('after', server.listening, server.address())
