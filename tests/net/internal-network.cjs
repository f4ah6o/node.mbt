'use strict'
const { EventEmitter } = require('node:events')

function addresses() {
  const net = require('node:net')
  const internal = require('internal/net')
  const pair = net._normalizeArgs([0, '127.0.0.1'])
  console.log('shared', internal.isIP === net.isIP, internal.isIPv4 === net.isIPv4,
    internal.isIPv6 === net.isIPv6, pair[internal.normalizedArgsSymbol])
  // This internal string classifier does not authorize any actual bind.
  for (const host of ['LOCALHOST', 'localhost.', '127.', '127', '127.nonaddress', '127.5.4.3',
    '127.0.0.1', '[127.0.0.1]', '::1', '[::1]', '[0:0:0:0:0:0:0:1]', '0:0:0:0:0:0:0:01',
    '::1%lo', '::ffff:127.0.0.1', '::2', '[::2]', '::', 'synthetic.invalid']) {
    console.log(host, internal.isLoopback(host), internal.isIP(host))
  }
}

function lists() {
  const { SocketListSend, SocketListReceive } = require('internal/socket_list')
  const key = 'group-a'
  function channel() {
    const child = new EventEmitter()
    child.connected = true
    child.snapshot = () => [child.listenerCount('exit'), child.listenerCount('disconnect'),
      child.listenerCount('internalMessage')]
    child._send = function(msg, handle, swallow) {
      console.log('send', JSON.stringify([this === child, msg.cmd, msg.key, msg.count,
        arguments.length, handle === undefined, swallow, child.snapshot()]))
    }
    return child
  }

  const sender = channel()
  const owner = new SocketListSend(sender, key)
  owner.once('exit', list => console.log('exit', list === owner, JSON.stringify(sender.snapshot())))
  function response(err, count) {
    console.log('reply', JSON.stringify([this === undefined, arguments.length, err?.name,
      err?.code, err?.message, count, sender.snapshot()]))
  }
  owner.close(response)
  owner.getConnections(response)
  sender.emit('internalMessage', { cmd: 'NODE_SOCKET_COUNT', key: 'group-b', count: 10 })
  sender.emit('internalMessage', { cmd: 'other', key, count: 10 })
  sender.emit('internalMessage', { cmd: 'NODE_SOCKET_COUNT', key, count: 2 })
  sender.emit('disconnect')
  sender.emit('internalMessage', { cmd: 'NODE_SOCKET_ALL_CLOSED', key })
  sender.connected = false
  owner.getConnections(response)
  sender.emit('exit')
  sender.emit('exit')

  const child = channel()
  const incoming = new SocketListReceive(child, key)
  const first = new EventEmitter(), second = new EventEmitter()
  incoming.add({ socket: first })
  incoming.add({ socket: second })
  incoming.on('empty', list => console.log('empty', list === incoming, incoming.connections))
  const count = () => child.emit('internalMessage', { cmd: 'NODE_SOCKET_GET_COUNT', key })
  child.emit('internalMessage', { cmd: 'NODE_SOCKET_NOTIFY_CLOSE', key: 'group-b' })
  count()
  child.emit('internalMessage', { cmd: 'NODE_SOCKET_NOTIFY_CLOSE', key })
  first.emit('close')
  first.emit('close')
  count()
  second.emit('close')
  count()
  child.connected = false
  child.emit('internalMessage', { cmd: 'NODE_SOCKET_NOTIFY_CLOSE', key })
  count()
  console.log('done', JSON.stringify([child.snapshot(), incoming.listenerCount('empty'),
    first.listenerCount('close'), second.listenerCount('close')]))
}

if (process.argv[2] === 'addresses') addresses()
else lists()
