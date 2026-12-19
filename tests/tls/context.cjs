const tls = require('node:tls')
const read = require('node:fs').readFileSync
const ctx = tls.createSecureContext({ ca: read('ca.pem'), cert: read('server.pem'), key: read('server.key') })
console.log('context', !!ctx, tls.DEFAULT_MIN_VERSION, tls.DEFAULT_MAX_VERSION, tls.getCiphers().length > 0)
let rejected = false
try { tls.createSecureContext({ cert: read('server.pem'), key: read('client.key') }) }
catch { rejected = true }
if (!rejected) throw new Error('mismatched identity accepted')
console.log('mismatched-key-rejected')
