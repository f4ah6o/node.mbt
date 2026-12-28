'use strict'
const net = require('node:net')
for (const [key, values] of [
  ['keepAliveInitialDelay', [undefined, -1, 0, 2750, null, '1000', false]],
  ['blockList', [null, false, 0, true, {}, []]],
  ['highWaterMark', [-1, 0, 1024, null, true, '1024']],
  ['fd', [null, false, '5', -1, 1.25, 2 ** 31]],
]) {
  for (const Ctor of [net.Socket, net.Server]) {
    for (const value of values) {
      const options = { [key]: value }
      try {
        const s = new Ctor(options)
        console.log(Ctor.name, key, value, options[key], s.keepAliveInitialDelay,
          s.highWaterMark, s.readableHighWaterMark)
        s.destroy?.()
      } catch (err) {
        if (!err.code) throw err
        console.log(Ctor.name, key, err.name, err.code, err.message)
      }
    }
  }
}

// The injected JS hook records option dispatch without touching a descriptor.
const calls = []
const socket = new net.Socket({ manualStart: true, handle: {
  setNoDelay(...args) { calls.push(['delay', ...args]) },
  setKeepAlive(...args) { calls.push(['keep', ...args]) },
  setTypeOfService(...args) { calls.push(['tos', ...args]) },
  getTypeOfService() { return 32 },
  close(cb) { cb() },
} })
socket.setNoDelay(false).setNoDelay().setNoDelay(true).setNoDelay(1).setNoDelay(0)
socket.setKeepAlive(true, 1204).setKeepAlive(true, 1950)
socket.setKeepAlive({ enable: true, initialDelay: 2000, interval: 3000, count: 4 })
socket.setKeepAlive(false).setKeepAlive(false)
socket.setTypeOfService(16).setTypeOfService(16).setTypeOfService(32)
console.log('settings', socket.getTypeOfService(), JSON.stringify(calls))
socket.destroy()
for (const v of ['x', -1, 0.5, NaN, 2 ** 31]) {
  for (const set of [net.setDefaultAutoSelectFamilyAttemptTimeout, n => socket.setTypeOfService(n)]) {
    try { set(v) }
    catch (err) { console.log(err.name, err.code, err.message) }
  }
}
