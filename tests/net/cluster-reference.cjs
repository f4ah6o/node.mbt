'use strict'
const assert = require('node:assert/strict')
const cluster = require('node:cluster')
const { once } = require('node:events')
const net = require('node:net')
const [host, mode] = process.argv.slice(2)

function resources() {
  const names = process.getActiveResourcesInfo()
  return ['Timeout', 'TCPServerWrap'].map(type => names.filter(x => x === type).length)
}

async function listen(server, exclusive) {
  const started = once(server, 'listening')
  server.listen({port: 0, host, exclusive})
  await started
}

async function serve() {
  const server = net.createServer()
  const states = [resources()]
  if (mode === 'early') server.unref()
  await listen(server, mode === 'exclusive')
  states.push(resources())
  if (mode !== 'early' && mode !== 'default') {
    assert.equal(server.unref().unref(), server)
    states.push(resources())
    assert.equal(server.ref().ref(), server)
    states.push(resources())
  }
  if (mode === 'repeat') {
    const closed = once(server, 'close')
    server.close()
    await closed
    states.push(resources())
    await listen(server, false)
    states.push(resources())
  }
  if (mode === 'pair') {
    const peer = net.createServer()
    await listen(peer, false)
    states.push(resources())
    peer.unref()
    states.push(resources())
    const closed = once(peer, 'close')
    peer.close()
    await closed
    states.push(resources())
  }
  if (mode === 'late') server.unref()
  process.channel.unref()
  const release = mode === 'early' || mode === 'late'
  let fired = false
  process.once('beforeExit', () => {
    assert.equal(fired, !release)
    assert.equal(server.listening, release)
    console.log(mode, JSON.stringify({states, fired, listening: server.listening, final: resources()}))
  })
  // No timer is needed for an unreferenced server. A referenced server must
  // itself keep the worker alive long enough to run an unreferenced timer.
  if (!release) setTimeout(() => {
    fired = true
    server.close()
  }, 30).unref()
}

async function main() {
  for (const kind of ['default', 'early', 'late', 'repeat', 'pair', 'exclusive']) {
    cluster.setupPrimary({args: [host, kind]})
    const worker = cluster.fork()
    let calls = 0
    worker.on('listening', () => { calls++ })
    assert.deepEqual(await once(worker, 'exit'), [0, null])
    console.log('exit', kind, calls)
  }
}

if (cluster.isWorker) serve().catch(err => { console.error(err); process.exit(1) })
else {
  let complete = false
  main().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
