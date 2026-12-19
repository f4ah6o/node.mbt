'use strict';

const { profile } = require('./profile.json');
const h2 = profile === 'undici-events-h2c';
const http = require(h2 ? 'node:http2' : 'node:http');
const tick = () => new Promise(setImmediate);

function start(listen) {
  const requests = [];
  let connections = 0;
  const server = http.createServer(async (req, res) => {
    if (req.httpVersionMajor !== (h2 ? 2 : 1)) throw new Error('unexpected HTTP version');
    const id = req.headers['last-event-id'];
    requests.push([req.url, id, req.headers.accept, req.httpVersion, connections]);
    if (req.url === '/stop') {
      res.once('finish', () => {
        console.log(JSON.stringify(requests));
        if (listen) server.close(() => console.log('CLOSED'));
      });
      return res.end('done');
    }
    if (req.headers.accept !== 'text/event-stream') throw new Error('missing event stream Accept header');
    if (req.url === '/subscribe') return res.writeHead(307, { location: '/events' }).end();
    if (req.url !== '/events' || requests.length > 6) throw new Error('unexpected subscription');
    if (id === '43') return res.writeHead(204).end();
    if (id !== undefined && id !== '42') throw new Error('unexpected cursor');
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    res.flushHeaders();
    // Each response deliberately splits a CRLF and a UTF-8 character.
    const chunks = id === undefined ? [
      ': first\r', '\nretry: 10\r\nid: 42\r\nevent: note\r\ndata: ',
      Buffer.from('日本語').subarray(0, 1), Buffer.from('日本語').subarray(1),
      '\r', '\ndata: second\r\n\r', '\ndata: hello\n\n',
    ] : [
      'id: 43\r', '\nevent: update\r\ndata: ',
      Buffer.from('更新').subarray(0, 4), Buffer.from('更新').subarray(4), '\r\n\r\n',
    ];
    for (const part of chunks) {
      res.write(part);
      await tick();
    }
    res.end();
  });
  server.on('connection', () => connections++);
  if (listen) {
    server.on('error', err => {
      console.error('LISTEN_ERROR', err.code);
      process.exitCode = 1;
    });
    server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port));
  }
  return server;
}

module.exports = start;
if (require.main === module) start(true);
