const udp = require('node:dgram')
const s = udp.createSocket('udp4')
console.log(s.getSendQueueCount(), s.getSendQueueSize())
const calls = [
  () => udp.createSocket('bad'), () => s.address(), () => s.remoteAddress(), () => s.disconnect(),
  () => s.send(42, 0), () => s.send('a', -1), () => s.send('abc', -1, 2, 0, '127.0.0.1'),
  () => s.connect(-1), () => s.getRecvBufferSize(), () => s.getSendBufferSize(),
]
console.log(calls.map(fn => {
  try { fn(); return 'missing' } catch (e) { return e.name + '/' + e.code }
}).join(','))
s.close(() => console.log('closed'))
try { s.close() } catch (e) { console.log(e.code) }
