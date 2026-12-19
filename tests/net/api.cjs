const net = require('node:net')
const dns = require('node:dns')
if (net !== require('net') || dns.promises !== require('node:dns/promises')) throw new Error('builtin alias')
const inputs = [
  '', '127.0.0.1', '01.2.3.4', '255.255.255.255', '256.0.0.1', '0x7f.0.0.1',
  '127.1', '1.2.3.4.', '1.2.3.4\n', '1.2.3.4/32', 'localhost', '::', '::1',
  '::ffff:127.0.0.1', '1:2:3:4:5:6:1.2.3.4', '1:2:3:4:5:6:7:8', '1:2:3::4::5',
  ':::', 'fe80::1%eth0', 'fe80::1%foo_bar', '::1%', '::ffff:127.0.0.001', null, 4,
]
console.log(JSON.stringify(inputs.map(s => [net.isIP(s), net.isIPv4(s), net.isIPv6(s)])))
const invalid = [
  () => net.connect({ port: -1 }), () => net.createServer().listen(65536),
  () => net.createServer().listen({}), () => net.connect({}), () => new net.Socket(-1),
  () => new net.Socket({ objectMode: true }), () => new net.Socket().setTimeout(-1),
  () => new net.Socket().setTimeout('x'), () => dns.lookup('', () => {}),
  () => dns.lookup('localhost', { family: 7 }, () => {}),
  () => dns.lookup('localhost', { order: 'bad' }, () => {}),
  () => dns.lookup('localhost', { all: 1 }, () => {}),
  () => dns.lookup('localhost', { hints: 1 }, () => {}),
  () => dns.lookupService('invalid', 0, () => {}), () => dns.setDefaultResultOrder('bad'),
]
console.log(invalid.map(fn => {
  try { fn(); return 'missing' } catch (e) { return e.name + '/' + e.code }
}).join(','))
const socket = new net.Socket()
console.log(socket.pending, socket.connecting, socket.readyState, socket.bytesRead, socket.bytesWritten)
socket.on('close', () => console.log(socket.destroyed, socket.readyState, socket.pending))
socket.destroy()
net.createServer().close(err => console.log(err.code))
