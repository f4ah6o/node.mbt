'use strict'
const { createSocket } = require('node:dgram')
const { BlockList } = require('node:net')
const { errorMonitor } = require('node:events')

const address = process.argv[2]
const type = address === '::1' ? 'udp6' : 'udp4'
const other = address === '::1' ? '127.0.0.1' : '::1'
const peer = createSocket(type)
const { port } = peer.bindSync({ address, port: 0 })
const turn = () => new Promise(resolve => setImmediate(resolve))
const close = socket => new Promise(resolve => socket.close(resolve))
let complete = false

function describe(err) {
  return [err.constructor.name, err.name, err.code, err.errno, err.syscall, err.address,
    err.port === port ? 'peer' : err.port, err.port === port ?
      err.message.replace(':' + port, ':peer') : err.message, Object.keys(err)]
}

function outcome(fn) {
  try { return typeof fn() } catch (err) { return describe(err) }
}

async function wrongFamily(mode) {
  const events = []
  const sendBlockList = new BlockList()
  const options = { type, sendBlockList }
  if (mode.includes('blocked')) sendBlockList.addAddress(other, type === 'udp6' ? 'ipv4' : 'ipv6')
  const lookup = mode.startsWith('lookup-')
  if (lookup) options.lookup = (host, family, callback) => {
    events.push(['resolve', host, family])
    process.nextTick(callback, null, other, family === 4 ? 6 : 4)
  }
  const socket = createSocket(options)
  const listeners = () => [socket.listenerCount('listening'), socket.listenerCount('connect'),
    socket.listenerCount(errorMonitor)]
  socket.on('listening', () => events.push(['listening', listeners()]))
  socket.on('connect', () => events.push(['connect', listeners()]))
  socket.on('error', err => events.push(['error', describe(err), listeners()]))
  function callback(err) {
    events.push(['callback', arguments.length, err && describe(err), this === socket, listeners()])
  }
  const target = lookup ? address : other
  const binding = mode.includes('bind')
  try {
    if (!binding) {
      socket.bindSync({ address, port: 0 })
      await turn()
    }
    const result = outcome(() => {
      if (mode === 'bindSync') return socket.bindSync({ address: target, port: 0 })
      if (binding) return socket.bind(0, target, callback)
      if (mode === 'connectSync' || mode === 'blocked') return socket.connectSync(port, target)
      return socket.connect(port, target, callback)
    })
    events.push(['returned', result, listeners()])
    await turn()
    if (binding) socket.bindSync({ address, port: 0 })
    socket.connectSync(port, address)
    events.push(['reused', socket.address().family, socket.remoteAddress().port === port])
    socket.disconnect()
  } finally {
    await close(socket)
  }
  await turn()
  events.push(['closed', listeners(), process._getActiveHandles().includes(socket)])
  console.log(mode, JSON.stringify(events))
}

async function argumentsAndState(stage) {
  const results = []
  for (const args of [[-1], [port, null], [port, 12], [port, address, 'invalid'],
    [port, address, false], [port, address, 0]]) {
    if (stage === 'closed' && args.length === 3) continue
    const socket = createSocket(type)
    try {
      socket.bindSync({ address, port: 0 })
      await turn()
      if (stage === 'closed') await close(socket)
      if (stage === 'connected') socket.connectSync(port, address)
      const result = outcome(() => socket.connect(...args))
      await turn()
      results.push([result, outcome(() => socket.remoteAddress()), socket.listenerCount('connect')])
    } finally {
      if (stage !== 'closed') await close(socket)
    }
  }
  console.log(stage, JSON.stringify(results))
}

async function connectOrder(mode) {
  const events = []
  let reply
  const socket = createSocket({
    type,
    lookup(host, family, callback) {
      events.push('lookup')
      if (mode === 'close-before') socket.close()
      if (mode === 'late') reply = callback
      else callback(mode === 'failure' ? new Error('synthetic') : null, address, family)
      events.push('result')
      if (mode === 'close-after') socket.close()
      if (mode === 'disconnect-after') socket.disconnect()
    },
  })
  socket.on('connect', () => events.push('connect'))
  socket.on('close', () => events.push('close'))
  socket.bindSync({ address, port: 0 })
  await turn()
  socket.connect(port, address, function(err) {
    events.push(['callback', this === socket, arguments.length, err?.message])
  })
  events.push('returned')
  if (reply) { socket.close(); reply(null, address, type === 'udp6' ? 6 : 4) }
  await turn()
  events.push(socket.listenerCount('connect'))
  if (!events.includes('close')) await close(socket)
  await turn()
  if (process._getActiveHandles().includes(socket)) throw new Error('retained socket')
  console.log(mode, JSON.stringify(events))
}

async function main() {
  try {
    for (const mode of ['bindSync', 'bind', 'connectSync', 'connect', 'lookup-bind',
      'lookup-connect', 'blocked', 'lookup-blocked']) await wrongFamily(mode)
    const socket = createSocket({ type, ipv6Only: true })
    try {
      console.log('ipv6Only', JSON.stringify(outcome(() => socket.bindSync({ address, port: 0 }))))
    } finally {
      await close(socket)
    }
    for (const stage of ['open', 'connected', 'closed']) await argumentsAndState(stage)
    for (const mode of ['normal', 'close-before', 'close-after', 'disconnect-after', 'late', 'failure']) {
      await connectOrder(mode)
    }
  } finally {
    await close(peer)
  }
  await turn()
  await turn()
  if (process.getActiveResourcesInfo().includes('UDPWrap')) throw new Error('retained UDPWrap')
  complete = true
}
main().catch(err => { console.error(err); process.exitCode = 1 })
process.on('exit', () => { if (!complete) process.exitCode = 1 })
