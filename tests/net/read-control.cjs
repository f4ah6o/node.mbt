'use strict'
const net = require('node:net')
const { setImmediate: turn } = require('node:timers/promises')

async function check(mode) {
  const direct = mode === 'read' || mode === 'resume'
  const host = '127.0.0.1'
  const server = net.createServer()
  const incoming = new Promise(resolve => server.once('connection', resolve))
  await new Promise(resolve => server.listen(0, host, resolve))
  const events = []
  const views = [Buffer.alloc(3, 0xaa), Buffer.alloc(2, 0xbb)]
  let index = 0, count = 0, received
  const first = new Promise(resolve => { received = resolve })
  const onread = {
    buffer() {
      events.push(['buffer', index, this === undefined])
      return views[index++ % views.length]
    },
    callback(n, buffer) {
      events.push(['data', this === socket, views.indexOf(buffer), buffer.subarray(0, n).toString(),
        socket._handle.reading])
      if (++count === 1) {
        received()
        return false
      }
    },
  }
  const socket = new net.Socket(direct ? { onread } : {})
  const mark = label => events.push([label, socket._handle?.reading, socket.readableFlowing,
    socket.isPaused(), direct ? socket.bytesRead : socket._readableState.reading])
  socket.on('error', err => events.push(['error', err.code]))
  socket.on('end', () => events.push('end'))
  const closed = new Promise(resolve => socket.once('close', failed => {
    events.push(['close', failed, socket.bytesRead])
    resolve()
  }))
  const ready = new Promise(resolve => socket.once('ready', () => {
    if (mode === 'ready') socket.pause()
    mark('ready')
    resolve()
  }))
  if (mode === 'idle' || mode === 'explicit') socket.pause()
  if (mode === 'explicit') socket.read(0)
  if (mode === 'readable') socket.once('readable', () => socket.read())
  socket.connect(server.address().port, host, () => {
    if (mode === 'connect') socket.pause()
    mark('connect')
  })
  if (mode === 'opening') socket.pause()
  mark('opening')
  const [peer] = await Promise.all([incoming, ready])
  const deadline = setTimeout(() => { throw new Error('read did not resume') }, 4000)
  mark('opened')
  if (direct) {
    socket.pause()
    mark('paused')
    if (mode === 'read') socket.read(0)
    else socket.resume()
    mark('restart')
    // Wait for the first byte to be consumed before submitting the next.
    // This makes callback boundaries independent of TCP packetization.
    peer.write('x')
    await first
    await turn()
    mark('deferred')
    if (mode === 'read') socket.read(0)
    else socket.resume()
    mark('next')
  } else {
    socket.resume()
    await turn()
    mark('resumed')
  }
  peer.end('y')
  await closed
  clearTimeout(deadline)
  await new Promise(resolve => server.close(resolve))
  console.log(mode, JSON.stringify(events))
}

async function run() {
  const modes = process.argv[2] === 'direct' ? ['read', 'resume'] :
    ['idle', 'opening', 'connect', 'ready', 'readable', 'explicit', 'normal']
  for (const mode of modes) await check(mode)
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
