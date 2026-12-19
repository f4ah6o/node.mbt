// Exercise the TLS adapter over real Duplex streams without opening sockets.
// The external cases independently check the OS transport.
const { Duplex } = require('node:stream')
const tls = require('node:tls')
const read = require('node:fs').readFileSync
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
  secureContext: tls.createSecureContext({ cert: read('server.pem'), key: read('server.key') }),
})
const client = tls.connect({ socket: b, servername: 'localhost', ca: read('ca.pem') })
const pieces = []
server.on('data', chunk => server.write(chunk))
client.on('secureConnect', () => {
  console.log('transport', client.setKeepAlive(true) === client, client.setNoDelay(true) === client,
    client.setTimeout(1000) === client, client.timeout, client.setTimeout(0) === client)
  console.log('verified', client.authorized, client.getPeerCertificate().subject.CN)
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
