'use strict'
const assert = require('node:assert/strict')
const cluster = require('node:cluster')
const { createServer } = require('node:net')
const [mode, host] = process.argv.slice(2)

function describe(error) {
  return [error.name, error.code, error instanceof RangeError, String(error)]
}

function settings() {
  let ready = 0
  cluster.on('setup', () => ready++)
  console.log('arity', cluster.setupPrimary.length, cluster.fork.length, cluster.disconnect.length)
  const reads = []
  const option = { [Symbol.toPrimitive](hint) { reads.push(hint); return '--prof' } }
  // Only examine the settings. These flags are never passed to an executable.
  for (const execArgv of [
    [], ['--prof'], ['--prof', '--logfile=custom'], ['--profiling', '--logfile'],
    [option], [null], [Symbol('arg')], null, undefined,
    [{toString() { throw new RangeError('flag') }}],
  ]) {
    const old = cluster.settings
    try {
      cluster.setupPrimary({execArgv})
      const flags = cluster.settings.execArgv
      console.log('settings', JSON.stringify([flags === execArgv, flags, reads]))
    } catch (err) {
      console.log('error', err.name, err.code, old === cluster.settings,
        err instanceof RangeError ? err.message : '')
    }
  }
  setImmediate(() => console.log('events', ready))
}

function invalid() {
  const log = []
  cluster.on('setup', opts => log.push(['setup', opts.silent]))
  cluster.schedulingPolicy = {toString() { log.push('policy'); return 'custom' }}
  try {
    cluster.setupPrimary({silent: true})
    log.push('accepted')
  } catch (err) { log.push(describe(err)) }
  log.push(['settings', cluster.settings.silent, Object.keys(cluster.workers)])
  cluster.schedulingPolicy = cluster.SCHED_RR
  cluster.setupPrimary({inspectPort: null, silent: false})
  try {
    cluster.fork()
    log.push('spawned')
  } catch (err) { log.push(describe(err)) }
  setImmediate(() => console.log('invalid', JSON.stringify(log)))
}

function primary() {
  const notifications = []
  let reads = 0, policy = cluster.SCHED_RR
  Object.defineProperty(cluster, 'schedulingPolicy', {
    get() { reads++; return policy },
    set(value) { policy = value },
  })
  cluster.on('setup', () => notifications.push('setup'))
  cluster.setupPrimary()
  cluster.schedulingPolicy = cluster.SCHED_NONE
  const worker = cluster.fork()
  worker.on('listening', address => {
    assert.equal(address.address, host)
    assert.ok(address.port > 0)
    notifications.push('listening')
    worker.disconnect()
  })
  worker.on('message', msg => notifications.push(msg))
  worker.on('exit', (code, signal) => {
    assert.deepEqual([code, signal], [0, null])
    console.log('worker', JSON.stringify({reads, policy, notifications}))
  })
}

if (cluster.isWorker) {
  assert.equal(mode, 'listen')
  const server = createServer()
  server.once('error', err => {
    process.send(['failed', err.code])
    cluster.worker.disconnect()
  })
  server.listen(0, host)
} else if (mode === 'listen') primary()
else if (mode === 'settings') settings()
else invalid()
