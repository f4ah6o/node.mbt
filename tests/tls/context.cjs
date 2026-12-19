const tls = require('node:tls')
const read = require('node:fs').readFileSync
const ctx = tls.createSecureContext({ ca: read('ca.pem'), cert: read('server.pem'), key: read('server.key') })
console.log('context', !!ctx, tls.DEFAULT_MIN_VERSION, tls.DEFAULT_MAX_VERSION, tls.getCiphers().length > 0)
let rejected = false
try { tls.createSecureContext({ cert: read('server.pem'), key: read('client.key') }) }
catch { rejected = true }
if (!rejected) throw new Error('mismatched identity accepted')
console.log('mismatched-key-rejected')
for (const values of [['h2', 'http/1.1'], new Uint8Array([2,104,50]), [''], [3], ['a'.repeat(256)]]) {
  try {
    const dest = {}
    tls.convertALPNProtocols(values, dest)
    console.log('ALPN', Buffer.isBuffer(dest.ALPNProtocols), dest.ALPNProtocols.toString('hex'))
  } catch (err) { console.log('ALPN', err.name, err.code) }
}
const server = tls.createServer({ ALPNProtocols: ['h2', 'http/1.1'] })
console.log('server-alpn', Buffer.isBuffer(server.ALPNProtocols), server.ALPNProtocols.toString('hex'))
try { tls.createServer({ ALPNProtocols: ['h2'], ALPNCallback() {} }) }
catch (err) { console.log(err.name, err.code) }
