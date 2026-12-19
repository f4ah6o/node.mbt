'use strict';
const { createServer } = require('node:http');
const { Server } = require('socket.io');

const server = createServer((req, res) => {
  if (req.url === '/stop') {
    res.end('closing', () => io.close(() => console.log('closed')));
    return;
  }
  res.writeHead(404).end('missing');
});
const io = new Server(server, { serveClient: false });

io.of('/board').use((socket, next) => {
  const { role } = socket.handshake.auth;
  if (role === 'reader') return next();
  next(Object.assign(new Error('role unavailable'), { data: { role } }));
});
io.on('connection', socket => {
  socket.on('join', async (room, ack) => {
    await socket.join(room);
    ack(socket.rooms.has(room));
  });
  socket.on('publish', ({ text, bytes }, ack) => {
    socket.to('sample').emit('delivery', text, Buffer.from(bytes).reverse());
    ack({ size: bytes.length });
  });
});
server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port));
