// The listener certificate covers localhost only. Verification of the peer
// name succeeds exclusively when the alternative identity is installed.
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const host = 'worker.service.test'
const home = { cert: read('server.pem'), key: read('server.key'), ca: read('ca.pem') }
const alt = { cert: read('alternate.pem'), key: read('alternate.key'), ca: home.ca }
const context = tls.createSecureContext(alt)
function trial(mode) {
  return new Promise((resolve, reject) => {
    const options = { ...home, requestCert: true, ALPNProtocols: ['echo'] }
    if (mode === 'callback') options.SNICallback = (name, cb) => {
      if (name !== host) return cb(new Error('wrong SNI'))
      process.nextTick(cb, null, context)
    }
    if (mode === 'protocol') {
      delete options.ALPNProtocols
      options.ALPNCallback = function({ servername, protocols }) {
        if (servername !== host) throw new Error('wrong SNI')
        this.setKeyCert(context)
        return protocols[0]
      }
    }
    const server = tls.createServer(options, peer => {
      if (!peer.authorized || peer.getPeerCertificate().subject.CN !== 'node-mbt-client') {
        reject(new Error('client authentication was not retained'))
      }
      peer.end('ok')
    })
    server.on('tlsClientError', reject)
    server.on('error', reject)
    if (mode === 'context') server.addContext('*.service.test', context)
    server.listen(0, '127.0.0.1', () => {
      const socket = tls.connect({
        host: '127.0.0.1', port: server.address().port, servername: host,
        ca: home.ca, key: read('client.key'), cert: read('client.pem'), ALPNProtocols: ['echo'],
      })
      let data = '', details
      socket.on('secureConnect', () => {
        details = [socket.authorized, socket.getPeerCertificate().subject.CN, socket.alpnProtocol]
      })
      socket.on('error', reject)
      socket.on('data', chunk => { data += chunk })
      socket.on('close', () => server.close(() => {
        if (!details || data !== 'ok') return reject(new Error('incomplete TLS exchange'))
        console.log(mode, ...details, data)
        resolve()
      }))
    })
  })
}
;(async () => {
  for (const mode of ['context', 'callback', 'protocol']) await trial(mode)
})().catch(err => { console.error(err.code || err.message); process.exitCode = 1 })
