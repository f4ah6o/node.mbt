'use strict';
// Feed an RFC 7692 frame to ws after a complete HTTP upgrade on a Duplex.
const { Duplex } = require('node:stream');
const zlib = require('node:zlib');
const { WebSocketServer, Sender } = require('ws');
const server = new WebSocketServer({ noServer: true, perMessageDeflate: true });
const socket = new Duplex({ read() {}, write(chunk, encoding, done) { done(); } });
const request = {
  method: 'GET',
  url: '/echo',
  headers: {
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
    'sec-websocket-extensions': 'permessage-deflate',
  },
};
server.handleUpgrade(request, socket, Buffer.alloc(0), connection => {
  console.log(connection.extensions);
  const data = Buffer.from('🌐'.repeat(1024));
  connection.once('message', (payload, binary) => {
    if (binary || !payload.equals(data)) throw new Error('inconsistent compressed payload');
    console.log('received', payload.length);
    connection.terminate();
    server.close();
  });
  const compressed = zlib.deflateRawSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  const frame = Sender.frame(compressed.subarray(0, -4), { opcode: 1, fin: true, mask: true, rsv1: true });
  for (const part of frame) socket.push(part);
});
