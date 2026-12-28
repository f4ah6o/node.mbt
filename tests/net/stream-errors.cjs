'use strict'
const net = require('node:net')
const { getSystemErrorMap } = require('node:util')
const { internalBinding } = require('internal/test/binding')
const { JSStream } = internalBinding('js_stream')
const errors = new Map(Array.from(getSystemErrorMap(), ([n, [name]]) => [name, n]))
function describe(err) {
  return err && [err.name, err.code, err.errno, err.syscall, err.message]
}

// Compare errors returned while submitting work with errors reported by
// an already dispatched request. No real file descriptor is involved.
async function check(mode) {
  const events = []
  const handle = new JSStream()
  handle.onreadstart = () => {
    events.push('read')
    return mode === 'read' ? errors.get('EIO') : 0
  }
  handle.onreadstop = () => {
    events.push('stop')
    return mode === 'stop' ? errors.get('EIO') : 0
  }
  handle.onwrite = (request, buffers) => {
    events.push(['write', handle.bytesWritten, buffers.map(b => b.toString('hex'))])
    if (mode === 'write-return') return errors.get('EPIPE')
    if (mode === 'write-during') handle.finishWrite(request, errors.get('EPIPE'))
    else setImmediate(() => handle.finishWrite(request, errors.get('EPIPE')))
    return 0
  }
  handle.onshutdown = request => {
    events.push(['shutdown', request.handle === handle, typeof request.callback, typeof request.oncomplete])
    if (mode === 'shutdown-notconn') return errors.get('ENOTCONN')
    if (mode === 'shutdown-return') return errors.get('EIO')
    if (mode === 'shutdown-sync') return 1
    setImmediate(() => handle.finishShutdown(request, errors.get('EIO')))
    return 0
  }
  handle.close = callback => { events.push('closing'); setImmediate(callback) }
  const socket = new net.Socket({ handle, readable: !mode.startsWith('shutdown'), highWaterMark: 1 })
  const closed = new Promise(resolve => socket.once('close', failed => {
    events.push(['close', failed, socket.bytesWritten])
    resolve()
  }))
  socket.once('error', err => events.push(['error', describe(err)]))
  socket.once('finish', () => events.push('finish'))
  if (mode.startsWith('shutdown')) socket.end(err => events.push(['end', describe(err)]))
  if (mode.startsWith('write')) {
    events.push(['queued', socket.write('hi', err => events.push(['callback', describe(err)]))])
  }
  if (mode === 'stop') handle.readBuffer(Buffer.from('abcdefgh'))
  await closed
  console.log(mode, JSON.stringify(events))
}

async function run() {
  for (const mode of ['read', 'stop', 'write-return', 'write-during', 'write-after',
    'shutdown-return', 'shutdown-notconn', 'shutdown-after', 'shutdown-sync']) await check(mode)
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
