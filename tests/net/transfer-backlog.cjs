'use strict'
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { once } = require('node:events')
const { createServer, connect, Socket } = require('node:net')
const host = process.argv[2]
const turn = () => new Promise(resolve => setImmediate(resolve))

function receive() {
  process.on('message', (msg, socket) => {
    if (msg === 'finish') return process.disconnect()
    process.send('first')
    process.send('returned', socket)
    process.send('last')
    // This separate event can arrive with no public message listener.
    process.send({ cmd: 'NODE_BACKLOG_BARRIER' })
  })
}

async function transfer(serialization, when) {
  const tcp = host !== 'plain'
  const server = tcp && createServer({ pauseOnConnect: true })
  const child = fork(__filename, ['child'], { serialization, execPath: process.argv[3] || process.execPath })
  const exited = once(child, 'exit')
  const disconnected = once(child, 'disconnect')
  const messages = []
  let source, peer, returned
  function message(msg, socket) {
    messages.push([msg, socket instanceof Socket, child.connected])
    if (socket) returned = socket
    if (msg === 'last' && child.connected) child.send('finish')
  }
  try {
    if (tcp) {
      server.listen(0, host)
      await once(server, 'listening')
      const accepted = once(server, 'connection')
      source = connect(server.address().port, host)
      peer = (await accepted)[0]
      if (source.connecting) await once(source, 'connect')
    }
    if (when === 'before') child.on('message', message)
    child.on('internalMessage', msg => {
      if (msg.cmd !== 'NODE_BACKLOG_BARRIER') return
      if (when === 'late') child.on('message', message)
      if (when === 'after') child.send('finish')
    })
    child.send('start', source)
    await disconnected
    if (when === 'after') child.on('message', message)
    assert.deepEqual(await exited, [0, null])
    await turn()
    await turn()
    if (when === 'after') assert.deepEqual(messages, [])
    else {
      assert.deepEqual(messages, [['first', false, true], ['returned', tcp, true], ['last', false, true]])
      if (tcp) {
        // The listener owns the socket even after the IPC channel is gone.
        const data = once(returned, 'data')
        peer.write('ok')
        assert.equal((await data)[0].toString(), 'ok')
      }
    }
    console.log(serialization, when, JSON.stringify(messages))
  } finally {
    if (child.connected) child.send('finish')
    await exited
    returned?.destroy()
    source?.destroy()
    peer?.destroy()
    if (server.listening) {
      const closed = once(server, 'close')
      server.close()
      await closed
    }
  }
}

async function main() {
  for (const mode of ['json', 'advanced']) {
    for (const when of ['before', 'late', 'after']) await transfer(mode, when)
  }
}

if (host === 'child') receive()
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
