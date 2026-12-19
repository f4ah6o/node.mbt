'use strict';

// Use an actual TLS handshake over an asynchronous Duplex. The first request
// is cancelled before ALPN completes. Only the second reaches the server.
const http2 = require('node:http2');
const fs = require('node:fs');
const tls = require('node:tls');
const [a, b] = require('./duplex.cjs')();
const events = [];
const watchdog = setTimeout(() => { throw new Error('pending stream stalled'); }, 4000);
const server = http2.createSecureServer({
  key: fs.readFileSync('server.key'), cert: fs.readFileSync('server.pem'),
});
server.emit('connection', a);
server.on('stream', (stream, headers) => {
  const chunks = [];
  stream.on('data', bytes => chunks.push(bytes));
  stream.on('end', () => {
    events.push(['peer', stream.id, headers[':path'], Buffer.concat(chunks).toString(),
      stream.session.server === server, stream.headRequest]);
    stream.respond();
    stream.end('ok');
  });
});
const client = http2.connect('https://localhost', {
  createConnection: () => tls.connect({
    socket: b, ca: fs.readFileSync('ca.pem'), servername: 'localhost', ALPNProtocols: ['h2'],
  }),
});
function record(name, stream) {
  events.push([name, stream.pending, stream.id, stream.headersSent, stream.writableEnded,
    stream.writableFinished, stream.writableCorked, stream.bufferSize, stream.closed, stream.destroyed,
    stream.rstCode, !!stream.session, stream.sentHeaders[':path']]);
}
client.once('connect', () => events.push(['connect', request.pending, request.id]));
const controller = new AbortController();
const discarded = client.request({ ':path': '/cancel' }, { signal: controller.signal });
discarded.once('error', error => events.push(['error', error.name, error.code]));
discarded.once('close', () => record('cancelled', discarded));
record('initial', discarded);
controller.abort();
const request = client.request({ ':method': 'POST', ':path': '/upload' });
record('request', request);
request.once('ready', () => record('ready', request));
request.once('finish', () => record('finish', request));
request.once('close', () => {
  record('close', request);
  client.close();
});
request.write('a');
request.write(Buffer.from('bb'));
request.end('c');
record('queued', request);
request.resume();
client.once('close', () => {
  clearTimeout(watchdog);
  console.log(JSON.stringify(events));
  console.log('closed');
});
