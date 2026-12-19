'use strict'
const net = require('node:net')

// A controlled lookup keeps the connection in flight without establishing
// a network connection. Its completion can arrive after error and close.
async function run(name, connecting, early) {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  const events = []
  if (early) controller.abort(reason)
  const options = {
    signal: controller.signal, port: 0, host: 'localhost',
    lookup(host, opts, cb) {
      events.push('lookup')
      setImmediate(() => cb(Object.assign(new Error('cancelled lookup'), { code: 'ENOTFOUND' })))
    },
  }
  const socket = connecting ? net.createConnection(options) : new net.Socket(options)
  const state = () => [socket.destroyed, socket.connecting, socket.pending, socket.readyState]
  events.push(state())
  socket.on('lookup', () => events.push('lookup-event'))
  socket.on('error', err => events.push(['error', err.name, err.code, err.cause === reason]))
  const closed = new Promise(resolve => socket.once('close', (...args) => {
    events.push(['close', ...args])
    resolve()
  }))
  if (!early) controller.abort(reason)
  events.push(state())
  await closed
  await new Promise(resolve => setImmediate(resolve))
  events.push(state())
  console.log(name, JSON.stringify(events))
}

async function check() {
  await run('before', false, true)
  await run('after', false, false)
  await run('connecting-before', true, true)
  await run('connecting-after', true, false)
  console.log('done')
}
let done = false
check().then(() => { done = true })
process.on('exit', () => { if (!done) process.exitCode = 1 })
