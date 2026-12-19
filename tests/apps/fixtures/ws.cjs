'use strict';
const { WebSocketServer } = require('ws');
const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/echo' });
wss.on('listening', () => console.log('LISTEN', wss.address().port));
wss.on('connection', socket => {
  // On a stalled shutdown preserve the transport state before the harness
  // times out. An unreferenced diagnostic must never keep the process alive.
  const server = wss._server;
  const network = socket._socket;
  const diagnostic = setTimeout(() => {
    console.error(JSON.stringify({
      socket: socket.readyState, sent: socket._closeFrameSent, received: socket._closeFrameReceived,
      receiverFinished: socket._receiver.writableFinished, ended: network.readableEnded,
      finished: network.writableFinished, destroyed: network.destroyed, closed: network.closed,
      listening: server.listening, connections: server._connections,
      httpSockets: server._httpSockets?.size, clients: wss.clients.size,
    }));
  }, 7000).unref();
  socket.on('message', (data, binary) => {
    if (binary) socket.send(Buffer.from(data).reverse());
    else socket.send('echo:' + data.toString('utf8'));
  });
  socket.on('close', () => wss.close(() => {
    clearTimeout(diagnostic);
    console.log('closed');
  }));
});
