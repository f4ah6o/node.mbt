'use strict'
const http2 = require('node:http2')
const read = require('node:fs').readFileSync
const { framework } = require('./app-settings.json')

async function start(listen = true) {
  const options = {
    key: read('server.key'), cert: read('server.pem'), ca: read('ca.pem'),
    requestCert: true, allowHTTP1: true,
  }
  let server, fastify
  if (framework === 'hono') {
    const { createAdaptorServer } = await import('@hono/node-server')
    const { default: app } = await import('./hono-app.mjs')
    app.get('/stop', c => c.text('closing'))
    server = createAdaptorServer({
      fetch: app.fetch, createServer: http2.createSecureServer, serverOptions: options,
    })
  } else {
    fastify = require('fastify')({ http2: true, https: options })
    fastify.get('/scale/:value', async req => ({ result: Number(req.params.value) * Number(req.query.by) }))
    fastify.post('/messages', async (req, reply) => {
      reply.code(201)
      return { text: req.body.text, length: req.body.tags.length }
    })
    fastify.get('/stop', async () => 'closing')
    await fastify.ready()
    server = fastify.server
  }
  const negotiated = []
  const received = { 'http/1.1': 0, h2: 0 }
  server.prependListener('secureConnection', socket => {
    if (!socket.authorized || socket.servername !== 'localhost' ||
        socket.getPeerCertificate().subject.CN !== 'node-mbt-client') {
      throw new Error('client authentication failed')
    }
    negotiated.push(socket.alpnProtocol)
  })
  server.prependListener('request', (request, response) => {
    const protocol = request.socket.alpnProtocol
    if (!request.socket.authorized || protocol !== (request.httpVersionMajor === 2 ? 'h2' : 'http/1.1')) {
      throw new Error('wrong request transport')
    }
    received[protocol]++
    if (request.url === '/stop') response.once('finish', () => {
      if (received['http/1.1'] !== 3 || received.h2 !== 4 || negotiated.join(',') !== 'http/1.1,h2') {
        throw new Error('incomplete protocol exchange')
      }
      console.log('handled', framework, JSON.stringify(received), negotiated.join(','))
      if (listen) {
        if (fastify) fastify.close().then(() => console.log('CLOSED'))
        else server.close(() => console.log('CLOSED'))
      }
    })
  })
  if (listen) {
    server.on('error', err => {
      console.error('LISTEN_ERROR', err.code)
      process.exitCode = 1
    })
    if (fastify) {
      await fastify.listen({ host: '127.0.0.1', port: 0 })
      console.log('LISTEN', server.address().port)
    } else server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port))
  }
  return { server, fastify }
}
module.exports = start
if (require.main === module) start().catch(err => {
  console.error('framework', err.code || err.message)
  process.exitCode = 1
})
