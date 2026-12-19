// Unlike the end-to-end pair, both servers face the same verifying client.
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const server = tls.createServer({ cert: read('server.pem'), key: read('server.key') }, socket => {
  socket.destroy()
  throw new Error('unverified connection exposed to application')
})
let failures = 0
server.on('tlsClientError', () => {
  ++failures
  server.close(() => console.log('rejected', failures))
})
server.listen(0, '127.0.0.1', () => console.log('ready', server.address().port))
