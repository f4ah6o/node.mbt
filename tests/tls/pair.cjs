const tls = require('node:tls')
const read = require('node:fs').readFileSync
const version = process.argv[2]
const mutual = process.argv[3] === 'mutual'
const report = {}
const config = { minVersion: version, maxVersion: version, ca: read('ca.pem') }
const server = tls.createServer({
  ...config, key: read('server.key'), cert: read('server.pem'), requestCert: mutual, allowHalfOpen: true,
  ALPNProtocols: ['http/1.1', 'echo'],
}, socket => {
  report.server = [socket.encrypted, socket.authorized, socket.servername, socket.alpnProtocol,
    socket.getProtocol(), mutual ? socket.getPeerCertificate().subject.CN : 'anonymous']
  const chunks = []
  socket.on('data', chunk => chunks.push(chunk))
  socket.on('end', () => {
    const input = Buffer.concat(chunks)
    socket.write('response:')
    socket.end(input.reverse())
  })
})
server.on('tlsClientError', err => { throw err })
server.listen(0, '127.0.0.1', () => {
  const client = tls.connect({
    ...config, port: server.address().port, host: '127.0.0.1', servername: 'localhost',
    ALPNProtocols: ['echo', 'http/1.1'],
    ...(mutual ? { key: read('client.key'), cert: read('client.pem') } : {}),
  }, () => {
    const cert = client.getPeerCertificate()
    report.client = [client.encrypted, client.authorized, client.alpnProtocol, client.getProtocol(),
      cert.subject.CN, cert.issuer.CN, Buffer.isBuffer(cert.raw), !!client.getCipher().name,
      !tls.checkServerIdentity('localhost', cert), tls.checkServerIdentity('mismatch.test', cert)?.code]
    client.end(Buffer.from([0, 127, 128, 255]))
  })
  client.write('first')
  const input = []
  client.on('data', chunk => input.push(chunk))
  client.on('close', () => server.close(() => {
    const value = Buffer.concat(input)
    if (!value.equals(Buffer.concat([Buffer.from('response:'), Buffer.from([255, 128, 127, 0]), Buffer.from('tsrif')]))) {
      throw new Error('incorrect payload')
    }
    console.log(JSON.stringify([report.client, report.server, value.toString('hex')]))
  }))
})
