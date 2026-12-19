'use strict';

const http = require('node:http');
const http2 = require('node:http2');
const { readFileSync } = require('node:fs');
const { gzipSync } = require('node:zlib');
const { profile, receipt } = require('./profile.json');
const secure = profile === 'undici-h2';
const h2 = secure || profile === 'undici-h2c' || profile === 'undici-multiplex';

function start(listen) {
  const server = secure ? http2.createSecureServer({
    key: readFileSync('server.key'), cert: readFileSync('server.pem'),
  }) : h2 ? http2.createServer() : http.createServer();
  const routes = [];
  const batch = profile === 'undici-pipeline' || profile === 'undici-multiplex'
    ? require('./concurrent.cjs').batch() : null;
  let connections = 0;
  server.on('connection', () => connections++);
  server.on('request', (req, res) => {
    if (req.httpVersionMajor !== (h2 ? 2 : 1) || (secure && req.socket.alpnProtocol !== 'h2')) {
      throw new Error('unexpected request protocol');
    }
    const url = new URL(req.url, 'http://localhost');
    const fields = [];
    req.on('data', data => fields.push(data));
    req.on('end', () => {
      const payload = Buffer.concat(fields);
      routes.push([req.method, url.pathname, payload.length, connections]);
      // node-fetch finalizes a redirect by aborting the old request. Compare
      // the exact switch point with Node, including all subsequent reuse.
      if (connections > (profile === 'node-fetch' && routes.length > 4 ? 2 : 1)) {
        throw new Error('connection not reused');
      }
      res.setHeader('x-protocol', req.httpVersion);
      if (batch && url.pathname !== '/stop') return batch(url.pathname, res);
      switch (url.pathname) {
        case '/hello':
          res.setHeader('content-type', 'application/json');
          return res.end(JSON.stringify([url.searchParams.get('name'), req.headers['x-client']]));
        case '/post':
          res.writeHead(201, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ text: JSON.parse(payload).text, bytes: payload.length }));
        case '/binary':
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.write(payload.subarray(0, 16381));
          return res.end(payload.subarray(16381));
        case '/redirect':
          res.writeHead(302, { location: '/gzip' });
          return res.end();
        case '/gzip':
          res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain; charset=utf-8' });
          return res.end(gzipSync(Buffer.from('redirect → 圧縮')));
        case '/stop':
          if (routes.length !== (batch && !receipt ? 6 : 7)) throw new Error('incomplete request sequence');
          res.once('finish', () => {
            console.log(JSON.stringify([profile, connections, routes]));
            if (listen) server.close(() => console.log('CLOSED'));
          });
          return res.end('done');
        default:
          res.writeHead(404);
          return res.end('missing');
      }
    });
  });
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
