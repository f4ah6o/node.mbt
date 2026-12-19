'use strict';
const { io } = require('socket.io-client');
const socket = io('http://127.0.0.1:' + Number(process.argv[2]) + '/board', {
  auth: { role: 'visitor' }, transports: ['websocket'], reconnection: false, timeout: 4000
});
socket.once('connect', () => {
  console.error('unexpected admission');
  process.exitCode = 1;
  socket.disconnect();
});
socket.once('connect_error', error => {
  console.log(JSON.stringify([error.message, error.data, socket.connected]));
  socket.disconnect();
});
