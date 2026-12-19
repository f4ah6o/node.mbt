'use strict'
const { Duplex } = require('node:stream')
const { once } = require('node:events')
const { setImmediate: immediate } = require('node:timers/promises')
const hooks = require('node:async_hooks')
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const store = new hooks.AsyncLocalStorage()
const resources = []
const events = []
const hook = hooks.createHook({
  init(id, type, trigger, owner) {
    if (type === 'TLSWRAP') {
      const valid = owner.getAsyncId?.() === id && owner.getProviderType?.() === hooks.asyncWrapProviders[type]
      resources.push({ id, owner, valid, destroyed: 0 })
    }
  },
  destroy(id) {
    const item = resources.find(entry => entry.id === id)
    if (item) item.destroyed++
  },
})

function transport() {
  return new Duplex({
    read() {},
    write(chunk, encoding, cb) {
      const data = Buffer.from(chunk)
      // The raw transport's store must not become the application's store.
      store.run('transport', () => process.nextTick(() => {
        this.peer.push(data)
        cb()
      }))
    },
  })
}
function trace(name, socket) {
  const current = hooks.executionAsyncResource()
  const item = resources.find(entry => entry.id === hooks.executionAsyncId())
  events.push([name, store.getStore(), current === item?.owner, current === socket._handle])
}

let complete = false
async function main() {
  const a = transport()
  const b = transport()
  a.peer = b
  b.peer = a
  const version = process.argv[2]
  const ca = read('ca.pem')
  const secureContext = tls.createSecureContext({
    minVersion: version, maxVersion: version, ca, cert: read('server.pem'), key: read('server.key'),
  })
  hook.enable()
  const server = store.run('server', () => new tls.TLSSocket(a, { isServer: true, secureContext }))
  const client = store.run('client', () => tls.connect({
    socket: b, servername: 'localhost', ca, minVersion: version, maxVersion: version,
  }))
  server.once('secure', () => trace('accepted', server))
  server.once('data', chunk => {
    trace('request', server)
    server.write(chunk)
  })
  client.once('secureConnect', () => {
    if (!client.authorized) throw new Error('server identity was not authenticated')
    trace('connected', client)
    client.write('active')
  })
  client.once('data', () => trace('reply', client))
  const [response] = await once(client, 'data')
  if (response.toString() !== 'active') throw new Error('wrong response')
  const closes = Promise.all([once(client, 'close'), once(server, 'close')])
  server.destroy()
  client.destroy()
  await closes
  for (let turn = 0; turn < 3; turn++) await immediate()
  hook.disable()
  console.log('handles', JSON.stringify(resources.map(({ owner, valid, destroyed }) =>
    [owner.constructor.name, valid, destroyed])))
  console.log('events', JSON.stringify(events.sort()))
  // Keep strong references in resources until after this check. TLSWrap is
  // a JS owner collected separately from the already-closed TLS session.
  if (resources.length !== 2 || resources.some(item => item.destroyed !== 0) ||
      !server.destroyed || !client.destroyed || server._handle || client._handle) {
    throw new Error('TLS handle lifetime mismatch')
  }
  complete = true
}
process.on('exit', () => { if (!complete) process.exitCode = 1 })
main().catch(err => console.error(err.code || err.message))
