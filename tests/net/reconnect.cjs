const net = require('node:net')
const server = net.createServer({ allowHalfOpen: true }, peer => {
  const messages = []
  peer.on('data', part => messages.push(part))
  peer.on('end', () => peer.end(Buffer.concat(messages).reverse()))
})
const client = new net.Socket()
let index = 0
const pending = []
const payloads = ['first', '二番目', 'x']
function start() {
  client.connect(server.address().port, '127.0.0.1', () => {
    console.log('connected', index, client.destroyed, client.readyState, client.bytesRead, client.bytesWritten)
    client.end(payloads[index])
  })
}
client.on('data', chunk => pending.push(chunk))
client.on('close', hadError => {
  const received = Buffer.concat(pending.splice(0))
  if (!received.equals(Buffer.from(payloads[index]).reverse())) throw new Error('lost payload')
  console.log('closed', index, hadError, client.bytesRead, client.bytesWritten, received.toString('hex'))
  if (++index < payloads.length) start()
  else server.close(() => console.log('done', index))
})
server.listen(0, '127.0.0.1', start)
