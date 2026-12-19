'use strict'
const https = require('node:https')
const read = require('node:fs').readFileSync
const identity = require('./identity.cjs')
const WebSocket = require('ws')
const { compression, keepAlive, discovery, undici } = require('./app-settings.json')

async function run(port, agent) {
  const service = discovery ? await require('./discovery.cjs').resolve(port, undici)
    : { address: '127.0.0.1', port, servername: 'worker.service.test', path: '/frames' }
  const authority = () => service.address + ':' + service.port
  const options = {
    ...identity('client'), ca: read('ca.pem'),
    servername: service.servername, ALPNProtocols: ['http/1.1'], agent,
  }
  function verified(socket) {
    if (!socket.encrypted || !socket.authorized || socket.getPeerCertificate().subject.CN !== options.servername ||
        socket.alpnProtocol !== 'http/1.1') throw new Error('incorrect server identity or ALPN')
  }
  const connections = new Set()
  const client = undici && require('./undici.cjs')(service, options, connections, verified)
  function request(path, payload) {
    if (client) return client.request(path, payload)
    return new Promise((resolve, reject) => {
      const data = payload && Buffer.from(JSON.stringify(payload))
      const req = https.request('https://' + authority() + path, {
        ...options, method: data ? 'POST' : 'GET',
        headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {},
      }, res => {
        verified(res.socket)
        connections.add(res.socket)
        const chunks = []
        res.on('error', reject)
        res.on('data', bytes => chunks.push(bytes))
        res.on('end', () => resolve([res.statusCode, JSON.parse(Buffer.concat(chunks).toString())]))
      })
      req.on('error', reject)
      if (data) {
        req.write(data.subarray(0, 10))
        req.end(data.subarray(10))
      } else req.end()
    })
  }
  const responses = []
  try {
    responses.push(await request('/scale/6?by=7'))
    responses.push(await request('/echo', { text: '分割🌏' }))
    responses.push(await request('/missing'))
  } finally { if (client) await client.close() }
  if (responses[0][0] !== 200 || responses[0][1].value !== 42 || responses[0][1].protocol !== 'https' ||
      responses[1][0] !== 201 || responses[1][1].text !== '分割🌏' || responses[1][1].bytes !== 10 ||
      responses[2][0] !== 404 || responses[2][1].missing !== '/missing') throw new Error('bad routing or body')
  if (connections.size !== (keepAlive ? 1 : 3)) throw new Error('unexpected HTTPS connection reuse')
  console.log('connections', connections.size)
  console.log('https', JSON.stringify(responses))
  await new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://' + authority() + service.path, ['binary'], {
      ...options, perMessageDeflate: compression && {
        threshold: 0, serverNoContextTakeover: true, clientNoContextTakeover: true,
      },
    })
    const bytes = Buffer.alloc(65537)
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7 + 11) & 255
    let count = 0
    ws.on('error', reject)
    ws.on('upgrade', res => verified(res.socket))
    ws.on('open', () => {
      if (ws.protocol !== 'binary') throw new Error('subprotocol negotiation failed')
      if (ws.extensions !== (compression ? 'permessage-deflate' : '')) throw new Error('extension negotiation failed')
      if (compression) console.log('compression', ws.extensions)
      ws.send('日本語')
    })
    ws.on('message', (reply, binary) => {
      if (++count === 1) {
        if (binary || reply.toString() !== 'echo:日本語') throw new Error('text mismatch')
        console.log('wss', reply.toString())
        ws.send(bytes.subarray(0, 11), { fin: false })
        ws.send(bytes.subarray(11), { fin: true })
      } else {
        if (!binary || !reply.equals(Buffer.from(bytes).reverse())) throw new Error('binary mismatch')
        console.log('binary', reply.length)
        ws.close(1000, 'done')
      }
    })
    ws.on('close', (code, reason) => {
      if (code !== 1000 || reason.toString() !== 'done' || count !== 2) return reject(new Error('incomplete close'))
      console.log('close', code, reason.toString())
      resolve()
    })
  })
  agent.destroy()
}
module.exports = run
if (require.main === module) {
  const agent = new https.Agent({ keepAlive, maxCachedSessions: 0 })
  run(Number(process.argv[2]), agent).then(() => console.log('CLIENT_DONE'), err => {
    console.error('client', err.code || err.message)
    process.exitCode = 1
    agent.destroy()
  })
}
