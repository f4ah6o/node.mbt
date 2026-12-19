const tls = require('node:tls')
const { X509Certificate } = require('node:crypto')
const { Duplex } = require('node:stream')
const read = require('node:fs').readFileSync
const identity = new X509Certificate(read('names.pem'))
const legacy = identity.toLegacyObject()
for (const name of [
  'host.service.test', 'HOST.SERVICE.TEST', 'host.service.test.', 'service.test', 'a.b.service.test',
  'outside.test', 'exact.test', 'EXACT.TEST.', 'different.test', '127.0.0.1', '127.0.0.2', '::1', '::2',
]) {
  const err = tls.checkServerIdentity(name, legacy)
  console.log(name, err?.code ?? 'ok', err?.host, err?.reason)
}
for (const servername of ['127.0.0.1', '::1']) {
  const socket = new Duplex({ read() {}, write(chunk, enc, cb) { cb() } })
  try {
    const handle = tls.connect({ socket, ca: read('ca.pem'), servername })
    handle.destroy()
    console.log('unexpected acceptance')
  } catch (err) { console.log('ip-servername', err.name, err.code) }
  socket.destroy()
}
