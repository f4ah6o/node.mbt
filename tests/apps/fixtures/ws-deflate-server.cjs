'use strict';
const { WebSocketServer } = require('ws');
const reset = process.argv[2] === 'reset';
const wss = new WebSocketServer({
  host: '127.0.0.1', port: 0, path: '/frames',
  perMessageDeflate: { threshold: 0, serverMaxWindowBits: 12, serverNoContextTakeover: reset },
});
wss.on('listening', () => console.log('LISTEN', wss.address().port));
wss.on('connection', socket => {
  socket.on('error', () => { process.exitCode = 1; });
  socket.on('close', () => wss.close(() => console.log('closed')));
  socket.on('pong', bytes => {
    if (bytes.toString() !== 'ready') throw new Error('unexpected pong');
    const input = Uint8Array.from({ length: 8192 }, (_, i) => (i * 7) & 255);
    socket.send(input, { compress: true });
    socket.send(input, { compress: true });
    socket.send('finished', { compress: false });
  });
  socket.send('前半'.repeat(1024), { fin: false, compress: true });
  socket.ping('ready');
  socket.send('後半'.repeat(1024), { fin: true });
});
