// Exercise the TLS adapter over real Duplex streams without opening sockets.
// The external cases independently check the OS transport.
const { Duplex } = require('node:stream')
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const selection = process.argv[2]
const hostname = selection ? 'worker.service.test' : 'localhost'
const alternate = selection && tls.createSecureContext({ cert: read('alternate.pem'), key: read('alternate.key') })
function transport() {
  return new Duplex({
    read() {},
    write(chunk, enc, cb) {
      const data = Buffer.from(chunk)
      process.nextTick(() => {
        for (let start = 0; start < data.length; start += 83) this.peer.push(data.subarray(start, start + 83))
        cb()
      })
    },
    final(cb) { process.nextTick(() => { this.peer.push(null); cb() }) },
  })
}
const a = transport(), b = transport()
a.peer = b
b.peer = a
const server = new tls.TLSSocket(a, {
  isServer: true,
  ...(selection === 'sni' ? { SNICallback(name, cb) {
    console.log('name', name)
    process.nextTick(cb, null, alternate)
  } } : {}),
  ALPNCallback({ servername, protocols }) {
    console.log('choose', this === server, servername, protocols.join(','))
    if (selection === 'key') this.setKeyCert(alternate)
    return protocols[1]
  },
  secureContext: tls.createSecureContext({ cert: read('server.pem'), key: read('server.key') }),
})
const client = tls.connect({
  socket: b, servername: hostname, ca: read('ca.pem'), ALPNProtocols: ['h2', 'echo'],
})
const pieces = []
server.on('data', chunk => server.write(chunk))
client.on('secureConnect', () => {
  console.log('transport', client.setKeepAlive(true) === client, client.setNoDelay(true) === client,
    client.setTimeout(1000) === client, client.timeout, client.setTimeout(0) === client)
  console.log('verified', client.authorized, client.getPeerCertificate().subject.CN, client.alpnProtocol)
  const cert = client.getPeerX509Certificate()
  const legacy = client.getPeerCertificate(true)
  console.log('chain', cert.subject, cert.issuerCertificate?.subject, cert.raw.equals(legacy.raw),
    legacy.issuerCertificate?.subject.CN, legacy.issuerCertificate === legacy.issuerCertificate?.issuerCertificate)
  client.write('split')
  client.write(Buffer.from([0, 255, 72]))
})
client.on('data', chunk => {
  pieces.push(chunk)
  const all = Buffer.concat(pieces)
  if (all.length === 8) {
    console.log('echo', all.toString('hex'))
    client.destroy()
    server.destroy()
  }
})
process.on('exit', () => { if (Buffer.concat(pieces).length !== 8) process.exitCode = 1 })
