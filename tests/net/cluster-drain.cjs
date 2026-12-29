'use strict'
const assert = require('node:assert/strict')
const cluster = require('node:cluster')
const { once } = require('node:events')
const { connect, createServer } = require('node:net')
const [host, role] = process.argv.slice(2)

function serve() {
  // Keep the IPC disconnect and process exit observable as separate events.
  process.once('disconnect', () => setTimeout(() => {}, 30))
  if (role === 'server') {
    createServer(socket => {
      socket.write('!')
      socket.once('data', data => socket.end(data))
    }).listen(0, host)
  } else {
    process.on('message', () => cluster.worker.disconnect())
    process.send('ready')
  }
}

function start(kind) {
  cluster.setupPrimary({ args: [host, kind] })
  return cluster.fork()
}

async function open(worker) {
  const [address] = await once(worker, 'listening')
  assert.equal(address.address, host)
  assert.ok(address.port > 0 && address.port <= 65535)
  const socket = connect(address.port, host)
  const [data] = await once(socket, 'data')
  assert.equal(String(data), '!')
  const chunks = []
  socket.on('data', chunk => chunks.push(chunk))
  const response = once(socket, 'end').then(() => Buffer.concat(chunks).toString())
  return {socket, response}
}

async function single(kind) {
  const worker = start(kind)
  const events = []
  const note = name => events.push([name, worker.state, worker.isConnected(),
    worker.isDead(), worker.exitedAfterDisconnect, Object.keys(cluster.workers).length])
  const exited = once(worker, 'exit')
  worker.on('disconnect', () => {
    note('disconnect')
    if (kind === 'child') cluster.disconnect(() => note('callback'))
  })
  cluster.once('disconnect', () => note('cluster disconnect'))
  worker.on('exit', () => note('exit'))
  cluster.once('exit', () => note('cluster exit'))
  let active
  if (kind === 'server') active = await open(worker)
  else await once(worker, 'message')
  note('start')
  if (kind === 'child') worker.send('disconnect')
  else {
    if (kind === 'removed') worker.disconnect()
    cluster.disconnect(() => note('callback'))
    if (kind === 'twice') cluster.disconnect(() => note('second'))
  }
  note('return')
  process.nextTick(() => note('tick'))
  if (active) setImmediate(() => {
    note('release')
    active.socket.write('a')
  })
  assert.deepEqual(await exited, [0, null])
  if (active) assert.equal(await active.response, 'a')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(events.filter(row => row[0] === 'callback').length, 1)
  console.log(kind, JSON.stringify(events))
}

async function pair() {
  const events = []
  const server = start('server')
  const active = await open(server)
  const idle = start('idle')
  const note = name => events.push([name, idle.isConnected(), idle.isDead(),
    server.isConnected(), server.isDead(), Object.keys(cluster.workers).length])
  const exited = Promise.all([once(server, 'exit'), once(idle, 'exit')])
  // A live connection must work after the first worker exits.
  idle.on('exit', () => { note('idle exit'); active.socket.write('b') })
  server.on('exit', () => note('server exit'))
  await once(idle, 'message')
  note('start')
  cluster.disconnect(() => note('callback'))
  process.nextTick(() => note('tick'))
  assert.deepEqual(await exited, [[0, null], [0, null]])
  assert.equal(await active.response, 'b')
  assert.equal(events.filter(row => row[0] === 'callback').length, 1)
  console.log('pair', JSON.stringify(events))
}

async function main() {
  if (host === 'ipc') {
    const order = []
    cluster.disconnect(() => order.push('callback'))
    order.push('return')
    process.nextTick(() => order.push('tick'))
    await new Promise(resolve => setImmediate(resolve))
    console.log('empty', JSON.stringify(order))
    for (const kind of ['idle', 'child', 'removed', 'twice']) await single(kind)
  } else {
    await single('server')
    await pair()
  }
}

if (cluster.isWorker) serve()
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
