'use strict'
const { createSocket } = require('node:dgram')
const { errorMonitor, once } = require('node:events')
const address = process.argv[2]
const type = address === '::1' ? 'udp6' : 'udp4'
const receiver = createSocket(type)
const { port } = receiver.bindSync({ address, port: 0 })
receiver.on('message', () => { throw new Error('unexpected packet after close') })
const turn = () => new Promise(resolve => setImmediate(resolve))
let complete = false

function outcome(fn) {
  try { return typeof fn() } catch (err) {
    return [String(err), err.code, err.errno, err.syscall]
  }
}

async function closeDuring(mode) {
  const events = []
  const client = createSocket({
    type,
    lookup(host, family, callback) {
      events.push('lookup')
      process.nextTick(() => {
        events.push('result')
        const err = mode === 'failed' || mode === 'failed-send' ?
          Object.assign(new Error('synthetic failure'), { code: 'ELOOKUP' }) : null
        callback(err, address, family)
        events.push('returned')
      })
    },
  })
  const listeners = () => [client.listenerCount('listening'),
    client.listenerCount(errorMonitor), client.listenerCount('close')]
  const closed = new Promise(resolve => client.once('close', () => {
    events.push('close')
    resolve()
  }))
  client.on('error', err => {
    if (mode !== 'failed') throw err
    events.push([err.code, listeners()])
    client.close()
  })
  client.on('listening', () => {
    events.push(['listening', listeners()])
    if (mode === 'listening') client.close()
  })
  function done(err) { events.push(['done', arguments.length, err?.code]) }
  function onClose() { events.push(['callback', arguments.length, this === client]) }
  events.push(outcome(() => client.address()))
  if (mode === 'bound' || mode === 'failed-send') {
    client.bindSync({ address })
    await once(client, 'listening')
  }
  if (mode === 'connect') client.connect(port, address, done)
  else if (mode === 'explicit') client.bind(0, address, () => events.push('bound'))
  else client.send('cancelled', port, address, done)
  if (mode !== 'listening') {
    try {
      events.push(client.close(mode === 'ignored' ? 'not a listener' : onClose) === client)
    } catch (err) {
      client.close()
      throw err
    }
  }
  events.push(['pending', listeners()])
  await closed
  await turn()
  await turn()
  if (process._getActiveHandles().includes(client)) throw new Error('leaked UDP handle')
  events.push(['released', listeners(), outcome(() => client.remoteAddress()),
    outcome(() => client.close())])
  console.log(mode, JSON.stringify(events))
}

async function main() {
  try {
    for (const mode of ['queued', 'explicit', 'connect', 'bound', 'listening',
      'failed', 'failed-send', 'ignored']) await closeDuring(mode)
  } finally {
    await new Promise(resolve => receiver.close(resolve))
  }
  await turn()
  await turn()
  if (process.getActiveResourcesInfo().includes('UDPWrap')) throw new Error('UDPWrap still active')
  complete = true
}
main().catch(err => { console.error(err); process.exitCode = 1 })
process.on('exit', () => { if (!complete) process.exitCode = 1 })
