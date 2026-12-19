'use strict'
const { createSocket } = require('node:dgram')
const a = createSocket('udp4')
const b = createSocket('udp6')
function snapshot(label) {
  const active = process._getActiveHandles()
  const types = process.getActiveResourcesInfo()
  console.log(label, active.includes(a), active.includes(b), types.filter(x => x === 'UDPWrap').length)
}
snapshot('created')
a.unref()
snapshot('unreferenced')
a.ref()
b.unref()
snapshot('referenced')
a.close(() => {
  snapshot('closing')
  setImmediate(() => setImmediate(() => snapshot('released')))
})
b.close()
a.unref()
b.ref()
snapshot('closed')
process.on('beforeExit', () => snapshot('done'))
