'use strict'
const net = require('node:net')
const { once } = require('node:events')
const v4 = '127.0.0.1'
const v6 = '::1'

async function cancel() {
  for (const signal of ['invalid', null, 0]) {
    try { net.createServer().listen({ host: v4, port: 0, signal }) }
    catch (err) { console.log('invalid', err.name, err.code, err.message) }
  }
  for (const mode of ['close', 'ignore', 'abort', 'early']) {
    const server = net.createServer()
    const controller = new AbortController()
    if (mode === 'early') controller.abort()
    const events = []
    const closed = once(server, 'close')
    server.listen({ host: v4, port: 0, signal: controller.signal }, () => {
      throw new Error('unexpected late binding')
    })
    if (mode === 'close') server.close(err => events.push(err?.code))
    if (mode === 'ignore') server.close('ignored')
    if (mode === 'abort') controller.abort()
    await closed
    let duplicate = false
    server.on('close', () => { duplicate = true })
    await server[Symbol.asyncDispose]()
    await new Promise(resolve => setImmediate(resolve))
    console.log(mode, JSON.stringify(events), server.listening, server.address(), duplicate)
  }
}

async function replace(closeFirst) {
  const server = net.createServer()
  const events = []
  const listening = once(server, 'listening')
  server.listen(0, v4, () => events.push('v4 callback'))
  if (closeFirst) server.close(err => events.push(err?.code))
  server.listen(0, v6, () => events.push('v6 callback'))
  await listening
  const { address, family, port } = server.address()
  if (address !== v6 || port <= 0) throw new Error('stale listener won')
  console.log('replace', closeFirst, family, JSON.stringify(events))
  await server[Symbol.asyncDispose]()
}

async function drain() {
  const server = net.createServer()
  const events = []
  server.on('close', () => events.push('closed'))
  server.listen(0, v4)
  await once(server, 'listening')
  const accepted = once(server, 'connection')
  const client = net.createConnection({ host: v4, port: server.address().port })
  const [peer] = await accepted
  await new Promise(resolve => client.connecting ? client.once('connect', resolve) : resolve())
  server.close(err => events.push(err?.code || 'first'))
  server.listen(0, v6)
  await once(server, 'listening')
  events.push(server.address().address)
  const closed = once(server, 'close')
  server.close(err => events.push(err?.code || 'second'))
  events.push(server._connections)
  const response = once(client, 'data')
  peer.end('still active')
  events.push((await response)[0].toString())
  await closed
  console.log('drain', server._connections, JSON.stringify(events))
}
async function run() {
  await cancel()
  await replace(true)
  await replace(false)
  await drain()
}
let finished = false
run().then(() => { finished = true }, err => console.error(err.code || err.message))
process.on('exit', () => { if (!finished) process.exitCode = 1 })
