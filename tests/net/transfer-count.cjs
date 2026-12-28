'use strict'
const { fork } = require('node:child_process')
const { once } = require('node:events')
const { createServer, connect } = require('node:net')
const assert = require('node:assert/strict')
const host = process.argv[2]
const turn = () => new Promise(resolve => setImmediate(resolve))

function receive() {
  const sockets = []
  process.on('message', (msg, socket) => {
    if (msg === 'take') {
      sockets.push(socket)
      socket.pause()
      process.send('held')
    } else if (msg === 'release') {
      const current = sockets.shift()
      current.once('close', () => process.send('released'))
      current.end('delivered')
      current.resume()
    } else if (msg === 'stop') {
      for (const current of sockets) current.destroy()
      process.disconnect()
    } else {
      process.send(msg)
    }
  })
}

function count(server) {
  return new Promise((resolve, reject) => {
    const result = server.getConnections((err, value) => err ? reject(err) : resolve(value))
    assert.equal(result, server)
  })
}

async function handoff(mode) {
  const server = createServer({ pauseOnConnect: true })
  const child = fork(__filename, ['child'], {
    execPath: process.argv[3] || process.execPath,
    serialization: mode === 'advanced' ? 'advanced' : 'json',
  })
  const exited = once(child, 'exit')
  const clients = [], sources = [], replies = []
  const listeners = () => [child.listenerCount('disconnect'), child.listenerCount('internalMessage')]
  const initial = listeners()
  let closed = 0
  server.on('close', () => closed++)
  function request(message, socket) {
    const reply = once(child, 'message')
    child.send(message, socket, { keepOpen: mode === 'keep' })
    return reply
  }
  try {
    server.listen({ host, port: 0 })
    await once(server, 'listening')
    const observations = []
    for (let i = 0; i < 2; i++) {
      const connection = once(server, 'connection')
      const client = connect(server.address().port, host)
      clients.push(client)
      replies[i] = ''
      client.on('data', bytes => { replies[i] += bytes.toString() })
      const [source] = await connection
      sources.push(source)
      assert.deepEqual(await request('take', source), ['held', undefined])
      observations.push([await count(server), server._connections])
    }
    if (mode === 'keep') {
      for (const socket of sources) socket.destroy()
      await turn()
    }
    observations.push([await count(server), server._connections])
    const drained = once(server, 'close')
    server.close()
    // This round trip puts the close request ahead of our observation.
    assert.deepEqual(await request('barrier'), ['barrier', undefined])
    observations.push([closed, server._connections])
    if (mode !== 'disconnect') {
      assert.deepEqual(await request('release'), ['released', undefined])
      observations.push([await count(server), closed, server._connections])
      assert.deepEqual(await request('release'), ['released', undefined])
      await drained
      observations.push([await count(server), closed, server._connections])
      assert.deepEqual(replies, ['delivered', 'delivered'])
      assert.deepEqual(listeners(), initial)
    }
    child.send('stop')
    assert.deepEqual(await exited, [0, null])
    await drained
    await turn()
    await turn()
    const active = process._getActiveHandles()
    if (sources.some(socket => active.includes(socket))) throw new Error('sender retained a transferred socket')
    console.log(mode, JSON.stringify([observations, closed, replies]))
  } finally {
    for (const socket of clients) socket.destroy()
    for (const socket of sources) socket.destroy()
    if (server.listening) server.close()
    if (child.connected) child.send('stop')
    await exited
  }
}

async function main() {
  for (const mode of ['json', 'advanced', 'keep', 'disconnect']) await handoff(mode)
}

if (host === 'child') receive()
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
