'use strict'
const https = require('node:https')
const read = require('node:fs').readFileSync
const { upload } = require('./app-settings.json')

async function start(listen = true) {
  const { createAdaptorServer } = await import('@hono/node-server')
  const { Hono } = await import('hono')
  const { jwt, sign } = await import('hono/jwt')
  const { setSignedCookie, deleteCookie } = await import('hono/cookie')
  // New ephemeral secrets for every comparison. Neither the signed value
  // nor its key is printed, written to disk or sent outside the TLS pair.
  const secret = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
  const cookies = crypto.getRandomValues(new Uint8Array(32))
  const app = new Hono()
  app.onError((err, c) => err.status === 401 ? err.getResponse() : c.text('fixture error', 500))
  app.post('/issue', async c => {
    const value = await sign({
      sub: 'ローカル試験', iss: 'fixture', aud: 'loopback', exp: Math.floor(Date.now() / 1000) + 60,
    }, secret, 'HS256')
    await setSignedCookie(c, 'session', value, cookies, {
      prefix: 'host', httpOnly: true, sameSite: 'Strict', maxAge: 60,
    })
    return c.text('created', 201)
  })
  const authorized = jwt({
    secret, alg: 'HS256', verification: { iss: 'fixture', aud: 'loopback' },
    cookie: { key: 'session', secret: cookies, prefixOptions: 'host' },
  })
  app.get('/who', authorized, c => c.text(c.get('jwtPayload').sub))
  if (upload) {
    const { gzipSync } = require('node:zlib')
    const { createHash } = require('node:crypto')
    const documents = new Map()
    app.post('/files', authorized, async c => {
      const { document, label } = await c.req.parseBody({ all: true })
      if (!(document instanceof File)) return c.text('file required', 400)
      const bytes = Buffer.from(await document.arrayBuffer())
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      documents.set(sha256, bytes)
      const info = { label, sha256, name: document.name, type: document.type, bytes: bytes.length }
      return c.body(gzipSync(JSON.stringify(info)), 201, {
        'Content-Type': 'application/json', 'Content-Encoding': 'gzip',
      })
    })
    app.get('/files/:id', authorized, c => {
      const bytes = documents.get(c.req.param('id'))
      if (!bytes) return c.notFound()
      return c.body(bytes, 200, { 'Content-Type': 'application/octet-stream' })
    })
  }
  app.post('/finish', c => {
    deleteCookie(c, 'session', { prefix: 'host' })
    return c.text('done')
  })
  const server = createAdaptorServer({
    fetch: app.fetch, createServer: https.createServer,
    serverOptions: {
      ca: read('ca.pem'), key: read('server.key'), cert: read('server.pem'),
      requestCert: true, minVersion: 'TLSv1.3',
    },
  })
  let sessions = 0, requests = 0
  server.prependListener('secureConnection', socket => {
    if (!socket.authorized || socket.getPeerCertificate().subject.CN !== 'node-mbt-client') {
      throw new Error('client verification failed')
    }
    sessions++
  })
  server.prependListener('request', (req, res) => {
    if (!req.socket.authorized) throw new Error('client authentication required')
    requests++
    if (req.url === '/finish') res.once('finish', () => {
      if (sessions !== 1 || requests !== (upload ? 6 : 4)) throw new Error('unexpected reuse')
      cookies.fill(0)
      if (!listen) return server.emit('drained', [sessions, requests])
      console.log('handled', sessions, requests)
      server.close(() => console.log('CLOSED'))
    })
  })
  if (listen) {
    server.on('error', err => { console.error('LISTEN_ERROR', err.code); process.exitCode = 1 })
    server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port))
  }
  return server
}
module.exports = start
if (require.main === module) start().catch(() => { console.error('server failed'); process.exitCode = 1 })
