'use strict';
const { WebSocketServer } = require('ws');
const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/echo' });
wss.on('listening', () => console.log('LISTEN', wss.address().port));
wss.on('connection', socket => {
  socket.on('message', (data, binary) => {
    if (binary) socket.send(Buffer.from(data).reverse());
    else socket.send('echo:' + data.toString('utf8'));
  });
  socket.on('close', () => wss.close(() => console.log('closed')));
});
