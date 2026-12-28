'use strict'
const { createSocket } = require('node:dgram')
const { promisify } = require('node:util')
const { getEventListeners } = require('node:events')
const address = process.argv[2]
const type = address === '::1' ? 'udp6' : 'udp4'
const turn = () => new Promise(resolve => setImmediate(resolve))
let complete = false

async function dispose(mode) {
  const events = []
  const { signal } = new AbortController()
  const listener = () => events.push('abort')
  signal.addEventListener('abort', listener)
  const socket = createSocket({ type, signal })
  const original = socket.close
  const close = () => new Promise(resolve => original.call(socket, resolve))
  const failure = Object.assign(new Error('intentional'), { code: 'ESYNTHETIC' })
  const closed = () => events.push('close')
  socket.on('close', closed)
  try {
    if (mode !== 'idle') {
      socket.bindSync({ address, port: 0 })
      await turn()
    }
    if (mode === 'closed') await close()
    socket.close = function(callback) {
      events.push(['normal', this === socket])
      if (mode === 'failure') { callback(failure); return this }
      if (mode === 'throw') throw failure
      return original.call(this, callback)
    }
    if (mode.endsWith('custom')) socket.close[promisify.custom] = function() {
      events.push(['custom', this === socket])
      if (mode === 'failure-custom') return Promise.reject(failure)
      return close()
    }
    try {
      const disposed = socket[Symbol.asyncDispose]()
      if (mode === 'twice') socket[Symbol.asyncDispose]().then(() => events.push('second'))
      disposed.then(() => events.push('first'), () => events.push('rejection'))
      Promise.resolve().then(() => events.push('microtask'))
      await disposed
      events.push('after')
    } catch (err) {
      events.push(['error', err === failure, err.code])
    }
    await turn()
    console.log(mode, JSON.stringify([events, socket.listenerCount('close')]))
  } finally {
    if (!events.includes('close')) await close()
  }
  await turn()
  await turn()
  const remaining = getEventListeners(signal, 'abort')
  if (remaining.length !== 1 || remaining[0] !== listener ||
      !socket.listeners('close').includes(closed) || process._getActiveHandles().includes(socket)) {
    throw new Error('stale abort registration, lost listener or retained UDP handle')
  }
}
async function main() {
  for (const mode of ['idle', 'normal', 'custom', 'failure', 'failure-custom', 'throw', 'closed', 'twice']) {
    await dispose(mode)
  }
  complete = true
}
main().catch(err => { console.error(err); process.exitCode = 1 })
process.on('exit', () => { if (!complete) process.exitCode = 1 })
