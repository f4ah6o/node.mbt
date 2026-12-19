'use strict';

const http2 = require('node:http2');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const pair = require('./duplex.cjs');
const watch = setTimeout(() => { throw new Error('outbound transfer stalled'); }, 4600);

async function pressure(maxSessionMemory, size, cancel = false) {
  const [left, right] = pair();
  const server = http2.performServerHandshake(left, { maxSessionMemory });
  const client = http2.connect('http://127.0.0.1', {
    createConnection: () => right, settings: { initialWindowSize: 16384 },
  });
  const events = [];
  const payload = Buffer.alloc(size, 61);
  let upload;
  server.on('stream', (stream, headers) => {
    events.push(['server', stream.id]);
    stream.resume();
    if (headers[':path'] === '/large') {
      upload = stream;
      stream.end(payload);
    } else stream.end('ok');
  });
  async function get() {
    const req = client.request({ ':path': '/small' });
    const chunks = [];
    req.on('response', headers => events.push(['response', req.id, headers[':status']]));
    req.on('error', err => events.push(['error', req.id, err.code]));
    req.on('data', chunk => chunks.push(chunk));
    await new Promise(resolve => req.once('close', resolve));
    events.push(['close', req.id, req.rstCode, Buffer.concat(chunks).toString()]);
  }
  await once(client, 'remoteSettings');
  const first = client.request({ ':path': '/large' });
  await once(first, 'response');
  // Prevent a stream-level window update until the second request has
  // finished. Once the first stream drains another request must be possible.
  events.push(['queued', upload.bufferSize, upload.writableLength]);
  await get();
  const chunks = [];
  const closed = once(upload, 'close');
  if (cancel) first.close(http2.constants.NGHTTP2_CANCEL);
  first.on('data', chunk => chunks.push(chunk));
  await once(first, 'close');
  await closed;
  const expected = cancel ? payload.subarray(0, 16384) : payload;
  assert.ok(Buffer.concat(chunks).equals(expected));
  events.push(['complete', upload.bufferSize, upload.writableLength, expected.length, upload.rstCode]);
  await get();
  const done = Promise.all([once(client, 'close'), once(server, 'close')]);
  client.close();
  server.close();
  await done;
  console.log(JSON.stringify([maxSessionMemory, events]));
}

async function encoding() {
  const [left, right] = pair();
  const server = http2.performServerHandshake(left);
  const client = http2.connect('http://127.0.0.1', { createConnection: () => right });
  const sizes = [];
  server.once('stream', stream => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.once('end', () => stream.end(Buffer.concat(chunks)));
  });
  await once(client, 'remoteSettings');
  const req = client.request({ ':method': 'POST' });
  function record(label) {
    sizes.push([label, req.bufferSize, req.writableLength]);
  }
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.write('あ', () => record('first'));
  record('utf8');
  req.write(Buffer.from('abc'), () => record('second'));
  record('bytes');
  req.write('ff', 'hex', () => record('third'));
  record('hex');
  req.end('落', () => record('complete'));
  record('end');
  await once(req, 'close');
  const done = Promise.all([once(client, 'close'), once(server, 'close')]);
  client.close();
  server.close();
  await done;
  console.log(JSON.stringify([sizes, Buffer.concat(chunks).toString('hex')]));
}

async function main() {
  await pressure(1, 1265432);
  await pressure(1, 1265432, true);
  await pressure(2, 1265432);
  await pressure(1, 225443);
  await encoding();
  console.log('closed');
  clearTimeout(watch);
}
main();
