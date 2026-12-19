'use strict';
const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const server = http2.performServerHandshake(a);
const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
const watchdog = setTimeout(() => { throw new Error('multiplexed session did not close'); }, 3000);
const C = http2.constants;
const incoming = [];
const response = [];
const payload = Buffer.alloc(256 * 1024, 173);
let slow;
function body(stream) {
  return new Promise((resolve, reject) => {
    const data = [];
    stream.on('data', chunk => data.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(data)));
    stream.on('error', reject);
  });
}
const cancelled = new Promise(resolve => {
  server.on('stream', (stream, headers) => {
    const path = headers[':path'];
    incoming.push([path, stream.endAfterHeaders, headers[':authority'], headers.host]);
    stream.resume();
    if (path === '/slow') {
      stream.additionalHeaders({ ':status': 103, link: '</asset>' });
      stream.respond({ 'x-state': 'running' });
      stream.end(payload);
    } else if (path === '/fast') {
      stream.respond({ ':status': 204 });
    } else if (path === '/cancel') {
      stream.on('close', () => resolve(stream.rstCode === C.NGHTTP2_CANCEL));
      stream.respond();
      stream.write('opened');
    } else if (path === '/push') {
      stream.pushStream({ ':path': '/asset' }, (err, asset) => {
        if (err) throw err;
        asset.respond({ 'content-type': 'text/plain' });
        asset.end('asset');
      });
      stream.respond();
      stream.end('main');
    }
  });
});
const pushed = new Promise((resolve, reject) => {
  client.on('stream', (stream, fields) => {
    let status;
    stream.on('push', h => { status = h[':status']; });
    body(stream).then(bytes => resolve([fields[':path'], status, bytes.toString()]), reject);
  });
});
client.once('connect', async () => {
  slow = client.request({ ':path': '/slow', host: 'local.test' });
  slow.on('headers', headers => response.push([headers[':status'], headers.link]));
  slow.on('response', headers => response.push([headers[':status'], headers['x-state'], slow.endAfterHeaders]));
  slow.end();
  const fast = client.request({ ':path': '/fast', ':method': 'POST' });
  fast.on('response', h => response.push([h[':status'], fast.endAfterHeaders]));
  fast.end();
  const empty = await body(fast);
  const echoed = await body(slow);
  const stream = client.request({ ':path': '/cancel' });
  stream.once('data', () => stream.close(C.NGHTTP2_CANCEL));
  stream.end();
  const reset = await cancelled;
  const main = client.request({ ':path': '/push' });
  main.end();
  const [parent, asset] = await Promise.all([body(main), pushed]);
  console.log(JSON.stringify([incoming, response, empty.length, echoed.equals(payload), reset,
    parent.toString(), asset]));
  client.close();
  server.close();
});
let closed = 0;
for (const session of [server, client]) session.on('close', () => {
  if (++closed === 2) { clearTimeout(watchdog); console.log('closed'); }
});
