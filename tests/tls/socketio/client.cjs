'use strict'
const https = require('node:https')
const read = require('node:fs').readFileSync
const { io } = require('socket.io-client')
const { transport } = require('./app-settings.json')

async function run(port, agent) {
  const upgrade = transport === 'upgrade'
  const socket = io('https://127.0.0.1:' + port + '/measure', {
    agent, ca: read('ca.pem'), key: read('client.key'), cert: read('client.pem'),
    auth: { group: 'trial' }, transports: upgrade ? ['polling', 'websocket'] : [transport],
    autoConnect: false, reconnection: false, forceNew: true, timeout: 4000,
  })
  try {
    const connected = new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('connect_error', reject)
    })
    socket.connect()
    const engine = socket.io.engine
    if (upgrade) {
      if (engine.transport.name !== 'polling') throw new Error('expected polling first')
      await Promise.all([connected, new Promise((resolve, reject) => {
        engine.once('upgrade', resolve)
        engine.once('upgradeError', reject)
        socket.once('connect_error', reject)
      })])
    } else await connected
    const payload = { label: '日本語🌏', values: [17, -4, 29] }
    const receipt = await socket.timeout(3000).emitWithAck('aggregate', payload)
    const expectedTransport = upgrade ? 'websocket' : transport
    if (receipt.sum !== 42 || receipt.label !== payload.label ||
        receipt.transport !== expectedTransport || engine.transport.name !== expectedTransport) {
      throw new Error('incorrect Socket.IO response')
    }
    console.log('receipt', transport, JSON.stringify(receipt))
    const bytes = Buffer.alloc(32769)
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 13 + 29) & 255
    const reply = await socket.timeout(3000).emitWithAck('reverse', bytes)
    if (!Buffer.from(reply).equals(bytes.reverse())) throw new Error('invalid binary acknowledgement')
    console.log('binary', reply.length)
  } finally {
    socket.disconnect()
  }
}

module.exports = run
if (require.main === module) {
  const agent = new https.Agent({ keepAlive: false, maxCachedSessions: 0 })
  run(Number(process.argv[2]), agent).then(() => console.log('CLIENT_DONE'), err => {
    console.error('client', err.code || err.message)
    process.exitCode = 1
    agent.destroy()
  })
}
