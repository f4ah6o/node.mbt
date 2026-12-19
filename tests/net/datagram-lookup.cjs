'use strict'
const { createSocket } = require('node:dgram')
const { once } = require('node:events')
const host = process.argv[2]
let complete = false
function close(socket) { return new Promise(resolve => socket.close(resolve)) }

async function offline() {
  const invalid = [null, false, 0, {}, 'lookup'].map(lookup => {
    try {
      createSocket({ type: 'udp4', lookup }).close()
      return 'accepted'
    } catch (err) { return [err.name, err.code, err.message] }
  })
  console.log(JSON.stringify(invalid))
  for (const cancel of [false, true]) {
    const events = []
    const socket = createSocket({
      type: 'udp4',
      lookup(name, family, cb) {
        events.push([name, family])
        setImmediate(() => {
          cb(Object.assign(new Error('no address'), { code: 'ENOTFOUND' }))
          events.push('returned')
        })
      },
    })
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.on('error', err => {
      if (cancel) throw err
      events.push(err.code)
      socket.close()
    })
    socket.bind(0, 'localhost', () => { throw new Error('failed lookup produced a listener') })
    events.push('binding')
    if (cancel) socket.close()
    await closed
    await new Promise(resolve => setImmediate(resolve))
    console.log(JSON.stringify([cancel, events]))
  }
}

async function local() {
  const family = host === '::1' ? 6 : 4
  const type = 'udp' + family
  const lookups = []
  const server = createSocket(type)
  const client = createSocket({
    type,
    lookup(name, version, cb) {
      if (version !== family || !['localhost', host].includes(name)) throw new Error('bad lookup')
      lookups.push([name, version])
      process.nextTick(cb, null, host, family)
    },
  })
  const ready = Promise.all([once(server, 'listening'), once(client, 'listening')])
  server.bind(0, host)
  client.bind(0, 'localhost')
  await ready
  const { port } = server.address()
  async function exchange(socket, text, ...destination) {
    const sent = new Promise((resolve, reject) => {
      socket.send(text, ...destination, (err, count) => err ? reject(err) : resolve(count))
    })
    const [[packet, source], count] = await Promise.all([once(server, 'message'), sent])
    if (source.port !== socket.address().port || source.address !== host ||
        count !== packet.length || packet.toString() !== text) throw new Error('UDP packet mismatch')
    console.log('received', text, count)
  }
  await exchange(client, '未接続', port, 'localhost')
  const connected = once(client, 'connect')
  client.connect(port, host)
  await connected
  await exchange(client, '接続後')
  client.disconnect()
  const direct = createSocket({ type, lookup() { throw new Error('synchronous lookup') } })
  direct.bindSync({ port: 0, address: host })
  direct.connectSync(port, host)
  await exchange(direct, '同期')
  await Promise.all([close(direct), close(client), close(server)])
  if (lookups.length !== 3) throw new Error('missing resolver call')
  console.log(JSON.stringify(lookups))
}

(host ? local() : offline()).then(() => { complete = true }, err => {
  console.error(err.code || err.name, err.message)
  process.exitCode = 1
})
process.on('exit', () => { if (!complete) process.exitCode = 1 })
