'use strict'
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { once } = require('node:events')
const { createServer, connect, Socket } = require('node:net')
const host = process.argv[2]

function receive() {
  const messages = []
  process.on('message', function (msg, socket) {
    messages.push([msg, arguments.length, socket instanceof Socket, socket === undefined])
    if (socket) socket.end(msg)
    if (msg === 'report') process.send(messages, err => {
      assert.equal(err, null)
      process.disconnect()
    })
  })
}

async function exercise(serialization) {
  const tcp = host !== 'plain'
  const server = tcp && createServer()
  const child = fork(__filename, ['child'], { serialization, execPath: process.argv[3] || process.execPath })
  const exited = once(child, 'exit')
  const sources = [], peers = [], endings = [], replies = ['', '']
  const results = [], failures = [], callbacks = []
  function send(msg, handle, callback = (...args) => {
    callbacks.push([msg, args.length, args[0] === null])
  }) {
    results.push([msg, child.send(msg, handle, {}, callback)])
  }
  function invalid() {
    for (const value of [{}, [], true, 'bad']) {
      let error
      try { send('invalid', value) } catch (err) { error = err }
      assert.equal(error?.name, 'TypeError')
      assert.equal(error?.code, 'ERR_INVALID_HANDLE_TYPE')
      failures.push([error.name, error.code])
    }
  }
  let done = false
  try {
    if (tcp) {
      server.listen(0, host)
      await once(server, 'listening')
      for (let i = 0; i < 2; i++) {
        const accepted = once(server, 'connection')
        const source = connect(server.address().port, host)
        sources.push(source)
        const [peer] = await accepted
        peers.push(peer)
        if (source.connecting) await once(source, 'connect')
        peer.on('data', chunk => { replies[i] += chunk })
        endings.push(once(peer, 'end'))
      }
    }
    const report = once(child, 'message')
    invalid()
    send('first', sources[0])
    // Invalid handles must fail at the call site, even while waiting for
    // the first descriptor's acknowledgement. The next send must survive.
    invalid()
    const empty = [false, '', NaN, null, undefined]
    for (let i = 0; i < empty.length; i++) send(i, empty[i])
    send('second', sources[1], {})
    send('ignored-callback', undefined, true)
    send('report')
    const [messages] = await report
    await Promise.all(endings)
    assert.deepEqual(await exited, [0, null])
    done = true
    assert.deepEqual(messages.map(row => row[0]), results.map(row => row[0]))
    assert.deepEqual(messages.filter(row => row[2]).map(row => row[0]), tcp ? ['first', 'second'] : [])
    assert.deepEqual(callbacks.map(row => row[0]), ['first', 0, 1, 2, 3, 4, 'report'])
    if (tcp) assert.deepEqual(replies, ['first', 'second'])
    console.log(serialization, JSON.stringify({ results, failures, callbacks, messages, replies }))
  } finally {
    if (!done && child.connected) child.kill()
    for (const s of [...sources, ...peers]) s.destroy()
    await exited
    if (server.listening) {
      const closed = once(server, 'close')
      server.close()
      await closed
    }
  }
}

if (host === 'child') receive()
else {
  let complete = false
  exercise('json').then(() => exercise('advanced')).then(() => { complete = true },
    err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
