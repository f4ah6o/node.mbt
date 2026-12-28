'use strict'
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const cluster = require('node:cluster')
const { Worker } = cluster

function describe(worker) {
  return [worker instanceof Worker, worker instanceof EventEmitter, worker.id,
    worker.state, worker.process === undefined, worker.exitedAfterDisconnect === undefined]
}

function inspect() {
  function Legacy(options) { Worker.call(this, options) }
  Object.setPrototypeOf(Legacy.prototype, Worker.prototype)
  class Derived extends Worker {}
  const options = function () {}
  options.id = 33
  const constructors = [
    new Worker(), new Worker(null), Worker({ id: 9, state: 'online' }),
    Worker.call({}, { id: 3 }), new Legacy({ id: 0x100000005, state: 'custom' }),
    new Derived({ id: 1.9 }), new Worker(options), new Worker({id: '7', state: ''}),
  ].map(describe)
  const shape = [Worker.length, Object.getPrototypeOf(Worker) === EventEmitter,
    Object.getPrototypeOf(Worker.prototype) === EventEmitter.prototype,
    Object.keys(Worker.prototype).map(k => [k, Worker.prototype[k].length])]

  // A process supplied by an application only forwards public events.
  const fake = new EventEmitter()
  const events = []
  fake.connected = true
  fake.send = function (...args) {
    events.push(['send', this === fake, ...args])
    return false
  }
  const worker = new Worker({ process: fake })
  const listeners = ['error', 'message', 'internalMessage'].map(k => fake.listenerCount(k))
  for (const name of ['error', 'message']) {
    worker.on(name, function (...args) { events.push([name, this === worker, args.length, ...args]) })
  }
  fake.emit('error', 'problem', 'detail')
  fake.emit('error', 'alone')
  fake.emit('message', 'data', 1)
  fake.emit('message', 'single')
  events.push(['result', worker.send('a', 'b', 'c', 'd')])
  events.push(['state', worker.isConnected(), worker.isDead()])
  fake.connected = false
  fake.exitCode = 0
  events.push(['state', worker.isConnected(), worker.isDead()])
  return { constructors, shape, listeners, events }
}

if (cluster.isWorker) {
  cluster.worker.on('message', () => cluster.worker.send(inspect()))
} else {
  const primary = inspect()
  const worker = cluster.fork()
  let received, disconnected = false, complete = false
  worker.once('online', () => worker.send('check'))
  worker.once('message', report => {
    received = report
    worker.disconnect()
  })
  worker.once('disconnect', () => { disconnected = true })
  worker.once('exit', (code, signal) => {
    assert.deepEqual([code, signal, disconnected], [0, null, true])
    assert.deepEqual(received.events, JSON.parse(JSON.stringify(primary.events)))
    console.log(JSON.stringify({ primary, received }))
    complete = true
  })
  process.on('exit', () => { if (!complete) process.exitCode = 1 })
}
