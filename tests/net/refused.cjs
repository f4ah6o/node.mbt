const net = require('node:net')
const server = net.createServer()
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  server.close(() => {
    const socket = net.connect(port, '127.0.0.1')
    let count = 0
    socket.on('error', err => {
      ++count
      console.log(err.code, err.syscall, err.address, err.port === port)
    })
    socket.on('close', hadError => console.log('closed', hadError, count))
  })
})
