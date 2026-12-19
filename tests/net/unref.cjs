const net = require('node:net')
const server = net.createServer().unref()
server.listen(0, '127.0.0.1', () => {
  console.log(server.listening, server.address().port > 0)
  server.ref().unref()
})
process.on('beforeExit', code => console.log('idle', code))
