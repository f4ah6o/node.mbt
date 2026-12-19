const { BlockList } = require('node:net')
const { createSocket } = require('node:dgram')
const host = '127.0.0.1'
const list = new BlockList()
list.addAddress(host)
const outbound = createSocket({ type: 'udp4', sendBlockList: list })
const inbound = createSocket({ type: 'udp4', receiveBlockList: list })
const sender = createSocket('udp4')
let received = 0
inbound.on('message', () => { received++ })
inbound.bind(0, host, () => {
  const { port } = inbound.address()
  outbound.connect(port, host, err => {
    console.log('connect', err?.code)
    outbound.send('blocked', port, host, err => {
      console.log('send', err?.code)
      outbound.close()
      // Schedule the check after the real datagram has reached the receiver.
      const check = list.check.bind(list)
      list.check = (address, family) => {
        process.nextTick(() => {
          console.log('received', received)
          inbound.close()
        })
        return check(address, family)
      }
      sender.send('arrived', port, host, err => {
        if (err) throw err
        sender.close()
      })
    })
  })
})
