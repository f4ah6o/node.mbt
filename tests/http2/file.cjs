'use strict';
const fs = require('node:fs');
const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const watchdog = setTimeout(() => { throw new Error('HTTP/2 file transfer stalled'); }, 3000);
const data = Buffer.alloc(196613);
for (let i = 0; i < data.length; i++) data[i] = i & 255;
const file = 'payload.bin';
fs.writeFileSync(file, data, { flag: 'wx' });
const fd = fs.openSync(file, 'r');
let handle;
const server = http2.performServerHandshake(a);
const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
server.on('stream', (stream, headers) => {
  stream.resume();
  if (headers[':path'] === '/missing') {
    stream.respondWithFile('does-not-exist.bin', {}, {
      onError(err) {
        stream.respond({ ':status': 404 });
        stream.end(err.code);
      },
    });
  } else if (headers[':path'] === '/head') {
    try {
      stream.respondWithFile(file);
    } catch (error) {
      stream.respond({ ':status': 200, 'x-total': error.code });
    }
  } else if (headers[':path'] === '/veto') {
    stream.respondWithFile(file, {}, {
      statCheck(stat) {
        stream.respond({ ':status': 304, 'x-total': String(stat.size) });
        return false;
      },
    });
  } else if (headers[':path'] === '/handle') {
    stream.respondWithFD(handle, { ':status': 206 }, { offset: 12, length: 300 });
  } else if (headers[':path'] === '/fd') {
    stream.respondWithFD(fd, { ':status': 206 }, {
      statCheck(stat, fields, range) {
        fields['x-total'] = String(stat.size);
        range.offset = 17;
        range.length = 509;
      },
    });
  } else if (headers[':path'] === '/range') {
    stream.respondWithFile(file, { ':status': 206 }, { offset: 128, length: 777 });
  } else {
    stream.respondWithFile(file, { 'content-type': 'application/octet-stream' }, {
      statCheck(stat, fields) { fields['x-total'] = String(stat.size); },
    });
  }
});
function request(path, expected) {
  return new Promise((resolve, reject) => {
    const req = client.request({ ':path': path, ':method': path === '/head' ? 'HEAD' : 'GET' });
    const chunks = [];
    let status, length, total;
    req.on('error', reject);
    req.on('response', h => {
      status = h[':status'];
      length = h['content-length'];
      total = h['x-total'];
    });
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (!body.equals(expected)) return reject(new Error('file bytes mismatch'));
      resolve([path, status, length, total, body.length]);
    });
    req.end();
  });
}
client.on('connect', async () => {
  handle = await fs.promises.open(file, 'r');
  const rows = await Promise.all([request('/full', data), request('/fd', data.subarray(17, 526)),
    request('/range', data.subarray(128, 905)), request('/missing', Buffer.from('ENOENT')),
    request('/handle', data.subarray(12, 312)), request('/veto', Buffer.alloc(0)),
    request('/head', Buffer.alloc(0))]);
  rows.push(['fd-still-open', fs.fstatSync(fd).size === data.length]);
  rows.push(['handle-still-open', (await handle.stat()).size === data.length]);
  await handle.close();
  fs.closeSync(fd);
  console.log(JSON.stringify(rows));
  client.close();
  server.close();
});
let closed = 0;
for (const session of [server, client]) session.on('close', () => {
  if (++closed === 2) { clearTimeout(watchdog); console.log('closed'); }
});
