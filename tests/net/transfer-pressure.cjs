'use strict'
const assert = require('node:assert/strict')
const { Socket, createServer, connect } = require('node:net')
const { once } = require('node:events')
const { fork } = require('node:child_process')
const { readSync } = require('node:fs')
const host = process.argv[2], mode = process.argv[3]
const turn = () => new Promise(resolve => setImmediate(resolve))
const large = 'abc'.repeat(350000)
const chunk = 'd'.repeat(4096)

function payload(kind) {
  if (kind === 'large' || kind === 'bulk') return large
  return kind === 'load' ? chunk : ''
}

function receive() {
  // Hold the reader until the parent has submitted the complete batch.
  const gate = Buffer.alloc(1)
  assert.equal(readSync(0, gate, 0, 1, null), 1)
  assert.equal(gate[0], 33)
  let index = 0, bytes = 0, sockets = 0
  process.on('message', ({ i, kind, body }, socket) => {
    assert.equal(i, index++)
    if (kind === 'stop') return process.disconnect()
    assert.equal(body, payload(kind))
    bytes += body.length
    if (kind === 'take' || kind === 'large') {
      assert.ok(socket instanceof Socket)
      socket.end(String(++sockets))
      socket.resume()
    } else assert.equal(socket, undefined)
    if (kind === 'done') process.send({ index, bytes, sockets })
  })
}

async function transfer(serialization) {
  const server = createServer({ pauseOnConnect: true })
  const child = fork(__filename, ['child'], {
    serialization, execPath: process.argv[4] || process.execPath,
    stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  const pairs = [], callbacks = [], results = []
  function send(kind, source) {
    const i = results.length
    const ok = child.send({ i, kind, body: payload(kind) }, source, (...args) => {
      assert.deepEqual(args, [null])
      callbacks.push(i)
    })
    results.push(ok)
  }
  try {
    server.listen(0, host)
    await once(server, 'listening')
    for (let i = 0; i < 2; i++) {
      const connection = once(server, 'connection')
      const client = connect(server.address().port, host)
      const done = once(client, 'end')
      let reply = ''
      client.on('data', b => { reply += b })
      const [source] = await connection
      pairs.push({ client, source, done, reply: () => reply })
    }
    const summary = once(child, 'message')
    if (mode === 'full') for (let i = 0; i < 132; i++) send('load')
    if (mode === 'plain') send('bulk')
    send(mode === 'plain' ? 'take' : 'large', pairs[0].source)
    send('take', pairs[1].source)
    send('done')
    child.stdin.end('!')
    const [record] = await summary
    const drained = once(server, 'close')
    server.close()
    await drained
    for (const p of pairs) await p.done
    assert.deepEqual(pairs.map(p => p.reply()), ['1', '2'])
    assert.equal(record.index, results.length)
    assert.equal(record.sockets, 2)
    assert.equal(record.bytes, large.length + (mode === 'full' ? 132 * chunk.length : 0))
    assert.equal(results.includes(false), true)
    assert.deepEqual(callbacks, Array.from(results.keys()))
    child.send({ i: results.length, kind: 'stop' })
    assert.deepEqual(await exited, [0, null])
    await turn()
    await turn()
    const active = process._getActiveHandles()
    assert.equal(pairs.some(p => active.includes(p.source)), false)
    assert.equal(callbacks.length, results.length)
    console.log(mode, serialization, JSON.stringify([record, callbacks.length, server.listening]))
  } finally {
    for (const { client, source } of pairs) {
      source.destroy()
      client.destroy()
    }
    if (child.connected) {
      child.stdin.end()
      child.disconnect()
    }
    if (server.listening) server.close()
    await exited
  }
}

async function main() {
  for (const serialization of ['json', 'advanced']) await transfer(serialization)
}

if (host === 'child') receive()
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
