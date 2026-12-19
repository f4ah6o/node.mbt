'use strict';
const http2 = require('node:http2');
const fs = require('node:fs');

function start(secure, listening) {
  function handler(req, res) {
    if (!(req instanceof http2.Http2ServerRequest && res instanceof http2.Http2ServerResponse))
      throw new Error('expected HTTP/2 compatibility classes');
    res.setHeader('x-method', req.method);
    res.setHeader('x-version', req.httpVersion);
    res.setHeader('x-scheme', req.scheme);
    if (req.url === '/echo') {
      const chunks = [];
      req.on('data', bytes => chunks.push(bytes));
      req.on('end', () => {
        res.setHeader('x-inbound-trailer', req.trailers['x-final'] || 'missing');
        res.writeHead(201, { 'content-type': 'application/octet-stream' });
        res.addTrailers({ 'x-bytes': String(Buffer.concat(chunks).length) });
        for (const chunk of chunks) res.write(chunk);
        res.end();
      });
      return;
    }
    if (req.url === '/stop') {
      res.end('bye');
      if (listening) server.close(() => console.log('CLOSED'));
      return;
    }
    if (req.url === '/parts') {
      req.stream.session.altsvc('clear', req.stream.id);
      res.setHeader('set-cookie', ['a=1', 'b=2']);
      res.write('alpha');
      setImmediate(() => res.end('beta'));
      return;
    }
    if (req.url === '/head') {
      res.setHeader('content-length', 13);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end(req.url);
  }
  const server = secure ? http2.createSecureServer({
    key: fs.readFileSync('server.key'), cert: fs.readFileSync('server.pem'),
    origins: ['https://service.test/metadata'],
  }, handler) : http2.createServer(handler);
  server.on('session', session => session.altsvc('clear', 'https://service.test/metadata'));
  server.on('error', err => { console.error('LISTEN_ERROR ' + err.code); process.exitCode = 1; });
  if (listening) server.listen(0, '127.0.0.1', () => console.log('LISTEN ' + server.address().port));
  return server;
}
module.exports = start;
if (require.main === module) start(process.argv[2] === 'tls', true);
