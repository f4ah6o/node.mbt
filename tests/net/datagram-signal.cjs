'use strict'
const { getEventListeners } = require('node:events')
const { createSocket } = require('node:dgram')
const { AsyncLocalStorage } = require('node:async_hooks')
const host = process.argv[2]
const type = host === '::1' ? 'udp6' : 'udp4'
const storage = new AsyncLocalStorage()
const turn = () => new Promise(resolve => setImmediate(resolve))
let complete = false

async function run(mode) {
  const controller = new AbortController()
  const { signal } = controller
  const events = []
  if (mode === 'pre') controller.abort()
  if (mode === 'stop') signal.addEventListener('abort', event => event.stopImmediatePropagation())
  const previous = getEventListeners(signal, 'abort').length
  const count = () => getEventListeners(signal, 'abort').length - previous
  const socket = storage.run('ctor', () => createSocket({ type, signal }))
  socket.on('close', () => events.push(['close', storage.getStore(), count()]))
  socket.on('listening', () => events.push(['listening', storage.getStore(), count()]))
  events.push(['created', count()])
  if (mode === 'bound') socket.bindSync({ address: host })
  if (mode === 'pending') socket.bind(0, host)
  if (mode === 'manual') storage.run('manual', () => socket.close())
  if (mode !== 'pre' && mode !== 'manual') storage.run('abort', () => controller.abort())
  try { socket.address() } catch (err) { events.push(err.code) }
  process.nextTick(() => events.push(['tick', count()]))
  await turn()
  if (mode === 'manual') controller.abort()
  await turn()
  const active = process._getActiveHandles().includes(socket)
  events.push(['released', count(), active])
  console.log(mode, JSON.stringify(events))
  if (active) socket.close()
  if (active || count()) throw new Error('abort did not release UDP socket and listener')
}

async function main() {
  for (const mode of ['pre', 'stop', 'manual', 'live', 'bound', 'pending']) await run(mode)
  complete = true
}
main().catch(err => { console.error(err); process.exitCode = 1 })
process.on('exit', () => { if (!complete) process.exitCode = 1 })
