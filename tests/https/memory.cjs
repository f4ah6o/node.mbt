'use strict';
const https = require('node:https');
const tls = require('node:tls');
const pair = require('./duplex.cjs');
const server = require('./server.cjs')(false);
class LocalAgent extends https.Agent {
  createConnection(options) {
    const [a, b] = pair();
    server.emit('connection', a);
    return tls.connect({ ...options, socket: b });
  }
}
require('./client.cjs')(new LocalAgent({ keepAlive: true, maxSockets: 1 }), 443);
