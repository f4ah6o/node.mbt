'use strict'
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer, connect, isIP } = require('node:net')
const cluster = require('node:cluster')
const [host, mode] = process.argv.slice(2)

function serve() {
  const server = createServer(socket => socket.end('ok'))
  let round = 0
  function report(name) {
    process.send([name, round, cluster.worker.state, server.listening])
  }
  function start() {
    round++
    server.listen(0, host, () => report('callback'))
  }
  server.on('listening', () => {
    report('local')
    if (mode !== 'open' && round === 1) server.close()
    process.nextTick(() => report('tick'))
  })
  server.on('close', () => {
    report('closed')
    if (mode === 'reuse' && round === 1) setImmediate(start)
    else cluster.worker.disconnect()
  })
  process.on('message', msg => { if (msg === 'close') server.close() })
  start()
}

async function check(kind) {
  cluster.setupPrimary({ args: [host, kind] })
  const worker = cluster.fork()
  const events = [], addresses = []
  let reply = '', round = 0
  function listening(who, address) {
    events.push(['cluster', worker === who, address === addresses.at(-1)])
  }
  cluster.on('listening', listening)
  worker.on('message', message => {
    if (message[0] === 'local') round = message[1]
    events.push(['message', worker.state, ...message])
  })
  worker.on('listening', address => {
    addresses.push(address)
    events.push(['listening', worker.state, Object.keys(address), address.address, address.addressType,
      address.port > 0 && address.port <= 65535, typeof address.fd])
    // Never connect to a listening notification for a server that already closed.
    if (kind === 'short' || (kind === 'reuse' && round < 2)) return
    assert.equal(address.address, host)
    assert.equal(address.addressType, isIP(host))
    const socket = connect(address.port, host)
    socket.on('data', chunk => { reply += chunk })
    socket.once('end', () => worker.send('close'))
  })
  worker.once('disconnect', () => events.push(['disconnect', worker.state, worker.exitedAfterDisconnect]))
  const outcome = await once(worker, 'exit')
  cluster.off('listening', listening)
  assert.deepEqual(outcome, [0, null])
  assert.equal(reply, kind === 'short' ? '' : 'ok')
  assert.equal(addresses.length, kind === 'short' ? 0 : 1)
  console.log(kind, JSON.stringify(events))
}

async function main() {
  for (const kind of ['open', 'short', 'reuse']) await check(kind)
}

if (cluster.isWorker) serve()
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
