'use strict';
const http = require('node:http');
const { Duplex } = require('node:stream');

class Response extends http.ServerResponse {
  constructor(...args) {
    super(...args);
    this.sendDate = false;
  }
}
const tick = () => new Promise(setImmediate);

async function observe(label, setup, parts) {
  const events = [], chunks = [];
  const socket = new Duplex({
    read() {}, allowHalfOpen: true,
    write(data, encoding, cb) { chunks.push(Buffer.from(data)); cb(); },
  });
  socket.setTimeout = socket.setNoDelay = socket.setKeepAlive = () => socket;
  socket.on('finish', () => events.push('finish'));
  const server = http.createServer({ ServerResponse: Response }, (req, res) => {
    events.push(['request', req.url, res.shouldKeepAlive, res.maxRequestsOnConnectionReached, res._sent100]);
    res.end(req.url);
  });
  server.on('dropRequest', req => events.push(['drop', req.url]));
  setup(server, events);
  server.emit('connection', socket);
  for (const part of parts) {
    socket.push(Buffer.from(part));
    await tick();
  }
  await tick();
  console.log(JSON.stringify([label, Buffer.concat(chunks).toString(), events]));
  socket.destroy();
}

async function requests(limit, count, pipeline) {
  const parts = [];
  for (let i = 0; i < count; i++) {
    const close = i === count - 1 ? 'Connection: close\r\n' : '';
    parts.push('GET /' + i + ' HTTP/1.1\r\nHost: localhost\r\n' + close + '\r\n');
  }
  await observe([limit, count, pipeline], server => {
    server.maxRequestsPerSocket = limit;
  }, pipeline ? [parts.join('')] : parts);
}

async function expect(value, mode) {
  const message = 'POST /expect HTTP/1.1\r\nHost: localhost\r\nExpect: ' + value + '\r\nContent-Length: 0\r\n\r\n';
  await observe([value, mode], (server, events) => {
    if (mode === 'reject') server.on('checkContinue', (req, res) => {
      events.push('reject');
      res.writeHead(417).end('no');
    });
    if (mode === 'accept') server.on('checkContinue', (req, res) => {
      events.push('accept');
      res.writeContinue();
      res.end('ok');
    });
    if (mode === 'custom') server.on('checkExpectation', (req, res) => {
      events.push('custom');
      res.end('ok');
    });
  }, [message]);
}

module.exports = async function limits() {
  for (const limit of [0, 1, 2, 3]) {
    for (const count of [1, 2, 4]) {
      for (const pipeline of [true, false]) await requests(limit, count, pipeline);
    }
  }
  for (const value of ['100-continue', '100-Continue, custom', 'custom', '']) {
    for (const mode of ['default', 'accept', 'reject', 'custom']) await expect(value, mode);
  }
};
