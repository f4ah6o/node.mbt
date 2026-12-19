'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');

// Control when an idle socket becomes readable, independently of the
// event-loop poll. Real TCP readiness is covered separately by tests/net.
async function exercise(mode) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const events = [];
  let connections = 0, first;
  agent.on('free', socket => events.push(['free', !!socket._httpMessage]));
  agent.createConnection = () => {
    const number = ++connections;
    const socket = new Duplex({
      read() {},
      write(data, encoding, cb) {
        events.push(['write', number]);
        cb();
        setImmediate(() => socket.push(Buffer.from(
          'HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: keep-alive\r\n\r\nx')));
      },
    });
    if (!first) first = socket;
    socket.pendingData = false;
    socket._handle = {
      reading: true,
      getAsyncId() { return number; },
      hasPendingRead() { return socket.pendingData; },
    };
    socket.ref = socket.unref = socket.setNoDelay = socket.setKeepAlive = socket.setTimeout = () => socket;
    socket.on('free', () => events.push(['socket free', number, !!socket._httpMessage]));
    if (mode === 'connect-error') {
      process.nextTick(() => socket.destroy(Object.assign(new Error('unavailable'), { code: 'ECONNREFUSED' })));
    }
    return socket;
  };
  function get(n) {
    return new Promise(resolve => {
      const req = http.get({ agent, host: 'localhost', path: '/' + n }, res => {
        events.push(['response', n, req.reusedSocket]);
        res.resume();
        res.once('end', () => {
          events.push(['end', n, !!res.socket, req.closed, req.destroyed]);
          if (mode === 'pending-queue' && n === 1) first.pendingData = true;
        });
        res.once('close', () => events.push(['response close', n]));
      });
      req.on('error', err => events.push(['error', n, err.code]));
      req.once('close', () => {
        events.push(['close', n, req.closed, req.destroyed]);
        resolve();
      });
      if (mode === 'cancel') req.abort();
    });
  }
  if (mode === 'cancel' || mode === 'connect-error') await get(1);
  else if (mode === 'pending-queue' || mode === 'queued') await Promise.all([get(1), get(2)]);
  else {
    await get(1);
    const response = get(2);
    if (mode === 'pending-reuse') first.pendingData = true;
    await response;
  }
  await new Promise(setImmediate);
  agent.destroy();
  console.log(JSON.stringify([mode, events, connections]));
}

module.exports = async function run() {
  for (const mode of ['idle', 'queued', 'pending-queue', 'pending-reuse', 'cancel', 'connect-error']) {
    await exercise(mode);
  }
};
