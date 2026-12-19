const net = require('node:net')
const server = net.createServer()
let n = 0
function start() {
  server.listen(0, '127.0.0.1', () => {
    n++
    const a = server.address()
    console.log('listening', n, a.port > 0, server.listening)
    server.close(() => {
      console.log('closed', n, server.address(), server.listening)
      if (n < 3) start()
    })
  })
}
start()
