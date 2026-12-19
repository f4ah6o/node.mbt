'use strict'
const hooks = require('node:async_hooks')
const net = require('node:net')
const dgram = require('node:dgram')
const { once } = require('node:events')
const { setImmediate: immediate } = require('node:timers/promises')
const storage = new hooks.AsyncLocalStorage()
const loopback = '127.0.0.1'
const resources = new Map()
const tracked = []
const seen = []
const hook = hooks.createHook({
  init(id, type, trigger, owner) {
    resources.set(id, { type, trigger })
    if (!['TCPWRAP', 'TCPSERVERWRAP', 'TCPCONNECTWRAP', 'UDPWRAP', 'UDPSENDWRAP'].includes(type)) return
    const valid = owner.getAsyncId?.() === id && owner.getProviderType?.() === hooks.asyncWrapProviders[type]
    tracked.push({ id, type, trigger, owner, valid, destroyed: 0 })
  },
  destroy(id) {
    const item = tracked.find(entry => entry.id === id)
    if (item) item.destroyed++
  },
})
function typeOf(id) { return resources.get(id)?.type || 'root' }
function record(label) {
  const id = hooks.executionAsyncId()
  const item = tracked.find(entry => entry.id === id)
  seen.push([label, storage.getStore(), typeOf(id), typeOf(hooks.triggerAsyncId()),
    item && item.owner === hooks.executionAsyncResource()])
}
function identify(label, owner) {
  const item = tracked.find(entry => entry.owner.owner === owner)
  seen.push([label, item?.type, owner instanceof dgram.Socket || owner._handle === item?.owner])
}

async function offline() {
  const udp = storage.run('datagram', () => dgram.createSocket('udp4'))
  identify('udp owner', udp)
  udp.once('close', () => record('udp close'))
  const closed = once(udp, 'close')
  storage.run('caller', () => udp.close())
  const peer = storage.run('client', () => net.createConnection({
    host: 'localhost', port: 0,
    lookup(host, options, done) {
      record('lookup')
      process.nextTick(done, Object.assign(new Error('synthetic lookup failure'), { code: 'ENOTFOUND' }))
    },
  }))
  identify('tcp owner', peer)
  peer.once('lookup', () => record('lookup done'))
  peer.once('error', () => record('tcp error'))
  await new Promise(resolve => peer.once('close', () => { record('tcp close'); resolve() }))
  await closed
}

async function tcp() {
  const server = net.createServer(socket => {
    identify('accepted owner', socket)
    record('connection')
    socket.once('data', bytes => {
      record('accepted data')
      if (bytes.toString() !== 'A') throw new Error('request missing')
      socket.end('B')
    })
    socket.once('close', () => record('accepted close'))
  })
  server.once('listening', () => record('listening'))
  storage.run('listener', () => server.listen(0, loopback))
  await once(server, 'listening')
  identify('server owner', server)
  const peer = storage.run('client', () => net.createConnection(server.address().port, loopback))
  identify('client owner', peer)
  peer.once('connect', () => { record('connect'); peer.write('A') })
  peer.once('data', bytes => {
    record('client data')
    if (bytes.toString() !== 'B') throw new Error('reply missing')
  })
  peer.once('close', () => record('client close'))
  await once(peer, 'close')
  server.once('close', () => record('server close'))
  server.close()
  await once(server, 'close')
}

async function udp() {
  const sockets = []
  for (const label of ['recipient', 'sender']) {
    const socket = storage.run(label, () => dgram.createSocket('udp4'))
    identify(label + ' owner', socket)
    storage.run(label + ' bind', () => socket.bind(0, loopback))
    await once(socket, 'listening')
    sockets.push(socket)
  }
  const [recipient, sender] = sockets
  recipient.once('message', () => record('datagram'))
  storage.run('request', () => sender.send('ok', recipient.address().port, loopback))
  const [message] = await once(recipient, 'message')
  if (message.toString() !== 'ok') throw new Error('datagram missing')
  async function transmit(label, data, ...destination) {
    const incoming = once(recipient, 'message')
    let returned = false
    const outgoing = new Promise((resolve, reject) => storage.run(label, () => {
      sender.send(data, ...destination, (err, count) => {
        if (err) return reject(err)
        if (!returned) return reject(new Error('send callback must be asynchronous'))
        record(label)
        resolve(count)
      })
      seen.push([label + ' queue', sender.getSendQueueSize(), sender.getSendQueueCount()])
    }))
    returned = true
    const [count, [bytes]] = await Promise.all([outgoing, incoming])
    if (count !== data.length || !bytes.equals(data)) throw new Error('send completion mismatch')
  }
  await transmit('send', Buffer.from('udp'), recipient.address().port, loopback)
  sender.connect(recipient.address().port, loopback)
  await once(sender, 'connect')
  await transmit('connected send', Buffer.from([0, 255, 97, 10]))
  await transmit('empty send', Buffer.alloc(0))
  for (const socket of sockets) {
    socket.once('close', () => record(socket === recipient ? 'recipient close' : 'sender close'))
    storage.run('caller', () => socket.close())
    await once(socket, 'close')
  }
}

let complete = false
async function main() {
  hook.enable()
  await ({ offline, tcp, udp })[process.argv[2]]()
  // Native close and async_hooks destroy notifications run in separate turns.
  for (let turn = 0; turn < 3; turn++) await immediate()
  hook.disable()
  const handles = tracked.map(({ type, trigger, owner, valid, destroyed }) =>
    [type, typeOf(trigger), owner.constructor.name, valid, destroyed])
  // Independent sockets may finish in either order. Ownership, trigger IDs,
  // context stores and a single destroy per resource are deterministic.
  console.log('handles', JSON.stringify(handles.sort()))
  console.log('events', JSON.stringify(seen.sort()))
  if (!tracked.length || tracked.some(item => item.destroyed !== 1)) throw new Error('handle lifetime mismatch')
  complete = true
}
process.on('exit', () => { if (!complete) process.exitCode = 1 })
main().catch(err => console.error(err.code || err.message))
