'use strict'
const { once, getEventListeners } = require('node:events')
const fs = require('node:fs')
const net = require('node:net')
const { promisify } = require('node:util')
const host = process.argv[2]
const turn = () => new Promise(resolve => setImmediate(resolve))
function status(fn) {
  try { return ['ok', fn()] }
  catch (err) { return [err.name, err.code, err.message] }
}
function descriptor(fd) {
  try { return fs.fstatSync(fd).isSocket() }
  catch (err) { return err.code }
}
async function bindings() {
  const proto = net.BoundSocket.prototype
  for (const method of ['fd', 'address', 'close', Symbol.dispose]) {
    for (const receiver of [null, Object.create(proto)]) {
      console.log(String(method), JSON.stringify(status(() => proto[method].call(receiver))))
    }
  }
  for (const mode of ['close', 'dispose', 'shadow', 'adopt']) {
    const owner = new net.BoundSocket({ host, port: 0 })
    const fd = owner.fd()
    if (descriptor(fd) !== true) throw new Error('missing TCP reservation')
    let calls = 0, server
    try {
      if (mode === 'shadow') owner.close = () => { calls++ }
      if (mode === 'close') owner.close()
      if (mode === 'adopt') {
        server = net.createServer()
        server.listen(owner)
        await once(server, 'listening')
      }
      owner[Symbol.dispose]()
      const first = descriptor(fd)
      owner[Symbol.dispose]()
      await turn()
      console.log(mode, first, descriptor(fd), calls, JSON.stringify(status(() => owner.fd() >= 0)))
    } finally {
      if (server) await server[Symbol.asyncDispose]()
      else if (descriptor(fd) === true) proto.close.call(owner)
    }
    if (descriptor(fd) !== 'EBADF') throw new Error('descriptor retained after disposal')
  }
}
async function dispose(mode) {
  const server = net.createServer()
  const original = server.close
  const events = []
  const closed = () => events.push('close')
  const { signal } = new AbortController()
  const listener = () => events.push('abort')
  const fail = Object.assign(new Error('intentional'), { code: 'ERR_SERVER_NOT_RUNNING' })
  signal.addEventListener('abort', listener)
  server.on('close', closed)
  server.listen({ host, port: 0, signal })
  await once(server, 'listening')
  try {
    if (mode === 'closed') await new Promise(resolve => original.call(server, resolve))
    server.close = function (cb) {
      events.push(['normal', this === server])
      if (mode === 'failed') { cb(fail); return this }
      if (mode === 'throw') throw fail
      return original.call(this, cb)
    }
    if (mode.endsWith('custom')) server.close[promisify.custom] = function () {
      events.push(['custom', this === server])
      if (mode === 'failed-custom') return Promise.reject(fail)
      return new Promise(resolve => original.call(this, resolve))
    }
    try {
      const done = server[Symbol.asyncDispose]()
      if (mode === 'twice') server[Symbol.asyncDispose]().then(() => events.push('second'))
      done.then(() => events.push('first'), () => events.push('rejection'))
      Promise.resolve().then(() => events.push('microtask'))
      await done
      events.push('after')
    } catch (err) { events.push(['error', err === fail, err.code]) }
    await turn()
    console.log(mode, server.listening, JSON.stringify(events))
  } finally {
    if (server.listening) await new Promise(resolve => original.call(server, resolve))
  }
  const retained = getEventListeners(signal, 'abort')
  if (retained.length !== 1 || retained[0] !== listener ||
      server.listenerCount('close') !== 1 || server.listeners('close')[0] !== closed) {
    throw new Error('disposal changed user listeners or left a stale registration')
  }
}
async function drain() {
  const server = net.createServer()
  const events = []
  server.on('close', () => events.push('closed'))
  server.listen(0, host)
  await once(server, 'listening')
  const incoming = once(server, 'connection')
  const client = net.connect({ host, port: server.address().port })
  try {
    await once(client, 'connect')
    const [peer] = await incoming
    const pending = server[Symbol.asyncDispose]().then(() => events.push('disposed'))
    await turn()
    console.log('waiting', server.listening, server._connections, JSON.stringify(events))
    const data = []
    client.on('data', chunk => data.push(chunk))
    const closed = once(client, 'close')
    peer.end('drain')
    await Promise.all([pending, closed])
    console.log('drained', Buffer.concat(data).toString(), server._connections, JSON.stringify(events))
  } finally {
    client.destroy()
    if (server.listening) await server[Symbol.asyncDispose]()
  }
}
async function run() {
  await bindings()
  for (const mode of ['normal', 'custom', 'failed', 'failed-custom', 'throw', 'closed', 'twice']) {
    await dispose(mode)
  }
  await drain()
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
