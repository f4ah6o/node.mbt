// Changing the listener identity must preserve client authentication and
// ALPN requirements. The external peer authenticates the rotated name.
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const server = tls.createServer({
  cert: read('server.pem'), key: read('server.key'), ca: read('ca.pem'),
  minVersion: 'TLSv1.3', requestCert: process.argv[2] === 'mutual', ALPNProtocols: ['echo'],
}, socket => {
  socket.destroy()
  throw new Error('unexpected secure connection')
})
server.setSecureContext({
  cert: read('alternate.pem'), key: read('alternate.key'), ca: read('ca.pem'), minVersion: 'TLSv1.3',
})
server.on('tlsClientError', err => server.close(() => console.log('rejected', err.code)))
server.listen(0, '127.0.0.1', () => console.log('ready', server.address().port))
