'use strict'
const net = require('node:net')
const turn = () => new Promise(resolve => setImmediate(resolve))
async function canceled() {
  for (const all of [false, true]) for (const cancel of [false, true]) {
    const events = []
    const socket = new net.Socket()
    let answer
    const reason = Object.assign(new Error('lookup failed'), { code: 'TEST' })
    socket.on('lookup', (err, ip, family, host) => events.push(['lookup', err === reason, ip, family, host, socket.connecting]))
    socket.on('error', err => events.push(['error', err === reason, socket.connecting]))
    socket.on('close', hadError => events.push(['close', hadError]))
    socket.connect({
      host: 'synthetic.test', port: 0, autoSelectFamily: all,
      lookup(name, opts, cb) { answer = cb },
    })
    const closed = new Promise(resolve => socket.once('close', resolve))
    if (cancel) socket.destroy()
    answer(reason, '127.0.0.1', 4)
    events.push(['returned', socket.connecting])
    await closed
    await turn()
    console.log(all, cancel, JSON.stringify(events))
  }
}

async function endpoint() {
  const host = '127.0.0.1'
  const server = net.createServer(peer => peer.end())
  server.listen(0, host)
  await new Promise(resolve => server.once('listening', resolve))
  try {
    for (const literal of [true, false]) {
      const values = {
        host: literal ? host : 'synthetic.test', port: server.address().port,
        localAddress: host, localPort: 0, family: 4,
        lookup(name, options, callback) { process.nextTick(callback, null, host, 4) },
      }
      const accessed = []
      const options = new Proxy(values, {
        get(target, property) { accessed.push(property); return target[property] },
      })
      const socket = new net.Socket()
      socket.on('connect', () => console.log('connected', socket.localAddress, socket.localPort > 0))
      socket.on('error', error => console.log(error.code, error.syscall))
      const closed = new Promise(resolve => socket.on('close', resolve))
      socket.connect(options)
      console.log('startup', JSON.stringify(accessed.splice(0)))
      // Changing options after connect() must not redirect the pending bind.
      values.localAddress = '::1'
      values.localPort = values.port
      await closed
      console.log('later', JSON.stringify(accessed))
    }
  } finally {
    await server[Symbol.asyncDispose]()
  }
}

let done = false
canceled().then(endpoint).then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
