'use strict';
const { Duplex } = require('node:stream');

// A JS-only transport exercises the public custom connection and handshake
// hooks with real HTTP/2 frames, including headers split across reads.
module.exports = function pair(observe) {
  const endpoints = [0, 1].map(i => {
    const socket = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(value, encoding, callback) {
        const bytes = Buffer.from(value);
        if (observe) observe(i, bytes);
        setImmediate(() => {
          const peer = endpoints[1 - i];
          if (!peer.destroyed) {
            if (bytes.length > 8) {
              peer.push(bytes.subarray(0, 7));
              peer.push(bytes.subarray(7));
            } else peer.push(bytes);
          }
          callback();
        });
      },
      final(callback) {
        setImmediate(() => {
          const peer = endpoints[1 - i];
          if (!peer.destroyed) peer.push(null);
          callback();
        });
      },
    });
    socket.setKeepAlive = socket.setNoDelay = socket.setTimeout = socket.ref = socket.unref = () => socket;
    return socket;
  });
  return endpoints;
};
