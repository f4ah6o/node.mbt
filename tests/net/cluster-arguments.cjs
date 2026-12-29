'use strict'
const assert = require('node:assert/strict')
const cluster = require('node:cluster')
const { once } = require('node:events')

function flags(kind, entries, log) {
  const list = kind === 'iterable' ? Object.assign({length: entries.length}, entries) : entries
  const get = () => {
    log.push('get')
    if (log.length !== 1) throw new RangeError('repeated iterator lookup')
    return function () {
      log.push(this === result)
      return Array.prototype.values.call(this)
    }
  }
  const result = kind === 'proxy'
    ? new Proxy(list, {get(target, key, receiver) {
      return key === Symbol.iterator ? get() : Reflect.get(target, key, receiver)
    }})
    : Object.defineProperty(list, Symbol.iterator, {get})
  return result
}

function setup() {
  let count = 0
  cluster.on('setup', () => { count++ })
  for (const kind of ['array', 'iterable', 'proxy']) {
    const calls = []
    // Inspect the derived settings only. No worker uses profiling flags.
    const execArgv = flags(kind, ['--prof'], calls)
    cluster.setupPrimary({execArgv})
    assert.deepEqual(calls, ['get', true])
    assert.notEqual(cluster.settings.execArgv, execArgv)
    console.log(kind, JSON.stringify([calls, cluster.settings.execArgv]))
  }
  const custom = new Error('custom')
  for (const execArgv of [null, undefined, [null], [undefined], [Symbol()],
    [{toString() { throw custom }}], {get length() { throw custom }}]) {
    const previous = cluster.settings
    assert.throws(() => cluster.setupPrimary({execArgv}), err => {
      console.log('failure', JSON.stringify([err.name, err.code, err.message, err === custom]))
      return err === custom || err instanceof TypeError
    })
    assert.equal(cluster.settings, previous)
  }
  setImmediate(() => console.log('setup', count))
}

async function fork() {
  for (const kind of ['array', 'iterable', 'proxy']) {
    const calls = []
    cluster.setupPrimary({execArgv: flags(kind, [], calls)})
    const child = cluster.fork()
    let seen
    child.once('message', value => { seen = value; child.disconnect() })
    assert.deepEqual(await once(child, 'exit'), [0, null])
    assert.deepEqual(calls, ['get', true])
    assert.deepEqual(seen, [])
    console.log(kind, JSON.stringify([calls, seen]))
  }
}

if (cluster.isWorker) process.send(process.execArgv)
else if (process.argv[2] === 'settings') setup()
else {
  let complete = false
  fork().then(() => { complete = true }, err => { console.error(err); process.exitCode = 1 })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
