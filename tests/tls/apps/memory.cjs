'use strict'
const https = require('node:https')
const tls = require('node:tls')
const pair = require('./duplex.cjs')
const server = require('./server.cjs')(false)
class LocalAgent extends https.Agent {
  createConnection(options) {
    const [a, b] = pair()
    server.emit('connection', a)
    return tls.connect({ ...options, socket: b })
  }
}
const agent = new LocalAgent({ keepAlive: false, maxCachedSessions: 0 })
const drained = new Promise(resolve => server.once('wss-drained', resolve))
Promise.all([drained, require('./client.cjs')(443, agent)]).then(([counts]) => {
  console.log('handled', ...counts)
  console.log('APPLICATION_DONE')
}, err => {
  console.error('client', err.code || err.message)
  process.exitCode = 1
  agent.destroy()
})
