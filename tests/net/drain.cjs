// Ordering is measured with no timers: stop accepting, then release the
// one remaining socket before the peer can send anything.
const net = require('node:net')
const observed = []
const server = net.createServer(socket => {
  socket.once('close', () => observed.push('peer-close'))
  server.close(() => observed.push('server-close'))
  socket.destroy()
  server.getConnections((err, count) => {
    if (err) throw err
    observed.push('connections:' + count)
  })
})
server.listen(0, '127.0.0.1', () => {
  const client = net.connect(server.address().port, '127.0.0.1')
  client.resume()
})
process.on('beforeExit', () => console.log(observed.join(',')))
