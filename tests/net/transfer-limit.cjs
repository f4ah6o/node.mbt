'use strict'
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { once } = require('node:events')
const { readSync } = require('node:fs')
const { createServer, connect } = require('node:net')
const host = process.argv[2]
const turn = () => new Promise(resolve => setImmediate(resolve))

function receive() {
  // Leave transfers unacknowledged until every connection attempt has
  // reached the parent's admission check.
  const gate = Buffer.alloc(1)
  assert.equal(readSync(0, gate, 0, 1, null), 1)
  assert.equal(gate[0], 33)
  const held = []
  process.on('message', (msg, socket) => {
    if (msg === 'take') {
      socket.pause()
      held.push(socket)
    } else if (msg === 'count') process.send(held.length)
    else if (msg === 'release') {
      for (const current of held) current.destroy()
      process.send('released')
    } else if (msg === 'stop') process.disconnect()
  })
}

function count(server) {
  return new Promise((resolve, reject) => {
    server.getConnections((err, value) => err ? reject(err) : resolve(value))
  })
}

async function transfer(mode) {
  const server = createServer({ pauseOnConnect: true })
  server.maxConnections = 1
  const child = fork(__filename, ['child'], {
    execPath: process.argv[3] || process.execPath,
    stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  const clients = [], local = [], moved = [], events = [], observations = []
  let done
  server.on('drop', info => {
    events.push(['drop', info.localAddress, info.remoteAddress])
    done()
  })
  server.on('connection', socket => {
    if (clients.length === 1 || (clients.length === 2 && mode === 'queue')) {
      child.send('take', socket, { keepOpen: mode === 'keep' })
      if (mode === 'keep') local.push(socket)
      else moved.push(socket)
    } else local.push(socket)
    events.push(['accepted', !!socket._handle])
    done()
  })
  try {
    server.listen(0, host)
    await once(server, 'listening')
    for (let i = 0; i < 3; i++) {
      const admission = new Promise(resolve => { done = resolve })
      const client = connect(server.address().port, host)
      client.resume()
      clients.push(client)
      await admission
      observations.push(server._connections)
    }
    const seen = once(child, 'message')
    child.send('count')
    child.stdin.end('!')
    const [received] = await seen
    observations.push([received, server._connections, await count(server)])
    for (const socket of local) socket.destroy()
    const closed = once(server, 'close')
    server.close()
    const freed = once(child, 'message')
    child.send('release')
    assert.equal((await freed)[0], 'released')
    await closed
    child.send('stop')
    assert.deepEqual(await exited, [0, null])
    await turn()
    await turn()
    const active = process._getActiveHandles()
    assert.equal(moved.some(socket => active.includes(socket)), false)
    console.log(mode, JSON.stringify([events, observations]))
  } finally {
    for (const socket of [...clients, ...local, ...moved]) socket.destroy()
    if (server.listening) server.close()
    if (child.connected) {
      child.stdin.end()
      child.disconnect()
    }
    await exited
  }
}

async function main() {
  for (const mode of ['move', 'keep', 'queue']) await transfer(mode)
}

if (host === 'child') receive()
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
