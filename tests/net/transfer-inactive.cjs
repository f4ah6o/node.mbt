'use strict'
const assert = require('node:assert/strict')
const { Socket, createServer, connect } = require('node:net')
const { once } = require('node:events')
const { fork } = require('node:child_process')
const host = process.argv[2]
const turn = () => new Promise(resolve => setImmediate(resolve))

function receive() {
  const messages = [], held = []
  process.on('message', function(msg, socket) {
    if (msg === 'stop') {
      for (const current of held) current.destroy()
      process.disconnect()
      return
    }
    messages.push([msg, arguments.length, socket === undefined, socket instanceof Socket])
    if (socket) {
      socket.pause()
      held.push(socket)
    }
    if (msg === 'report') process.send(messages)
  })
}

async function transfer(serialization) {
  const server = createServer({ pauseOnConnect: true })
  const child = fork(__filename, ['child'], { serialization, execPath: process.argv[3] || process.execPath })
  const exited = once(child, 'exit')
  const pairs = [], callbacks = [], results = []
  const send = (msg, handle) => {
    results.push(child.send(msg, handle, (...args) => {
      callbacks.push([msg, args.length, args[0] === null, args[0]?.code])
    }))
  }
  const blank = new Socket(), dead = new Socket()
  const closed = once(dead, 'close')
  dead.destroy()
  await closed
  try {
    server.listen(0, host)
    await once(server, 'listening')
    for (let i = 0; i < 2; i++) {
      const connection = once(server, 'connection')
      const client = connect(server.address().port, host)
      client.resume()
      const [source] = await connection
      pairs.push({ client, source })
    }
    const first = pairs[0].source, second = pairs[1].source
    const ready = once(child, 'message')
    send('idle', blank)
    send('dead', dead)
    send('live', first)
    // These messages wait for the ACK of the only live transfer. By
    // dispatch time neither socket has a descriptor available any more.
    send('again', first)
    send('canceled', second)
    second.destroy()
    send('plain')
    send('report')
    callbacks.push('synchronous')
    process.nextTick(() => callbacks.push('tick'))
    setImmediate(() => callbacks.push('immediate'))
    const [messages, other] = await ready
    callbacks.push('reply')
    const secondReady = once(child, 'message')
    send('after', first)
    send('report')
    const [after] = await secondReady
    callbacks.push('reply2')
    const done = once(server, 'close')
    server.close()
    child.send('stop')
    await done
    assert.deepEqual(await exited, [0, null])
    await turn()
    await turn()
    const active = process._getActiveHandles()
    const retained = [first, second, blank, dead].map(s => active.includes(s))
    assert.deepEqual(retained, [false, false, false, false])
    assert.equal(callbacks.filter(Array.isArray).length, results.length)
    assert.equal(messages.filter(msg => msg[3]).length, 1)
    console.log(serialization, JSON.stringify({
      results, callbacks, messages, other: other === undefined, after: after.slice(messages.length), retained,
    }))
  } finally {
    for (const { client, source } of pairs) {
      source.destroy()
      client.destroy()
    }
    blank.destroy()
    if (child.connected) child.send('stop')
    if (server.listening) server.close()
    await exited
  }
}

async function main() {
  for (const mode of ['json', 'advanced']) await transfer(mode)
}

if (host === 'child') receive()
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
