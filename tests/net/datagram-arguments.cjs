'use strict'
const { createSocket } = require('node:dgram')
const { once } = require('node:events')
const host = process.argv[2]
const type = host === '::1' ? 'udp6' : 'udp4'
const receiver = createSocket(type)
const socket = createSocket(type)
const { port } = receiver.bindSync({ address: host, port: 0 })
let received = 0, complete = false
receiver.on('message', () => { received++ })
const packet = Buffer.from('abcd')
const turn = () => new Promise(resolve => setImmediate(resolve))

function invalid(connected) {
  const failures = new Map()
  function reject(...args) {
    try { socket.send(...args) } catch (err) {
      const key = String(err)
      failures.set(key, (failures.get(key) || 0) + 1)
      return
    }
    throw new Error('invalid send did not throw synchronously')
  }
  reject()
  for (const bad of [-1, 0, 65536]) reject(packet, 1, 1, bad, host)
  if (connected) {
    reject(packet, port, host, () => { throw new Error('unexpected callback') })
    const text = Buffer.from('01234567890')
    const bytes = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])
    const views = [
      'hello', Buffer.alloc(5), text.subarray(0, 5), text.subarray(4, 9), text.subarray(6),
      new Uint8Array(5), bytes.subarray(0, 5), bytes.subarray(2, 7), bytes.subarray(3),
      new DataView(new ArrayBuffer(5)), new DataView(new ArrayBuffer(6), 1),
      new DataView(new ArrayBuffer(7), 1, 5),
    ]
    for (const view of views) {
      reject(view, 6, 0)
      reject(view, 0, 6)
      reject(view, 3, 4)
    }
  }
  reject(23, port, host)
  reject([packet, 23], port, host)
  console.log(connected ? 'connected' : 'unconnected', JSON.stringify([...failures]))
}

async function oversized(connected) {
  for (const length of [65530, 65536]) {
    const args = connected ? [] : [port, host]
    let returned = false
    const result = new Promise(resolve => {
      socket.send(Buffer.alloc(length), ...args, function(err) {
        if (!returned || !err) throw new Error('missing asynchronous send failure')
        const expected = connected ? 'send EMSGSIZE' : 'send EMSGSIZE ' + host + ':' + port
        console.log('oversized', connected, length, arguments.length, err.name, err.code,
          err.errno, err.syscall, err.message === expected, err.address === host,
          err.port === port, Object.keys(err).join(','))
        resolve()
      })
    })
    returned = true
    await result
  }
}

async function main() {
  try {
    invalid(false)
    socket.bindSync({ address: host, port: 0 })
    await oversized(false)
    const connected = once(socket, 'connect')
    socket.connect(port, host)
    await connected
    invalid(true)
    await oversized(true)
    await turn()
    await turn()
    if (received !== 0) throw new Error('invalid UDP packet reached receiver')
    console.log('received', received)
  } finally {
    receiver.close()
    socket.close()
  }
  complete = true
}
main().catch(err => { console.error(err); process.exitCode = 1 })
process.on('exit', () => { if (!complete) process.exitCode = 1 })
