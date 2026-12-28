'use strict'
const assert = require('node:assert/strict')
const { fork } = require('node:child_process')
const { EventEmitter, once } = require('node:events')
const { createServer, connect, Socket } = require('node:net')
const host = process.argv[2]
const turn = () => new Promise(resolve => setImmediate(resolve))
const marker = 'NODE_BACKLOG_READY'

function receive() {
  process.on('message', (n, socket) => {
    if (n === 'end') return process.disconnect()
    process.send(n, socket)
    if (n === 2) process.send(3)
    if (n !== 1) process.send({ cmd: marker })
  })
}

function subscribe(target, variant, record) {
  const follow = (n, socket) => record('follow', n, socket)
  function first(n, socket) {
    record('first', n, socket)
    target.off('message', first)
    if (variant === 'swap') target.on('message', follow)
    if (variant === 'tick') process.nextTick(() => target.on('message', follow))
  }
  if (variant === 'once') target.once('message', first)
  else if (variant === 'prepend') target.prependOnceListener('message', first)
  else target.on('message', first)
  if (variant === 'two') target.on('message', follow)
  if (variant === 'removed') target.off('message', first)
}

async function exercise(serialization) {
  const tcp = host !== 'plain'
  const server = tcp && createServer({ pauseOnConnect: true })
  const child = fork(__filename, ['child'], { serialization, execPath: process.argv[3] || process.execPath })
  const exited = once(child, 'exit')
  const events = [], emit = child.emit
  child.emit = function (type, ...args) {
    const result = emit.call(this, type, ...args)
    if (type === 'message') events.push(['emit', args[0], result])
    return result
  }
  function send(numbers, sources) {
    return new Promise(resolve => {
      function ready(msg) {
        if (msg.cmd !== marker) return
        child.off('internalMessage', ready)
        resolve()
      }
      child.on('internalMessage', ready)
      for (const n of numbers) child.send(n, sources.get(n))
    })
  }
  async function run(variant) {
    const direct = new EventEmitter(), expected = [], batch = [1, 2, 3]
    const sources = new Map(), peers = new Map(), received = new Map()
    function record(name, n, socket) {
      assert.equal(socket instanceof Socket, tcp && n !== 3)
      if (socket) {
        if (received.has(n)) assert.equal(socket, received.get(n))
        received.set(n, socket)
      }
      events.push([name, n])
    }
    function replay() {
      if (!direct.listenerCount('message')) return
      for (const n of batch) {
        const result = direct.emit('message', n)
        expected.push(['emit', n, result])
      }
      batch.length = 0
    }
    try {
      events.length = 0
      child.removeAllListeners('message')
      if (tcp) for (const n of [1, 2, 4]) {
        const connected = once(server, 'connection')
        const source = connect(server.address().port, host)
        sources.set(n, source)
        peers.set(n, (await connected)[0])
        if (source.connecting) await once(source, 'connect')
      }
      await send([1, 2], sources)
      subscribe(child, variant, record)
      subscribe(direct, variant, (name, n) => expected.push([name, n]))
      replay()
      await turn()
      // The next batch arrives without a listener, independently of which
      // subscriptions were removed or replaced during the previous batch.
      child.removeAllListeners('message')
      direct.removeAllListeners('message')
      await send([4], sources)
      batch.push(4)
      child.on('message', (n, socket) => record('final', n, socket))
      direct.on('message', n => expected.push(['final', n]))
      replay()
      await turn()
      assert.deepEqual(events, expected)
      for (const [n, socket] of received) {
        const data = once(socket, 'data')
        peers.get(n).write(String(n))
        assert.equal((await data)[0].toString(), String(n))
      }
      console.log(serialization, variant, JSON.stringify(events), received.size)
    } finally {
      for (const list of [sources, peers, received]) for (const socket of list.values()) socket.destroy()
    }
  }
  try {
    if (tcp) {
      server.listen(0, host)
      await once(server, 'listening')
    }
    for (const variant of ['once', 'prepend', 'remove', 'swap', 'tick', 'two', 'removed']) await run(variant)
  } finally {
    if (child.connected) child.send('end')
    assert.deepEqual(await exited, [0, null])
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
