'use strict'
const net = require('node:net')
const { getSystemErrorMap } = require('node:util')
const errors = new Map(Array.from(getSystemErrorMap(), ([n, [name]]) => [name, n]))

// A failed peer lookup can be retried, while getsockname caches even its
// empty result. Make both calls observable without borrowing a descriptor.
async function custom(mode) {
  const events = []
  let peers = 0
  const handle = {
    close(cb) { setImmediate(cb) },
    ref() { events.push('ref') },
    unref() { events.push('unref') },
    getpeername(out) {
      events.push(['peer', ++peers])
      if (mode === 'retry' && peers === 1) return errors.get('ENOTCONN')
      Object.assign(out, { address: '::1', family: 'IPv6', port: 12010 })
      return 0
    },
    getsockname(out) {
      events.push('local')
      if (mode === 'retry') return errors.get('EIO')
      Object.assign(out, { address: '::1', family: 'IPv6', port: 9020 })
      return 0
    },
    setTypeOfService(tos) { events.push(['set', tos]); return tos === 16 ? errors.get('EIO') : 0 },
    getTypeOfService() { events.push('get'); return mode === 'retry' ? errors.get('EIO') : 24 },
  }
  if (mode === 'absent') {
    delete handle.getsockname
    delete handle.getpeername
  }
  const socket = new net.Socket({ handle, manualStart: true })
  const closed = new Promise(resolve => socket.once('close', resolve))
  const record = name => events.push([name, socket._connecting, socket.pending,
    socket.localAddress, socket.localFamily, socket.localPort,
    socket.remoteAddress, socket.remoteFamily, socket.remotePort])
  if (mode !== 'late') {
    record('active')
    const address = socket.address()
    events.push(['same', address === socket.address(), address === socket._getsockname(),
      socket._getpeername() === socket._getpeername()])
    address.port = 4401
    record('mutate')
    for (const tos of [16, 16, 24, undefined]) {
      try {
        const v = tos === undefined ? socket.getTypeOfService() : socket.setTypeOfService(tos)
        events.push(['value', v === socket ? 'self' : v])
      } catch (e) { events.push(['err', e.name, e.code, e.errno, e.syscall, e.message]) }
    }
    socket.unref().ref()
  }
  socket.destroy()
  record('destroy')
  await closed
  record('close')
  events.push(['after', socket.address(), socket.getTypeOfService()])
  console.log(mode, JSON.stringify(events))
}

function endpoint(handle, method) {
  const out = { marker: true }
  const code = handle[method](out)
  return [code, Object.keys(out), out.address, out.family, out.port > 0]
}

async function tcp(late) {
  const events = []
  const host = '127.0.0.1'
  const server = net.createServer(client => client.end())
  await new Promise(resolve => server.listen(0, host, resolve))
  const socket = new net.Socket()
  const done = new Promise(resolve => socket.once('close', resolve))
  events.push(['idle', socket.address() === socket.address(), socket._connecting, socket.pending])
  events.push(['server', endpoint(server._handle, 'getsockname'), endpoint(server._handle, 'getpeername')])
  socket.connect(server.address().port, host, () => {
    if (late) return
    const address = socket.address()
    events.push(['active', socket.address() === address, socket.localPort === address.port,
      socket.remoteAddress, socket.remotePort === server.address().port, socket._connecting, socket.pending])
    address.port = 0
    events.push(['mutated', socket.localPort === 0, endpoint(socket._handle, 'getsockname'),
      endpoint(socket._handle, 'getpeername')])
  })
  events.push(['opening', socket._connecting, socket.pending, endpoint(socket._handle, 'getsockname')])
  await done
  events.push(['closed', socket.address(), socket.localPort, socket.remoteAddress,
    socket.remotePort === server.address().port, socket._connecting, socket.pending])
  await new Promise(resolve => server.close(resolve))
  console.log(late, JSON.stringify(events))
}

async function run() {
  for (const mode of ['ok', 'absent', 'retry', 'late']) await custom(mode)
  for (const late of [false, true]) await tcp(late)
}
let done = false
run().then(() => { done = true }, err => console.error(err))
process.on('exit', () => { if (!done) process.exitCode = 1 })
