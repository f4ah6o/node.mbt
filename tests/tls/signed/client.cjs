'use strict'
const https = require('node:https')
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const { upload } = require('./app-settings.json')

async function transfer(port, agent, cookie) {
  const { default: fetch, fileFrom, FormData } = await import('node-fetch')
  const expected = read('fixture.bin')
  const digest = require('node:crypto').createHash('sha256').update(expected).digest('hex')
  const origin = 'https://127.0.0.1:' + port
  const fields = new FormData()
  fields.append('label', '添付')
  fields.append('label', 'two')
  fields.append('document', await fileFrom('fixture.bin', 'application/octet-stream'))
  const args = { agent, headers: { cookie } }
  const saved = await fetch(origin + '/files', { ...args, method: 'POST', body: fields })
  if (saved.status !== 201 || saved.headers.get('content-encoding') !== 'gzip') {
    throw new Error('upload rejected')
  }
  const info = await saved.json()
  if (info.sha256 !== digest || info.bytes !== expected.length || info.name !== 'fixture.bin' ||
      info.type !== 'application/octet-stream' || info.label?.join('|') !== '添付|two') {
    throw new Error('multipart mismatch')
  }
  const file = await fetch(origin + '/files/' + digest, args)
  const received = Buffer.from(await file.arrayBuffer())
  if (file.status !== 200 || !received.equals(expected)) throw new Error('download mismatch')
  console.log('multipart', saved.status, file.status, info.bytes, info.label.join('|'))
}

async function run(port, pair) {
  class Agent extends https.Agent {
    createConnection(options, callback) {
      if (!pair) return super.createConnection(options, callback)
      return tls.connect({ ...options, socket: pair() })
    }
  }
  const agent = new Agent({
    ca: read('ca.pem'), cert: read('client.pem'), key: read('client.key'), servername: 'localhost',
    keepAlive: true, maxSockets: 1, maxCachedSessions: 0, minVersion: 'TLSv1.3',
  })
  function send(method, path, cookie) {
    return new Promise((resolve, reject) => {
      const options = { method, path, agent, host: '127.0.0.1', port, headers: cookie ? { cookie } : {} }
      const request = https.request(options, res => {
        if (!res.socket.authorized || res.socket.getProtocol() !== 'TLSv1.3') {
          return reject(new Error('unauthenticated response'))
        }
        const chunks = []
        res.on('error', reject)
        res.on('data', bytes => chunks.push(bytes))
        res.on('end', () => resolve({
          status: res.statusCode, body: Buffer.concat(chunks).toString(), cookie: res.headers['set-cookie']?.[0],
        }))
      })
      request.on('error', reject)
      request.end()
    })
  }
  try {
    const first = await send('GET', '/who')
    if (first.status !== 401 || first.body !== 'Unauthorized') throw new Error('expected authentication')
    const issue = await send('POST', '/issue')
    if (issue.status !== 201 || !issue.cookie?.startsWith('__Host-session=') ||
        !['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/'].every(s => issue.cookie.split('; ').includes(s))) {
      throw new Error('missing cookie attributes')
    }
    const cookie = issue.cookie.split(';')[0]
    const who = await send('GET', '/who', cookie)
    if (who.status !== 200 || who.body !== 'ローカル試験') throw new Error('wrong identity')
    if (upload) await transfer(port, agent, cookie)
    const end = await send('POST', '/finish')
    if (end.status !== 200 || !end.cookie?.includes('Max-Age=0')) throw new Error('missing cookie deletion')
    console.log('signed cookie', first.status, issue.status, who.status, end.status)
  } finally { agent.destroy() }
}
module.exports = run
if (require.main === module) run(Number(process.argv[2])).then(() => console.log('CLIENT_DONE'), () => {
  console.error('client failed')
  process.exitCode = 1
})
