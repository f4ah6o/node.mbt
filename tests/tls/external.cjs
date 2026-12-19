const tls = require('node:tls')
const read = require('node:fs').readFileSync
const server = tls.createServer({
  key: read('server.key'), cert: read('server.pem'), ca: read('ca.pem'),
  requestCert: true, ALPNProtocols: ['echo'],
}, socket => {
  console.log('secure', socket.authorized, socket.alpnProtocol, socket.getPeerCertificate().subject.CN)
  let body = Buffer.alloc(0)
  socket.on('data', chunk => {
    body = Buffer.concat([body, chunk])
    if (body.length === 1) socket.write('ready')
    if (body.length === 65537) socket.end(body.reverse())
  })
  socket.on('close', () => server.close(() => console.log('closed', body.length)))
})
server.on('tlsClientError', err => { throw err })
server.listen(0, '127.0.0.1', () => console.log('ready', server.address().port))
