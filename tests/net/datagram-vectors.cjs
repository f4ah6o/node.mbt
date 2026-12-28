'use strict'
const { createSocket } = require('node:dgram')
const { once } = require('node:events')
const host = process.argv[2]
const type = host === '::1' ? 'udp6' : 'udp4'
const receiver = createSocket(type)
const sender = createSocket({
  type,
  lookup(name, family, cb) { setImmediate(cb, null, host, family) },
})
const { port } = receiver.bindSync({ address: host })
const local = sender.bindSync({ address: host })
let complete = false

async function transmit(name, data, range, expected, mutate) {
  const received = once(receiver, 'message')
  const sent = new Promise((resolve, reject) => {
    sender.send(data, ...range, port, host, (err, count) => err ? reject(err) : resolve(count))
    mutate?.()
  })
  const [[packet, peer], count] = await Promise.all([received, sent])
  if (peer.address !== host || peer.port !== local.port || !packet.equals(Buffer.from(expected)) ||
      count !== expected.length || peer.size !== count) throw new Error('wrong UDP vector: ' + name)
  console.log(name, count, peer.family)
}

async function main() {
  try {
    const first = Buffer.from([1, 2, 3])
    const second = Uint8Array.of(4, 5, 6)
    const third = new DataView(new ArrayBuffer(4), 2, 1)
    const list = ['T', first.subarray(1), second.subarray(1, 2), third]
    const expected = [84, 3, 9, 8, 7]
    await transmit('views', list, [], expected, () => {
      first[1] = 3
      first[2] = 9
      second[1] = 8
      third.setUint8(0, 7)
      list.length = 1
    })
    await transmit('empty list', [], [], [])
    await transmit('byte range', Buffer.from([0, ...expected, 6]), ['1', 5.8], expected)
    await transmit('empty range', new Uint8Array(4), [4, 0], [])
    await transmit('utf8 range', 'x日y', [1, 3], [0xe6, 0x97, 0xa5])
  } finally {
    sender.close()
    receiver.close()
  }
  complete = true
}
main().catch(err => { console.error(err); process.exitCode = 1 })
process.on('exit', () => { if (!complete) process.exitCode = 1 })
