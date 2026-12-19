'use strict';
const [a, b] = require('./duplex.cjs')();
const server = require('./server.cjs')(false, false);
server.on('session', session => session.on('close', () => console.log('SERVER_DONE')));
server.emit('connection', a);
require('./client.cjs')('http://127.0.0.1', { createConnection: () => b });
