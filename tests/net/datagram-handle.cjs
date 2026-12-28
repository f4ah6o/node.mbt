'use strict'
const { createSocket } = require('node:dgram')
const { executionAsyncResource, asyncWrapProviders } = require('node:async_hooks')
const { internalBinding } = require('internal/test/binding')
const { UDP, SendWrap } = internalBinding('udp_wrap')
const { newHandle, _createSocketHandle, kStateSymbol } = require('internal/dgram')
const host = process.argv[2]
const type = host === '::1' ? 'udp6' : 'udp4'
const recipient = _createSocketHandle(host, 0, type)
const sender = newHandle(type)
const socket = createSocket(type)
const publicHandle = socket[kStateSymbol].handle
const turn = () => new Promise(resolve => setImmediate(resolve))
const active = owner => process._getActiveHandles().includes(owner)
let complete = false

function inspect(handle, label) {
  const local = {}, peer = {}
  const own = handle.getsockname(local)
  const remote = handle.getpeername(peer)
  console.log(label, JSON.stringify([
    handle instanceof UDP, handle.getProviderType() === asyncWrapProviders.UDPWRAP,
    handle.getAsyncId() > 0, handle.owner === socket, handle.hasRef(),
    active(handle.owner || handle), handle.fd >= 0 ? 'open' : handle.fd,
    own, local.address === host, local.family, local.port > 0,
    remote, peer.address === host, peer.family, peer.port > 0,
  ]))
}

function exchange(parts, connected, source, destination) {
  return new Promise((resolve, reject) => {
    recipient.onmessage = function(count, handle, packet, from) {
      if (count !== packet.length || !Buffer.isBuffer(packet) || !packet.equals(Buffer.concat(parts)) ||
          from.address !== host || from.port !== source.port) throw new Error('wrong UDP message')
      console.log('callback', this === handle, handle === recipient,
        executionAsyncResource() === handle, count, from.family, Object.keys(from).sort().join(','))
      resolve()
    }
    const request = new SendWrap()
    request.oncomplete = (code, count) => {
      if (code) reject(new Error('send returned ' + code))
      else console.log('sent', count)
    }
    const result = connected ? sender.send(request, parts, parts.length, true) :
      sender.send(request, parts, parts.length, destination.port, host, true)
    if (result < 0) reject(new Error('send failed ' + result))
    console.log('result', result)
  })
}

async function main() {
  try {
    inspect(sender, 'new')
    sender.unref()
    inspect(sender, 'unref')
    sender.ref()
    if (sender.bind(host, 0, 0) !== 0) throw new Error('bind failed')
    const source = {}, destination = {}
    sender.getsockname(source)
    recipient.getsockname(destination)
    if (!source.port || !destination.port) throw new Error('no local port')
    inspect(sender, 'bound')
    console.log('start', recipient.recvStart(), recipient.recvStart())
    await exchange([Buffer.from('split'), Buffer.from([0, 255])], false, source, destination)
    if (sender.connect(host, destination.port) !== 0) throw new Error('connect failed')
    inspect(sender, 'connected')
    await exchange([Buffer.alloc(0)], true, source, destination)
    console.log('stop', recipient.recvStop(), recipient.recvStop())
    console.log('disconnect', sender.disconnect(), sender.disconnect())
    inspect(sender, 'disconnected')

    socket.bindSync({ address: host, port: 0 })
    socket.connectSync(destination.port, host)
    inspect(publicHandle, 'public')
    socket.disconnect()
    console.log('local after disconnect', socket.address().port > 0)
  } finally {
    recipient.close()
    sender.close()
    socket.close()
  }
  inspect(publicHandle, 'closing')
  await turn()
  await turn()
  inspect(sender, 'released')
  if (active(sender) || active(recipient) || active(socket)) throw new Error('UDP handle leak')
  complete = true
}
main().catch(err => { console.error(err); process.exitCode = 1 })
process.on('exit', () => { if (!complete) process.exitCode = 1 })
