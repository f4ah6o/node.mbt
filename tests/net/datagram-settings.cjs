'use strict'
const { createSocket } = require('node:dgram')
const address = process.argv[2]
const type = address === '::1' ? 'udp6' : 'udp4'

function outcome(fn) {
  try { return fn() } catch (err) {
    const result = [String(err), err.code, err.errno, err.syscall]
    if (err.info) {
      result.push({ ...err.info }, Object.keys(err), err.constructor.name)
      err.errno = -1
      err.info.syscall = 'changed'
      result.push(err.info.errno, err.syscall)
    }
    return result
  }
}

function option(key, values) {
  const results = values.map(value => outcome(() => {
    const socket = createSocket({ type, [key]: value })
    socket.close()
    return 'created'
  }))
  console.log(key, JSON.stringify(results))
}

option('type', [null, 'bad', false])
for (const key of ['sendBufferSize', 'recvBufferSize']) {
  option(key, [0, -1, 1.2, '5', false, null, NaN, 2 ** 32])
}
for (const key of ['signal', 'sendBlockList', 'receiveBlockList']) {
  option(key, [false, null, {}, 7])
}

const options = { type, recvBufferSize: 16384, sendBufferSize: 32768 }
const socket = createSocket(options)
// Construction freezes the requested sizes, not the options object.
options.recvBufferSize = 4096
options.sendBufferSize = 8192
function settings(label) {
  const results = []
  for (const side of ['Send', 'Recv']) {
    const size = 'set' + side + 'BufferSize'
    results.push(outcome(() => socket['get' + side + 'BufferSize']()))
    for (const value of [undefined, 0, -1, 1.2, 8192, 'bad', 2 ** 31, 2 ** 32]) {
      results.push(outcome(() => socket[size](value)))
    }
  }
  for (const value of [undefined, 0, -1, 1.2, 16, 'bad', 255, 256]) {
    results.push(outcome(() => socket.setTTL(value)))
  }
  results.push(outcome(() => socket.getSendQueueCount()), outcome(() => socket.getSendQueueSize()))
  console.log(label, JSON.stringify(results))
}
settings('unbound')
try {
  socket.bindSync({ address, port: 0 })
  settings('bound')
} finally {
  socket.close()
}
settings('closed')
