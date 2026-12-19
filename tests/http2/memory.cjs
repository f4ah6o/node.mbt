'use strict';
const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const server = http2.performServerHandshake(a);
const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
const watchdog = setTimeout(() => { throw Error('session did not complete'); }, 3000);
server.on('stream', (stream, headers) => {
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  stream.on('end', () => {
    stream.respond({ ':status': 201, 'x-test': headers[':path'] });
    stream.end(chunks.length ? Buffer.concat(chunks) : 'ok');
  });
});
function request(path, data) {
  return new Promise((resolve, reject) => {
    const req = client.request({ ':path': path, ':method': data ? 'POST' : 'GET' });
    let status, header;
    const chunks = [];
    req.on('error', reject);
    req.on('response', h => { status = h[':status']; header = h['x-test']; });
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const bytes = Buffer.concat(chunks);
      resolve([req.id, status, header, bytes.length, bytes.equals(data || Buffer.from('ok'))]);
    });
    req.end(data);
  });
}
client.on('connect', async () => {
  const results = await Promise.all([
    request('/get'), request('/binary', Buffer.alloc(98304, 201)),
    new Promise((resolve, reject) => client.ping(Buffer.from('12345678'), (err, ms, data) =>
      err ? reject(err) : resolve([ms >= 0, data.toString()]))),
    new Promise((resolve, reject) => client.settings({ maxConcurrentStreams: 7 }, (err, s) =>
      err ? reject(err) : resolve(s.maxConcurrentStreams))),
  ]);
  console.log(JSON.stringify(results));
  client.close();
  server.close();
});
let closed = 0;
for (const session of [client, server]) session.on('close', () => {
  if (++closed === 2) { clearTimeout(watchdog); console.log('closed'); }
});
