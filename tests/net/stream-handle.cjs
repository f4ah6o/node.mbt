'use strict'
const net = require('node:net')
const { internalBinding } = require('internal/test/binding')
const { setImmediate: turn } = require('node:timers/promises')
const { getSystemErrorMap } = require('node:util')
const errors = new Map(Array.from(getSystemErrorMap(), ([n, [name]]) => [name, n]))
const state = internalBinding('stream_wrap')

// No descriptor is adopted. Simulate an arbitrary StreamBase producer
// delivering a slice from the middle of a larger buffer.
async function read(mode) {
  const bytes = Buffer.from('ABCD')
  const events = []
  const handle = {
    bytesRead: 0, bytesWritten: 0,
    readStart() { events.push(['start', this.reading, typeof this.onread]); return 0 },
    readStop() { events.push(['stop', this.reading]); return 0 },
    close(callback) { events.push(['closing', this.reading]); setImmediate(callback) },
  }
  const socket = new net.Socket({
    handle, writable: false, highWaterMark: 2,
    manualStart: mode === 'manual', pauseOnCreate: mode === 'paused',
  })
  function mark(name) {
    events.push([name, socket._handle === handle, socket.pending, socket.readyState,
      socket.bytesRead, socket.readableFlowing, socket.readableLength, handle.reading])
  }
  function push(length) {
    state.streamBaseState[state.kReadBytesOrError] = length
    state.streamBaseState[state.kArrayBufferOffset] = bytes.byteOffset + 1
    if (length > 0) handle.bytesRead += length
    handle.onread(length > 0 ? bytes.buffer : undefined)
  }
  mark('new')
  const closed = new Promise(resolve => socket.once('close', failed => {
    mark('closed')
    events.push(['failed', failed])
    resolve()
  }))
  socket.on('error', err => events.push(['error', err.name, err.code, err.errno, err.syscall, err.message]))
  socket.on('end', () => mark('end'))
  if (mode === 'pressure') {
    push(3)
    mark('queued')
    events.push(['read', socket.read().toString()])
  }
  socket.on('data', chunk => events.push(['data', chunk.toString()]))
  socket.resume()
  await turn()
  mark('ready')
  if (mode !== 'pressure') push(2)
  push(errors.get(mode === 'error' ? 'EIO' : 'EOF'))
  mark('after')
  await closed
  console.log(mode, JSON.stringify(events))
}

// A false callback pauses direct reads independently of readableFlowing.
// Alternate different-sized views to check StreamBase's next allocation.
async function direct(fixed) {
  const { JSStream } = internalBinding('js_stream')
  const events = []
  const handle = new JSStream()
  const stores = [Buffer.alloc(5, 0xaa), Buffer.alloc(6, 0xaa)]
  const views = stores.map(store => store.subarray(1, -1))
  let index = 0, count = 0
  function allocate() {
    events.push(['buffer', index, this === undefined])
    return views[index++ % views.length]
  }
  handle.onreadstart = () => { events.push(['start', handle.reading]); return 0 }
  handle.onreadstop = () => { events.push(['stop', handle.reading]); return 0 }
  handle.close = callback => setImmediate(callback)
  const socket = new net.Socket({
    handle, writable: false,
    onread: {
      buffer: fixed ? views[0] : allocate,
      callback(n, buffer) {
        events.push(['data', this === socket, views.indexOf(buffer), n, buffer.subarray(0, n).toString()])
        if (++count === 1) return false
      },
    },
  })
  function mark(label) {
    events.push([label, handle.reading, socket.readableFlowing, socket.isPaused(),
      socket.bytesRead, socket.readableLength])
  }
  const closed = new Promise(resolve => socket.once('close', failed => {
    events.push(['close', failed])
    resolve()
  }))
  socket.on('error', err => events.push(['error', err.code]))
  socket.on('end', () => events.push('end'))
  mark('init')
  handle.readBuffer(Buffer.from('abc'))
  mark('delivered')
  if (fixed) socket.resume()
  else socket.read(0)
  mark('restart')
  handle.readBuffer(Buffer.from('defgh'))
  mark('delivered2')
  socket.pause()
  mark('pause')
  socket.resume()
  mark('resume')
  handle.readBuffer(Buffer.from('zz'))
  try { socket.resetAndDestroy() }
  catch (err) { events.push(['reset', err.name, err.code, err.message, socket.destroyed]) }
  handle.emitEOF()
  await closed
  events.push(['guards', ...stores.map(store => store.toString('hex'))])
  console.log(fixed, JSON.stringify(events))
}

// Exercise both immediate and deferred completions of an actual JSStream.
// Keep the vector boundaries observable through the handle's onwrite hook.
async function write(immediate) {
  const { JSStream } = internalBinding('js_stream')
  const events = []
  const handle = new JSStream()
  handle.onreadstart = () => { events.push('start'); return 0 }
  handle.onreadstop = () => { events.push('stop'); return 0 }
  handle.onwrite = (request, buffers) => {
    events.push(['write', buffers.map(buffer => buffer.toString('hex'))])
    if (immediate) handle.finishWrite(request, 0)
    else setImmediate(() => handle.finishWrite(request, 0))
    return 0
  }
  handle.onshutdown = request => {
    events.push('shutdown')
    setImmediate(() => handle.finishShutdown(request, 0))
    return 0
  }
  handle.close = callback => { events.push('closing'); setImmediate(callback) }
  const socket = new net.Socket({ handle })
  socket.on('data', chunk => events.push(['data', chunk.toString()]))
  socket.on('finish', () => events.push('finish'))
  socket.on('end', () => events.push('end'))
  socket.on('error', err => events.push(['error', err.code, err.message]))
  const closed = new Promise(resolve => socket.once('close', failed => {
    events.push(['close', failed, socket.bytesRead, socket.bytesWritten])
    resolve()
  }))
  socket.write('海', () => events.push('first'))
  socket.cork()
  socket.write('ffab', 'hex', () => events.push('second'))
  socket.write(Buffer.from([1, 2]), () => events.push('third'))
  socket.uncork()
  socket.end(() => events.push('ended'))
  setImmediate(() => {
    handle.readBuffer(Buffer.from('ok'))
    handle.emitEOF()
  })
  await closed
  console.log(immediate, JSON.stringify(events))
}

async function run() {
  if (process.argv[2] === 'read') {
    for (const mode of ['auto', 'pressure', 'manual', 'paused', 'error']) await read(mode)
  } else if (process.argv[2] === 'direct') {
    for (const fixed of [true, false]) await direct(fixed)
  } else {
    for (const immediate of [false, true]) await write(immediate)
  }
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
