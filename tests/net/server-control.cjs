'use strict'
const net = require('node:net')
const events = require('node:events')
const { once, getEventListeners, captureRejectionSymbol } = events
const turn = () => new Promise(resolve => setImmediate(resolve))
const host = '127.0.0.1'

async function cancel(phase, manual) {
  const controller = new AbortController()
  const { signal } = controller
  const server = net.createServer()
  const order = []
  signal.addEventListener('abort', event => {
    order.push('first')
    event.stopImmediatePropagation()
  })
  server.on('listening', () => { order.push('listening') })
  server.on('close', () => { order.push('close') })
  function record(label) {
    order.push([label, getEventListeners(signal, 'abort').length,
      server.listenerCount('close'), server.listening,
      server.address() !== null, server._connections])
  }
  if (phase === 'pre') controller.abort()
  server.listen({ host, port: 0, signal })
  record('start')
  if (phase === 'open' || phase === 'connected') await once(server, 'listening')
  let peer, client
  if (phase === 'connected') {
    const incoming = once(server, 'connection')
    client = net.connect({ host, port: server.address().port })
    await once(client, 'connect')
    peer = (await incoming)[0]
  }
  if (manual) server.close()
  else controller.abort()
  record('immediate')
  await turn()
  record('after')
  // A missed signal should fail the comparison without leaving a listener.
  if (server.listening) server.close()
  if (peer) {
    const closed = once(server, 'close')
    const response = once(client, 'data')
    peer.end('draining')
    order.push((await response)[0].toString())
    await closed
    record('drained')
    client.destroy()
  }
  await turn()
  if (manual) controller.abort()
  await turn()
  record('final')
  console.log(phase, manual, JSON.stringify(order))
}

async function relisten() {
  const controller = new AbortController()
  const { signal } = controller
  const server = net.createServer()
  const order = []
  signal.addEventListener('abort', () => { order.push('user') })
  server.on('close', () => { order.push('close') })
  server.listen({ host, port: 0, signal })
  server.close()
  server.listen({ host, port: 0 })
  await once(server, 'listening')
  controller.abort()
  await turn()
  order.push(server.listening, getEventListeners(signal, 'abort').length)
  if (server.listening) await new Promise(resolve => server.close(resolve))
  console.log('relisten', JSON.stringify(order))
}

// Keep this additional observation separate from the differential suite.
// A stale registration must never close a newer listener or remove its signal.
async function generations(closeFirst) {
  const previous = new AbortController()
  const current = new AbortController()
  const server = net.createServer()
  const order = []
  function record(label) {
    order.push([label, server.listening,
      getEventListeners(previous.signal, 'abort').length,
      getEventListeners(current.signal, 'abort').length])
  }
  server.on('close', () => { order.push('close') })
  server.listen({ host, port: 0, signal: previous.signal })
  if (closeFirst) server.close()
  server.listen({ host, port: 0, signal: current.signal })
  await once(server, 'listening')
  record('ready')
  previous.abort()
  await turn()
  record('previous')
  current.abort()
  await turn()
  record('current')
  if (server.listening) await new Promise(resolve => server.close(resolve))
  console.log('generations', closeFirst, JSON.stringify(order))
}

async function admission(address, limit, blocked) {
  const order = []
  const blockList = new net.BlockList()
  if (blocked) blockList.addAddress(address, 'ipv' + net.isIP(address))
  const check = blockList.check
  blockList.check = function(ip, family) {
    order.push(['check', ip, family])
    return check.call(this, ip, family)
  }
  const server = net.createServer({ blockList, allowHalfOpen: 1 })
  let peerClosed
  server.maxConnections = limit
  server.on('drop', info => {
    order.push(['drop', Object.getPrototypeOf(info) === null, Object.keys(info),
      info.localAddress, info.localFamily, info.localPort === server.address().port,
      info.remoteAddress, info.remoteFamily, info.remotePort > 0])
  })
  server.on('connection', peer => {
    order.push(['accepted', peer.server === server, peer._server === server, peer.allowHalfOpen])
    peerClosed = once(peer, 'close')
    peer.end()
  })
  server.listen({ host: address, port: 0 })
  await once(server, 'listening')
  const client = new net.Socket()
  order.push(['client', client.server === null, client._server === null, server.allowHalfOpen])
  const closed = once(client, 'close')
  client.connect({ host: address, port: server.address().port })
  await closed
  // Count after both endpoints have closed. FIN ordering is observed separately.
  if (peerClosed) await peerClosed
  const count = await new Promise((resolve, reject) => {
    server.getConnections((err, n) => err ? reject(err) : resolve(n))
  })
  await new Promise(resolve => server.close(resolve))
  console.log('admission', address, limit, blocked, count, JSON.stringify(order))
}

async function rejections() {
  events.captureRejections = true
  const server = net.createServer()
  const marker = new Error('listener failed')
  const order = []
  const hook = server[captureRejectionSymbol]
  order.push(typeof hook, hook?.length)
  server.on('error', err => { order.push(['server', err === marker]) })
  server.on('probe', async () => { throw marker })
  server.emit('probe')
  await turn()
  server.on('connection', async socket => {
    socket.on('error', err => { order.push(['socket', err === marker]) })
    throw marker
  })
  server.listen({ host, port: 0 })
  await once(server, 'listening')
  const incoming = once(server, 'connection')
  const client = net.connect({ host, port: server.address().port })
  client.on('error', err => { order.push(['client', err.code]) })
  const [peer] = await incoming
  await turn()
  order.push(server.listening, peer.destroyed)
  peer.destroy()
  client.destroy()
  await new Promise(resolve => server.close(resolve))
  console.log('rejections', JSON.stringify(order))
}

async function run() {
  if (process.argv[2] === 'admission') {
    for (const limit of [0, 1]) for (const blocked of [false, true]) {
      await admission(process.argv[3], limit, blocked)
    }
    return
  }
  if (process.argv[2] === 'rejections') return rejections()
  if (process.argv[2] === 'generations') {
    await generations(false)
    await generations(true)
    return
  }
  const server = net.createServer()
  try { server.listen({ host, port: 0, signal: { aborted: false } }) }
  catch (err) { console.log('signal', err.name, err.code, err.message) }
  finally { server.close() }
  await cancel('pre', false)
  await cancel('pending', false)
  for (const manual of [false, true]) {
    await cancel('open', manual)
    await cancel('connected', manual)
  }
  await relisten()
}
let done = false
run().then(() => { done = true }, err => console.error(err.code || err.message))
process.on('exit', () => { if (!done) process.exitCode = 1 })
