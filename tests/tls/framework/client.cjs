'use strict'
const axios = require('axios')
const https = require('node:https')
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const http2Client = require('./app-client.cjs')

async function run(port, pair) {
  const origin = 'https://127.0.0.1:' + port
  const credentials = {
    cert: read('client.pem'), key: read('client.key'), ca: read('ca.pem'), servername: 'localhost',
  }
  class Agent extends https.Agent {
    createConnection(options, callback) {
      if (!pair) return super.createConnection(options, callback)
      return tls.connect({ ...options, socket: pair() })
    }
  }
  const agent = new Agent({
    ...credentials, ALPNProtocols: ['http/1.1'], keepAlive: true, maxSockets: 1, maxCachedSessions: 0,
  })
  const client = axios.create({
    baseURL: origin, proxy: false, adapter: 'http', httpsAgent: agent, timeout: 4000,
  })
  try {
    const get = await client.get('/scale/8', { params: { by: 11 } })
    const post = await client.post('/messages', { text: '日本語🌏', tags: ['a', 'b'] })
    const missing = await client.get('/missing', { validateStatus: status => status === 404 })
    if (get.status !== 200 || get.data.result !== 88 || post.status !== 201 ||
        post.data.text !== '日本語🌏' || post.data.length !== 2 || missing.status !== 404) {
      throw new Error('incorrect HTTPS application response')
    }
    console.log('axios', get.status, post.status, missing.status, get.data.result, post.data.text)
  } finally { agent.destroy() }
  const options = { ...credentials }
  if (pair) {
    options.createConnection = () => tls.connect({ ...credentials, ALPNProtocols: ['h2'], socket: pair() })
  }
  const events = []
  try {
    await http2Client(origin, options, session => {
      session.on('goaway', (code, last) => events.push(['goaway', code, last]))
      session.on('close', () => events.push(['close']))
      const socket = session.socket
      for (const event of ['finish', 'end', 'close']) {
        socket.once(event, () => events.push(['transport', event]))
      }
    })
  } catch (err) {
    console.error('HTTP/2', err.code, err.syscall, JSON.stringify(events))
    if (err.code === 'ECONNRESET') console.error('reset', err.message)
    throw err
  }
}
module.exports = run
if (require.main === module) run(Number(process.argv[2])).then(() => console.log('CLIENT_DONE'), err => {
  console.error('client', err.code || err.message)
  process.exitCode = 1
})
