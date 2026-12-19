'use strict';

const pair = require('./duplex.cjs');
const server = require('./server.cjs')(false);
const sockets = [];
require('./client.cjs')(8443, () => {
  const [a, b] = pair();
  sockets.push(a, b);
  server.emit('connection', a);
  return b;
}).then(() => console.log('APPLICATION_DONE'), err => {
  console.error(err.stack || err, err.cause?.stack);
  process.exitCode = 1;
}).finally(() => {
  for (const socket of sockets) socket.destroy();
});
