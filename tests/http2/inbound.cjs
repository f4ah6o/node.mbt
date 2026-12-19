'use strict';

const http2 = require('node:http2');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const pair = require('./duplex.cjs');
const watch = setTimeout(() => { throw new Error('buffered transfer stalled'); }, 4500);
const payload = Buffer.alloc(1300000);
for (let i = 0; i < payload.length; ++i) payload[i] = i % 251;
const options = {
  maxSessionMemory: 1,
  connectionWindowSize: 2097152,
  settings: { initialWindowSize: 2097152 },
};

async function drainPaused(socket, readable) {
  readable.pause();
  await once(socket, 'pause');
  await new Promise(setImmediate);
  const queued = readable.readableLength + (readable.stream?.readableLength || 0);
  // Initial connection credit can split a DATA frame. Check the paused
  // queue against the configured budget within one frame on either side.
  assert.ok(socket.isPaused() && queued >= 1000000 - 16384 && queued <= 1000000 + 16384);
  const chunks = [];
  readable.on('data', chunk => chunks.push(chunk));
  const end = once(readable, 'end');
  readable.resume();
  await end;
  assert.ok(!socket.isPaused() && Buffer.concat(chunks).equals(payload));
}

async function exercise(upload) {
  const [a, b] = pair();
  const server = http2.createServer(options);
  let peer;
  server.once('session', session => { peer = session; });
  server.on('request', async (req, res) => {
    if (upload) {
      await drainPaused(a, req);
      res.end('stored');
    } else res.end(payload);
  });
  server.emit('connection', a);
  const client = http2.connect('http://127.0.0.1', { ...options, createConnection: () => b });
  await once(client, 'remoteSettings');
  const req = client.request({ ':method': upload ? 'POST' : 'GET' });
  const complete = once(req, 'close');
  if (upload) {
    const output = [];
    req.on('data', chunk => output.push(chunk));
    req.end(payload);
    await complete;
    assert.equal(Buffer.concat(output).toString(), 'stored');
  } else {
    await drainPaused(b, req);
    await complete;
  }
  const closed = Promise.all([once(client, 'close'), once(peer, 'close')]);
  client.close();
  peer.close();
  await closed;
  console.log(upload ? 'upload' : 'download', payload.length);
}

async function main() {
  await exercise(true);
  await exercise(false);
  clearTimeout(watch);
  console.log('closed');
}
main();
