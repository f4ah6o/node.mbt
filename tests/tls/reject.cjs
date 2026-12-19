const tls = require('node:tls')
const read = require('node:fs').readFileSync
const mismatch = process.argv[2] === 'hostname'
let secure = 0, failures = 0
const server = tls.createServer({ cert: read('server.pem'), key: read('server.key') }, socket => {
  secure++
  socket.destroy()
})
server.on('tlsClientError', () => { failures++ })
process.on('beforeExit', () => console.log('server events', secure, failures))
server.listen(0, '127.0.0.1', () => {
  const client = tls.connect({
    host: '127.0.0.1', port: server.address().port, servername: mismatch ? 'mismatch.test' : 'localhost',
    ca: read(mismatch ? 'ca.pem' : 'other-ca.pem'),
  }, () => { throw new Error('unexpected authentication') })
  let code
  client.on('error', err => { code = err.code })
  client.on('close', () => server.close(() => {
    if (!code || client.authorized) throw new Error('authentication failure was not surfaced')
    console.log(code, client.authorized, failures)
  }))
})
