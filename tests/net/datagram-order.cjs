'use strict'
const { newHandle } = require('internal/dgram')
const { createSocket } = require('node:dgram')
const { createHook, executionAsyncResource } = require('node:async_hooks')
const host = '127.0.0.1'
const ids = new Map()
const events = []
const hook = createHook({
  destroy(id) {
    if (ids.has(id)) events.push('destroy:' + ids.get(id))
  },
}).enable()
let complete = false

function run(label) {
  const handles = Array.from({ length: 3 }, (_, index) => {
    const handle = newHandle('udp4')
    ids.set(handle.getAsyncId(), index)
    if (handle.bind(host, 0, 0)) throw new Error('bind failed')
    return handle
  })
  function active() {
    const live = process._getActiveHandles()
    return handles.filter(handle => live.includes(handle)).length
  }
  handles.forEach((handle, index) => {
    handle.close(function() {
      if (this !== handle || executionAsyncResource() !== handle || this.hasRef() ||
          this.getAsyncId() < 0 || this.fd >= 0) throw new Error('incorrect close state')
      events.push(['close', index, active()])
      process.nextTick(() => events.push('tick:' + index))
    })
    handle.close(() => { throw new Error('duplicate close') })
  })
  process.nextTick(() => events.push(['pending', active()]))
  return new Promise(resolve => setImmediate(() => {
    events.push(['check', active()])
    setImmediate(() => {
      events.push(['after', active()])
      setImmediate(() => {
        if (active() || handles.some(handle => handle.getAsyncId() !== -1)) {
          throw new Error('UDP resources still active')
        }
        console.log(label, JSON.stringify(events.splice(0)))
        resolve()
      })
    })
  }))
}

async function main() {
  await run('startup')
  await new Promise(resolve => setImmediate(() => resolve(run('immediate'))))
  await new Promise(resolve => setTimeout(() => resolve(run('timer')), 1))
  await new Promise(resolve => {
    const socket = createSocket('udp4')
    const { port } = socket.bindSync({ address: host, port: 0 })
    socket.once('message', () => {
      socket.close()
      resolve(run('message'))
    })
    socket.send('local', port, host)
  })
  hook.disable()
  complete = true
}
main().catch(err => { console.error(err); process.exitCode = 1 })
process.on('exit', () => { if (!complete) process.exitCode = 1 })
