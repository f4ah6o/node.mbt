import { createServer } from 'node:http';
import { once } from 'node:events';
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const encoders = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync };
const original = '本文の検証';
const integrity = 'sha384-' + createHash('sha384').update(original).digest('base64');
const servers = [];
async function listen(handler) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
async function echo(req, res) {
  const chunks = [];
  for await (const part of req) chunks.push(part);
  res.end(JSON.stringify([req.method, Buffer.concat(chunks).toString(), req.headers['content-type'],
    req.headers.authorization, req.headers.cookie, req.headers['x-demo']]));
}
try {
  const other = await listen(echo);
  const origin = await listen((req, res) => {
    const path = req.url.slice(1);
    if (Object.hasOwn(encoders, path)) {
      const compressed = encoders[path](original);
      res.writeHead(200, { 'Content-Encoding': path, 'Content-Type': 'text/plain' });
      res.write(compressed.subarray(0, 2));
      res.end(compressed.subarray(2));
    } else if (path === 'same' || path === 'cross') {
      req.resume();
      res.writeHead(307, { location: path === 'same' ? '/echo' : other + '/echo' });
      res.end();
    } else if (path === 'pending') {
      res.write('not finished');
    } else {
      return echo(req, res);
    }
  });
  for (const codec of Object.keys(encoders)) {
    const response = await fetch(origin + '/' + codec, { integrity });
    console.log(codec, response.headers.get('content-encoding'), await response.text());
  }
  for (const path of ['same', 'cross']) {
    const response = await fetch(origin + '/' + path, {
      method: 'POST',
      headers: { authorization: 'Bearer dummy', cookie: 'sample=demo', 'x-demo': 'yes' },
      body: '再送',
    });
    console.log(response.status, response.redirected, await response.text());
  }
  const controller = new AbortController();
  const pending = await fetch(origin + '/pending', { signal: controller.signal });
  controller.abort();
  try { await pending.text(); } catch (error) { console.log(error.name); }
} finally {
  await Promise.all(servers.map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })));
}
