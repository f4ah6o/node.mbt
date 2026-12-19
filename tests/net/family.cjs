'use strict'
const net = require('node:net')
const target = process.argv[2]
const finishOnConnect = process.argv[3] === 'after-connect'
const other = target === '::1' ? '127.0.0.1' : '::1'
const blockList = new net.BlockList()
blockList.addAddress(other, 'ipv' + net.isIP(other))
const events = []
let clients = 0, completed = 0, receivedBytes = 0, peerEnded = false
const server = net.createServer(socket => {
  if (++clients !== 1 || socket.localAddress !== target) throw new Error('unexpected connection')
  let request = ''
  socket.setEncoding('utf8')
  socket.on('data', part => { request += part; receivedBytes += Buffer.byteLength(part) })
  socket.on('end', () => {
    peerEnded = true
    if (request !== 'family-選択') throw new Error('incomplete request')
    socket.end(request.toUpperCase())
  })
})
server.listen(0, target, () => {
  const port = server.address().port
  const socket = net.createConnection({
    host: 'localhost', port, autoSelectFamily: true, blockList,
    lookup(host, options, callback) {
      if (host !== 'localhost' || options.all !== true) throw new Error('unexpected resolver options')
      process.nextTick(callback, null, [other, other, target, target].map(
        address => ({ address, family: net.isIP(address) })))
    },
  })
  socket.on('lookup', (err, ip, family) => events.push(['lookup', err?.code, ip, family]))
  socket.on('connectionAttemptFailed', (ip, remote, family, err) =>
    events.push(['blocked', ip, remote === port, family, err.code]))
  socket.on('connectionAttempt', (ip, remote, family) =>
    events.push(['attempt', ip, remote === port, family, socket.autoSelectFamilyAttemptedAddresses.length]))
  socket.on('connect', () => {
    const tried = socket.autoSelectFamilyAttemptedAddresses
    if (tried.length !== 1 || tried[0] !== target + ':' + port) throw new Error('incorrect attempt history')
    events.push(['connected', socket.remoteAddress, socket.remotePort === port])
    if (finishOnConnect) socket.end('選択')
  })
  let reply = ''
  socket.setEncoding('utf8')
  socket.on('data', part => { reply += part })
  socket.on('close', hadError => {
    if (hadError || reply !== 'FAMILY-選択') throw new Error('missing response')
    server.close(err => {
      if (err) throw err
      completed++
      console.log(JSON.stringify([events, reply, clients]))
    })
  })
  socket.write('family-')
  if (!finishOnConnect) socket.end('選択')
  // Observe a stalled request without introducing a handle that keeps the
  // process alive or issuing any extra writes to change the outcome.
  setTimeout(() => console.error('pending', JSON.stringify({
    events, clients, receivedBytes, peerEnded,
    writableEnded: socket.writableEnded, writableFinished: socket.writableFinished,
    bytesRead: socket.bytesRead, bytesWritten: socket.bytesWritten,
  })), 5000).unref()
})
process.on('exit', () => { if (completed !== 1) process.exitCode = 1 })
