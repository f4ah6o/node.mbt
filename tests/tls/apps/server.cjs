'use strict'
const https = require('node:https')
const tls = require('node:tls')
const read = require('node:fs').readFileSync
const identity = require('./identity.cjs')
const express = require('express')
const { WebSocketServer } = require('ws')
const { compression, discovery } = require('./app-settings.json')

function verified(socket) {
  return socket.encrypted && socket.authorized && socket.servername === 'worker.service.test' &&
    socket.getPeerCertificate().subject.CN === 'node-mbt-client'
}

function start(listen = true) {
  const app = express()
  let zone
  let count = 0
  app.use((req, res, next) => {
    if (!req.secure || !verified(req.socket)) throw new Error('unauthenticated request')
    count++
    next()
  })
  app.use(express.json())
  app.get('/scale/:value', (req, res) => {
    res.json({ value: Number(req.params.value) * Number(req.query.by), protocol: req.protocol })
  })
  app.post('/echo', (req, res) => {
    res.status(201).json({ text: req.body.text, bytes: Buffer.byteLength(req.body.text) })
  })
  app.use((req, res) => res.status(404).json({ missing: req.path }))

  const ca = read('ca.pem')
  const server = https.createServer({
    ...identity('server'), ca, requestCert: true,
    ALPNProtocols: ['http/1.1'],
  }, app)
  server.addContext('*.service.test', tls.createSecureContext({
    ...identity('alternate'), ca,
  }))
  const perMessageDeflate = compression && {
    threshold: 0, serverNoContextTakeover: true, clientNoContextTakeover: true,
  }
  const wss = new WebSocketServer({ server, path: '/frames', perMessageDeflate })
  wss.on('connection', (ws, req) => {
    if (!verified(req.socket)) throw new Error('unauthenticated upgrade')
    if (ws.extensions !== (compression ? 'permessage-deflate' : '')) throw new Error('extension negotiation failed')
    let messages = 0
    ws.on('message', (value, binary) => {
      messages++
      if (binary) ws.send(Buffer.from(value).reverse())
      else ws.send('echo:' + value.toString('utf8'))
    })
    ws.on('close', code => {
      if (messages !== 2 || code !== 1000 || count !== 3) throw new Error('incomplete application exchange')
      wss.close(() => {
        if (!listen) return server.emit('drained', [count, messages, code])
        console.log('handled', count, messages, code)
        const finish = () => server.close(() => console.log('CLOSED'))
        if (zone) zone.close(finish)
        else finish()
      })
    })
  })
  server.on('error', err => {
    console.error('LISTEN_ERROR', err.code)
    process.exitCode = 1
  })
  if (listen) server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    if (discovery) zone = require('./discovery.cjs').serve(port)
    console.log('LISTEN', zone ? zone.port : port)
  })
  return server
}
module.exports = start
if (require.main === module) start()
