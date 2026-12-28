'use strict'
const net = require('node:net')
const { setImmediate: turn } = require('node:timers/promises')

async function cancel(mode, count) {
  const socket = new net.Socket()
  const reason = Object.assign(new Error('synthetic'), { code: 'E_TEST' })
  const events = []
  let answer
  function record(name, error) {
    events.push([name, error === reason, error?.code ?? error, error?.message,
      socket.readyState, socket.bufferSize, socket.writableLength, socket.bytesWritten,
      socket._bytesDispatched, process._getActiveHandles().includes(socket)])
  }
  socket.on('error', err => record('error', err))
  socket.on('connect', () => { throw new Error('unexpected connection') })
  socket.on('close', failure => record('before', failure))
  socket.connect({
    host: 'synthetic.test', port: 0,
    lookup(host, opts, done) { answer = done; record('lookup') },
  })
  if (count) socket.write('二', err => record('first', err))
  if (count === 2) socket.write('ffab', 'hex', err => record('second', err))
  if (count !== 1) socket.end(err => record('end', err))
  record('queued')
  const closed = new Promise(resolve => socket.on('close', failure => {
    record('after', failure)
    resolve()
  }))
  if (mode === 'lookup') answer(reason)
  else socket.destroy(mode === 'reject' ? reason : undefined)
  record('returned')
  process.nextTick(() => record('tick'))
  queueMicrotask(() => record('microtask'))
  setImmediate(() => record('check'))
  await closed
  if (mode !== 'lookup') answer(reason)
  await turn()
  record('done')
  console.log(mode, count, JSON.stringify(events))
}

async function run() {
  for (const mode of ['destroy', 'reject', 'lookup']) {
    for (const count of [0, 1, 2]) await cancel(mode, count)
  }
  // Multiple canceled TCP handles close in reverse order in one libuv turn.
  const events = []
  const closed = []
  for (let i = 0; i < 3; i++) {
    const socket = net.connect({ host: 'synthetic.test', port: 0, lookup() {} })
    closed.push(new Promise(resolve => socket.once('close', () => {
      events.push('close' + i)
      process.nextTick(() => events.push('tick' + i))
      resolve()
    })))
    socket.destroy()
  }
  setImmediate(() => events.push('check'))
  await Promise.all(closed)
  await turn()
  console.log('batch', events.join(','))
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
