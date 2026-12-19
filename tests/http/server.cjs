'use strict';

const http = require('node:http');
let interrupted = 0;
const uses = new WeakMap();
class Response extends http.ServerResponse {
  constructor(...args) {
    super(...args);
    // Also suppress the changing Date on automatic 503 responses.
    this.sendDate = false;
  }
}
const server = http.createServer({ ServerResponse: Response }, (req, res) => {
  const count = (uses.get(req.socket) || 0) + 1;
  uses.set(req.socket, count);
  res.setHeader('X-Use', String(count));
  req.on('aborted', () => { interrupted++; });
  req.on('error', err => {
    if (err.code !== 'ECONNRESET') throw err;
  });
  if (req.url === '/stop') {
    res.end('stopping');
    server.close(() => console.log('CLOSED'));
  } else if (req.url === '/status') {
    res.end(String(interrupted));
  } else if (req.url === '/delayed') {
    setTimeout(() => res.end(req.url), 20);
  } else if (req.url === '/write') {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.write(Buffer.from([255, 1]));
    setImmediate(() => res.end(Buffer.from([0, 2, 128])));
  } else if (req.url === '/corked') {
    res.cork();
    if (!res.write('first') || res.write(Buffer.alloc(131089, 97)) || !res.writableNeedDrain) {
      throw new Error('unexpected HTTP backpressure');
    }
    res.once('drain', () => {
      if (res.writableNeedDrain) throw new Error('drain did not clear the pending write');
      res.end('last');
    });
    res.uncork();
  } else if (req.url.startsWith('/echo') && req.method === 'POST') {
    const body = [];
    req.on('data', part => body.push(part));
    req.on('end', () => {
      res.statusCode = 201;
      res.setHeader('X-Complete', String(req.complete));
      res.setHeader('X-Final', req.trailers['x-final'] || '-');
      res.end(Buffer.concat(body));
    });
  } else if (req.url.startsWith('/value/')) {
    res.end(req.method + ' ' + req.url + ' ' + req.headers['x-input']);
  } else {
    res.statusCode = 404;
    res.end(req.url);
  }
});
server.maxRequestsPerSocket = 2;
server.on('dropRequest', req => console.log('DROP', req.url));
server.on('upgrade', (req, socket, head) => {
  const parts = [];
  function collect(data) {
    parts.push(data);
    const all = Buffer.concat(parts);
    if (all.length < 5) return;
    socket.removeListener('data', collect);
    socket.end(Buffer.concat([
      Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n'),
      all,
    ]));
  }
  socket.on('data', collect);
  collect(head);
});
server.once('error', err => {
  console.error('LISTEN_ERROR ' + err.code);
  process.exitCode = 1;
});
server.listen(0, '127.0.0.1', () => {
  console.log('LISTEN ' + server.address().port);
});
