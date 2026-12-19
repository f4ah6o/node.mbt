'use strict';

// Feed the public Server connection listener with a byte stream. This exercises
// HTTP parsing and backpressure without claiming to establish a TCP connection.
const { Duplex } = require('node:stream');

function exchange(server, chunks) {
  return new Promise((resolve, reject) => {
    const output = [];
    const socket = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(data, encoding, callback) {
        output.push(Buffer.from(data));
        callback();
      },
    });
    socket.setNoDelay = socket.setKeepAlive = socket.setTimeout = () => socket;
    socket.remoteAddress = socket.localAddress = '127.0.0.1';
    socket.on('error', reject);
    socket.once('finish', () => {
      socket.destroy();
      resolve(Buffer.concat(output));
    });
    server.emit('connection', socket);
    for (const chunk of chunks) {
      socket.push(typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk);
    }
  });
}

module.exports = { exchange };
