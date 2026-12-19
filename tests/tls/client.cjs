const tls = require('node:tls')
const read = require('node:fs').readFileSync
const socket = tls.connect(+process.argv[2], '127.0.0.1', {
  ca: read('ca.pem'), ALPNProtocols: ['echo'],
}, () => {
  console.log('peer', socket.authorized, socket.getPeerCertificate().subject.CN, socket.alpnProtocol)
  socket.write('abc')
  socket.write(Buffer.from([0, 1, 2, 255]))
})
const parts = []
socket.on('data', chunk => parts.push(chunk))
socket.on('end', () => console.log('response', Buffer.concat(parts).toString('hex')))
socket.on('close', () => console.log('closed'))
