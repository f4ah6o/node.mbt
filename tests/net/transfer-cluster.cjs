'use strict'
const assert = require('node:assert/strict')
const cluster = require('node:cluster')
const { fork } = require('node:child_process')
const { readSync } = require('node:fs')
const { createServer, connect } = require('node:net')
const host = process.argv[2]

if (host === 'receiver') {
  // Keep the worker's first transfer pending until the primary has
  // observed the admission decision for a second connection.
  const gate = Buffer.alloc(1)
  assert.equal(readSync(0, gate, 0, 1, null), 1)
  assert.equal(gate[0], 33)
  process.on('message', (msg, socket) => {
    assert.equal(msg, 'take')
    socket.end('first')
    socket.resume()
  })
} else if (cluster.isPrimary) {
  const worker = cluster.fork()
  const replies = ['', '']
  let port, drained = false, complete = false
  worker.once('listening', endpoint => {
    port = endpoint.port
    request(0)
  })
  function request(index) {
    const socket = connect(port, host)
    socket.on('data', part => { replies[index] += part })
    socket.on('end', () => {
      if (index === 1) worker.send('release')
    })
  }
  worker.on('message', msg => {
    if (msg === 'ready') request(1)
    else if (msg === 'drained') {
      drained = true
      cluster.disconnect()
    }
  })
  worker.once('exit', (code, signal) => {
    assert.deepEqual([code, signal, drained], [0, null, true])
    assert.deepEqual(replies, ['first', 'second'])
    console.log(JSON.stringify({ code, signal, drained, replies }))
    complete = true
  })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
} else {
  const receiver = fork(__filename, ['receiver'], {
    stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
  })
  const server = createServer({ pauseOnConnect: true })
  server.maxConnections = 1
  let transferred = false
  server.on('connection', socket => {
    if (!transferred) {
      transferred = true
      receiver.send('take', socket)
      process.send('ready')
    } else {
      socket.end('second')
      socket.resume()
    }
  })
  server.listen(0, host)
  process.on('message', msg => {
    if (msg !== 'release') return
    server.close(() => receiver.disconnect())
    receiver.stdin.end('!')
  })
  receiver.once('exit', (code, signal) => {
    assert.equal(code, 0)
    assert.equal(signal, null)
    process.send('drained')
  })
}
