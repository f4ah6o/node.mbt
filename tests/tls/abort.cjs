'use strict'
const tls = require('node:tls')
const { Duplex } = require('node:stream')
const read = require('node:fs').readFileSync

// A silent Duplex keeps the TLS handshake pending without opening a port.
async function trial(kind, early) {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  if (early) controller.abort(reason)
  const options = { signal: controller.signal, ca: read('ca.pem'), servername: 'localhost' }
  const raw = new Duplex({ read() {}, write(chunk, encoding, cb) { cb() } })
  const socket = kind === 'connect' ? tls.connect({ ...options, socket: raw }) :
    new tls.TLSSocket(kind === 'transport' ? raw : undefined, options)
  const state = () => [socket.destroyed, socket.pending, socket.connecting, socket.secureConnecting]
  const events = [state()]
  let errors = 0
  socket.on('error', err => {
    if (++errors !== 1 || err.name !== 'AbortError' || err.cause !== reason) throw err
    events.push(['error', err.name, err.code])
  })
  socket.on('secureConnect', () => { throw new Error('aborted handshake was accepted') })
  const closed = new Promise(resolve => socket.once('close', (...args) => {
    events.push(['close', ...args])
    resolve()
  }))
  if (!early) controller.abort(reason)
  events.push(state())
  await closed
  if (errors !== 1) throw new Error('abort did not report an error')
  events.push(state())
  console.log(kind, early, JSON.stringify(events))
}
async function run() {
  for (const kind of ['connect', 'transport', 'constructor']) {
    for (const early of [false, true]) await trial(kind, early)
  }
}
let completed = false
run().then(() => { completed = true }, err => {
  console.error(err.code || err.message)
  process.exitCode = 1
})
process.on('exit', () => { if (!completed) process.exitCode = 1 })
