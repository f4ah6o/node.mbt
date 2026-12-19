'use strict';

const http = require('node:http');
const http2 = require('node:http2');
const { readFileSync } = require('node:fs');
const { gzipSync } = require('node:zlib');
const { once } = require('node:events');
const secure = require('./profile.json').profile === 'got-h2';

function start(listen) {
  const server = secure ? http2.createSecureServer({
    key: readFileSync('server.key'), cert: readFileSync('server.pem'),
  }) : http.createServer();
  const requests = [], sessions = new Set();
  let connections = 0, attempts = 0, cacheMisses = 0;
  let subscriptionClosed;
  server.on('connection', () => connections++);
  server.on('session', session => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
  });
  server.on('request', async (req, res) => {
    if (req.httpVersionMajor !== (secure ? 2 : 1) || req.headers['x-trace'] !== 'client') {
      throw new Error('unexpected version or missing request hook');
    }
    if (secure && req.socket.alpnProtocol !== 'h2') throw new Error('ALPN mismatch');
    const url = new URL(req.url, 'http://localhost');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const retry = req.headers['x-retry'];
    let payload = body.length;
    if (url.pathname.startsWith('/forms/')) {
      const type = req.headers['content-type'];
      const form = await new Response(body, { headers: { 'content-type': type } }).formData();
      const file = form.get('attachment');
      const bytes = new Uint8Array(await file.arrayBuffer());
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] !== (i % 251)) throw new Error('multipart body mismatch');
      }
      payload = [form.getAll('tag'), file.name, file.type, bytes.length];
    }
    requests.push([req.method, req.url, req.httpVersion, retry, payload, connections]);
    function json(value) {
      const data = gzipSync(JSON.stringify(value));
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.write(data.subarray(0, 5));
      setImmediate(() => res.end(data.subarray(5)));
    }
    switch (url.pathname) {
      case '/jump':
        return res.writeHead(302, { location: '/entries?q=' + encodeURIComponent('東京') }).end();
      case '/entries':
        return json({ q: url.searchParams.get('q'), method: req.method });
      case '/pages': {
        const page = Number(url.searchParams.get('page') ?? 1);
        if (page < 3) res.setHeader('link', '</index>; rel="first", <?page=' + (page + 1) + '>; rel="next"');
        return json([page * 10, page * 10 + 1]);
      }
      case '/cached':
        res.setHeader('cache-control', 'public, max-age=60');
        return json({ requests: ++cacheMisses });
      case '/transient':
        if (++attempts === 1) return res.writeHead(503).end('try again');
        return json({ attempts, retry });
      case '/items':
        if (req.headers['content-type'] !== 'application/json') throw new Error('missing JSON type');
        return json(JSON.parse(body));
      case '/forms/upload':
        return res.writeHead(307, { location: '/forms/store' }).end();
      case '/forms/store':
        return json(payload);
      case '/echo':
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        for (let i = 0; i < body.length; i += 16387) {
          if (!res.write(body.subarray(i, i + 16387))) await once(res, 'drain');
        }
        return res.end();
      case '/watch':
        subscriptionClosed = new Promise(resolve => res.once('close', resolve));
        return res.write('ready');
      case '/stop':
        await subscriptionClosed;
        res.once('finish', () => {
          console.log(JSON.stringify(requests));
          if (listen) server.close(() => console.log('CLOSED'));
          for (const session of sessions) session.close();
        });
        return res.end('done');
      default:
        return res.writeHead(404).end('missing');
    }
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
