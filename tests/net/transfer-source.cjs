'use strict'
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { once } = require('node:events')
const { connect, createServer } = require('node:net')
const host = process.argv[2]
const turn = () => new Promise(resolve => setImmediate(resolve))

function receive() {
  let held
  process.on('message', (message, socket) => {
    if (message === 'hold') {
      held = socket
      held.pause()
      process.send('held')
    } else if (message === 'done') {
      held.once('close', () => process.send('released'))
      held.end('bye')
      held.resume()
    } else if (message === 'stop') {
      held?.destroy()
      process.disconnect()
    }
  })
}

function shape(socket) {
  return [socket.destroyed, socket.readable, socket.writable, socket.readyState,
    socket.connecting, socket.pending, !!socket._handle, socket.localAddress,
    socket.remoteAddress, !!socket.server, socket.bytesRead, socket.bytesWritten,
    socket.timeout, socket.listenerCount('timeout')]
}

async function transfer(mode) {
  const server = createServer({ pauseOnConnect: true })
  const child = fork(__filename, ['child'], { execPath: process.argv[3] || process.execPath })
  const exited = once(child, 'exit')
  const events = [], samples = []
  let client, source, second
  try {
    server.listen(0, host)
    await once(server, 'listening')
    const connected = once(server, 'connection')
    client = connect(server.address().port, host)
    const complete = once(client, 'end')
    let data = ''
    client.on('data', chunk => { data += chunk })
    source = (await connected)[0]
    const input = once(source, 'data')
    source.resume()
    client.write('payload')
    assert.equal((await input)[0].toString(), 'payload')
    source.pause()
    await new Promise(resolve => source.write('ok', resolve))
    source.setTimeout(12345, () => events.push(['timeout']))
    source.on('close', (...args) => events.push(['close', ...args]))
    source.on('error', err => events.push(['error', err.code]))
    const ready = once(child, 'message')
    samples.push(shape(source))
    child.send('hold', source, { keepOpen: mode === 'keep' })
    samples.push(shape(source), server._connections)

    // Exercise the original JS object before dispatching any ACK or
    // completion from the child. A second connection has its own lifetime.
    if (mode === 'destroy') source.destroy()
    if (mode === 'write') source.write('extra', err => events.push(['write', err?.code]))
    if (mode === 'end') source.end(err => events.push(['end', err?.code]))
    if (mode === 'reuse') {
      const accepted = once(server, 'connection')
      const reconnected = once(source, 'connect')
      source.connect(server.address().port, host)
      second = (await accepted)[0]
      await reconnected
      const received = once(source, 'data')
      source.resume()
      second.write('new')
      assert.equal((await received)[0].toString(), 'new')
    }
    assert.equal((await ready)[0], 'held')
    await turn()
    samples.push(shape(source), events.slice())
    if (mode === 'keep') source.destroy()
    const released = once(child, 'message')
    child.send('done')
    assert.equal((await released)[0], 'released')
    await complete
    assert.equal(data, 'okbye')
    await turn()
    samples.push(shape(source), events.slice())
    source.destroy()
    await turn()
    await turn()
    samples.push(shape(source), events.slice())
    child.send('stop')
    assert.deepEqual(await exited, [0, null])
    assert.equal(process._getActiveHandles().includes(source), false)
    console.log(mode, JSON.stringify(samples))
  } finally {
    source?.destroy()
    second?.destroy()
    client?.destroy()
    if (server.listening) server.close()
    if (child.connected) child.send('stop')
    await exited
  }
}

async function main() {
  for (const mode of ['detach', 'keep', 'destroy', 'write', 'end', 'reuse']) await transfer(mode)
}

if (host === 'child') receive()
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
