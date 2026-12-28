'use strict'
const net = require('node:net')
const { once } = require('node:events')
const host = '127.0.0.1'

async function run() {
  const server = net.createServer({ allowHalfOpen: true }, peer => {
    const chunks = []
    peer.on('data', chunk => chunks.push(chunk))
    peer.on('end', () => peer.end(Buffer.concat(chunks)))
  })
  server.listen(0, host)
  await once(server, 'listening')
  const socket = new net.Socket({ highWaterMark: 4 })
  try {
    for (const corked of [false, true]) {
      const events = [], reply = []
      const mark = name => events.push([name, socket.writableLength, socket.bufferSize,
        socket.bytesWritten, socket._bytesDispatched, socket.pending])
      let answer
      socket.once('connect', () => mark('early connect'))
      socket.on('data', chunk => reply.push(chunk))
      socket.connect({
        port: server.address().port, host: 'synthetic.test', family: 4,
        lookup(name, options, cb) { answer = cb },
      })
      if (corked) socket.cork()
      const results = []
      results.push(socket.write('海', () => mark('utf8')))
      results.push(socket.write('1234', 'hex', () => mark('hex')))
      results.push(socket.write(Buffer.from([0, 0xff]), () => mark('buffer')))
      mark('queued')
      if (corked) socket.uncork()
      mark('uncorked')
      socket.once('connect', () => mark('late connect'))
      socket.once('ready', () => mark('ready'))
      socket.end('!', () => mark('finish'))
      answer(null, host, 4)
      await once(socket, 'close')
      mark('closed')
      socket.removeAllListeners('data')
      const bytes = Buffer.concat(reply)
      if (bytes.length !== socket.bytesWritten || bytes.length !== socket.bytesRead) {
        throw new Error('byte count mismatch')
      }
      console.log(corked, JSON.stringify(results), bytes.toString('hex'), JSON.stringify(events))
    }
  } finally {
    socket.destroy()
    await server[Symbol.asyncDispose]()
  }
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
