'use strict'
// Only invalid or explicitly blocked loopback answers. No connection may
// be opened. Each resolver callback runs after the event hooks are ready.
const net = require('node:net')
const blockList = new net.BlockList()
blockList.addAddress('127.0.0.1')
blockList.addAddress('::1', 'ipv6')
const v4 = { address: '127.0.0.1', family: 4 }
const v6 = { address: '::1', family: 6 }

async function check(options, ...answer) {
  const events = []
  const socket = new net.Socket({ blockList })
  events.push(['blockList', socket.blockList === blockList])
  socket.on('connect', () => { throw new Error('blocked connection established') })
  socket.on('lookup', (err, address, family, host) => events.push(['lookup', err?.code, address, family, host]))
  socket.on('error', err => events.push([
    err.name, err.code, err.host, err.port, err.message, err.errors?.map(e => [e.code, e.message]),
  ]))
  socket.on('connectionAttempt', (...args) => events.push(['attempt', ...args]))
  socket.on('connectionAttemptFailed', (ip, port, family, err) =>
    events.push(['failed', ip, port, family, err.code, err.message]))
  await new Promise(resolve => {
    socket.on('close', hadError => {
      events.push(['close', hadError, socket.autoSelectFamilyAttemptedAddresses])
      resolve()
    })
    socket.connect({
      host: 'localhost', port: 0, ...options,
      lookup(host, opts, cb) {
        events.push(['options', Object.keys(opts), opts.family, opts.hints, opts.all])
        process.nextTick(cb, null, ...answer)
      },
    })
  })
  console.log(JSON.stringify(events))
}

let complete = false
async function run() {
  await check({ family: 'IPv4' }, ['127.0.0.1'], 4)
  await check({ family: 6 }, '::1', 100)
  await check({}, [{ address: '127.0.0.1', family: 100 }])
  await check({ hints: 0 }, [{ address: 'bad', family: 4 }, v4, v4, v6, v6])
  await check({}, [v6, v4, v6])
  await check({ autoSelectFamily: false }, '127.0.0.1', 4)
  await check({}, [v4, v4])
  complete = true
}
run().catch(err => { console.error(err.code || err.name); process.exitCode = 1 })
process.on('exit', () => { if (!complete) process.exitCode = 1 })
