'use strict'
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { once } = require('node:events')
const { Socket, createServer } = require('node:net')
const host = process.argv[2]
const turn = () => new Promise(resolve => setImmediate(resolve))

function receive() {
  process.on('message', (msg, socket) => {
    if (msg === 'stop') return process.disconnect()
    const initial = [socket instanceof Socket, socket.bytesRead, socket.bytesWritten,
      !!socket.server, !!socket._handle]
    socket.write('child', err => {
      if (err) throw err
      // Transfer the same connection a second time in the opposite direction.
      process.send(['return', initial], socket)
    })
  })
}

async function main() {
  const server = createServer()
  const child = fork(__filename, ['child'], { execPath: process.argv[3] || process.execPath })
  const exited = once(child, 'exit')
  const events = []
  let source, peer, returned
  let generated = 0
  try {
    server.listen(0, host)
    await once(server, 'listening')
    const connection = once(server, 'connection')
    const handback = once(child, 'message')
    source = new Socket({ onread: {
      buffer() { generated++; return Buffer.alloc(8) },
      callback(n, buf) {
        events.push(['read', n, buf.subarray(0, n).toString(), this === source])
        child.send('take', this)
        events.push(['sent', this.pending, !!this._handle, this.bytesRead, this.timeout])
        return false
      },
    } })
    source.on('error', err => events.push(['failure', err.code]))
    source.on('close', (...args) => events.push(['close', ...args]))
    source.connect(server.address().port, host)
    peer = (await connection)[0]
    const response = once(peer, 'data')
    peer.write('a')
    const [message, received] = await handback
    returned = received
    assert.equal((await response)[0].toString(), 'child')
    events.push(message)
    const final = once(returned, 'data')
    peer.write('b')
    assert.equal((await final)[0].toString(), 'b')
    const reply = once(peer, 'data')
    returned.write('parent')
    assert.equal((await reply)[0].toString(), 'parent')
    returned.destroy()
    await turn()
    events.push(['held', generated, source.destroyed, source.pending, source.bytesRead, source.bytesWritten])
    source.destroy()
    child.send('stop')
    assert.deepEqual(await exited, [0, null])
    await turn()
    await turn()
    const active = process._getActiveHandles()
    events.push(['active', active.includes(source), active.includes(returned)])
    console.log(JSON.stringify(events))
  } finally {
    source?.destroy()
    peer?.destroy()
    returned?.destroy()
    if (server.listening) server.close()
    if (child.connected) child.send('stop')
    await exited
  }
}

if (host === 'child') receive()
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
