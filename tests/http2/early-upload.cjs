'use strict';

const http2 = require('node:http2');
const pair = require('./duplex.cjs');
const watchdog = setTimeout(() => { throw new Error('early response stalled'); }, 4600);
function once(source, event) { return new Promise(resolve => source.once(event, resolve)); }

async function check(compatibility, deferred, size = 262144) {
  const [a, b] = pair();
  const server = http2.createServer();
  const sent = [], received = [];
  function reply(action) { if (deferred) setImmediate(action); else action(); }
  if (compatibility) {
    server.on('request', (req, res) => {
      if (req.url === '/next') return res.end('ready');
      for (const name of ['aborted', 'end', 'close']) req.on(name, () => sent.push([name, req.complete]));
      res.on('finish', () => sent.push(['finish']));
      reply(() => res.writeHead(413).end('too large'));
    });
  } else {
    server.on('stream', (stream, fields) => {
      if (fields[':path'] === '/next') return stream.end('ready');
      for (const name of ['aborted', 'end', 'close', 'finish']) stream.on(name, () => sent.push([name, stream.rstCode]));
      reply(() => { stream.respond({ ':status': 413 }); stream.end('too large'); });
    });
  }
  server.emit('connection', a);
  const client = http2.connect('http://127.0.0.1', { createConnection: () => b, maxSessionMemory: 1 });
  const req = client.request({ ':method': 'POST', ':path': '/upload' });
  const chunks = [];
  req.on('response', headers => received.push(['response', headers[':status']]));
  req.on('data', bytes => chunks.push(bytes));
  req.on('end', () => received.push(['end', Buffer.concat(chunks).toString()]));
  for (const name of ['aborted', 'close', 'finish', 'error']) {
    req.on(name, err => received.push([name, req.rstCode, err?.code]));
  }
  const closed = once(req, 'close');
  // More than the initial receive window. The server deliberately returns
  // its final response without consuming any of the request body.
  req.end(Buffer.alloc(size, 1), err => received.push(['callback', err?.code]));
  await closed;
  const next = client.request({ ':path': '/next' });
  const body = [];
  next.on('data', bytes => body.push(bytes));
  await once(next, 'close');
  if (Buffer.concat(body).toString() !== 'ready') throw new Error('connection did not survive');
  await new Promise(resolve => client.close(resolve));
  console.log(JSON.stringify([compatibility, deferred, size, sent, received, next.id]));
}

async function main() {
  for (const compatibility of [false, true]) {
    for (const deferred of [false, true]) await check(compatibility, deferred);
  }
  // An upload larger than the client session budget must still accept
  // the response on its own stream.
  await check(false, false, 1265432);
  clearTimeout(watchdog);
  console.log('closed');
}
main();
