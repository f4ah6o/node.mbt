'use strict'
// Rotate the listener while keeping an authenticated socket active. A failed
// replacement must not evict the last working certificate and key.
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const once = require('node:events').once
const pair = require('../http2/duplex.cjs')
const version = process.argv[2]
const policy = { ca: read('ca.pem'), crl: read('clean.crl'), minVersion: version, maxVersion: version }
const identity = name => ({ key: read(name + '.key'), cert: read(name + '.pem') })
const alpn = ['echo']
const server = tls.createServer({
  ...policy, ...identity('server'), requestCert: true, ALPNProtocols: alpn,
})
let active = 0, completed = false
server.on('tlsClientError', (err, socket) => { throw new Error(socket.authorizationError || err.code) })
server.on('secureConnection', socket => {
  if (!socket.authorized || socket.getPeerCertificate().subject.CN !== 'node-mbt-client') {
    throw new Error('client identity missing')
  }
  active++
  socket.on('data', data => socket.write(data))
  socket.on('end', () => socket.end())
  socket.on('close', () => active--)
})
async function open(servername) {
  const [a, b] = pair()
  const ready = once(server, 'secureConnection')
  server.emit('connection', a)
  const client = tls.connect({
    ...policy, ...identity('client'), socket: b, servername, ALPNProtocols: alpn,
  })
  const [[peer]] = await Promise.all([ready, once(client, 'secureConnect')])
  const check = () => {
    if (!client.authorized || client.getProtocol() !== version || client.alpnProtocol !== 'echo' ||
        client.getPeerCertificate().subject.CN !== servername || peer.getCertificate().subject.CN !== servername) {
      throw new Error('wrong active identity')
    }
  }
  check()
  return {
    async echo(text) {
      check()
      const reply = once(client, 'data')
      client.write(text)
      const [data] = await reply
      if (data.toString() !== text) throw new Error('invalid echo')
      console.log('echo', text, servername, active)
    },
    async close() {
      const closed = Promise.all([once(client, 'close'), once(peer, 'close')])
      client.end()
      await closed
    },
  }
}
async function run() {
  const original = await open('localhost')
  await original.echo('before')
  let rejected = false
  try { server.setSecureContext({ ...policy, ...identity('server'), key: read('alternate.key') }) }
  catch { rejected = true }
  if (!rejected) throw new Error('mismatched identity accepted')
  const retained = await open('localhost')
  await retained.echo('retained')
  await retained.close()
  server.setSecureContext({ ...policy, ...identity('alternate') })
  const rotated = await open('worker.service.test')
  await rotated.echo('new')
  await original.echo('original')
  server.addContext('*.service.test', { ...policy, ...identity('alternate') })
  server.setSecureContext({ ...policy, ...identity('server') })
  const selected = await open('worker.service.test')
  await selected.echo('sni')
  await rotated.echo('previous')
  await Promise.all([original.close(), rotated.close(), selected.close()])
  if (active) throw new Error('active sockets after close')
  console.log('listener', server.requestCert, server.rejectUnauthorized, server.minVersion, server.maxVersion)
  completed = true
}
run().catch(err => { console.error(err.code || err.message); process.exitCode = 1 })
process.once('exit', () => { if (!completed) process.exitCode = 1 })
