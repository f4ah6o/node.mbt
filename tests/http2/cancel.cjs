'use strict';

// Generate valid HTTP/2 bytes using the public client. Deliver its entire
// batch in a single read to check cancellation at dispatch boundaries.
const http2 = require('node:http2');
const { Duplex } = require('node:stream');
function transport(chunks) {
  const socket = new Duplex({
    read() {}, write(bytes, _, cb) { chunks.push(Buffer.from(bytes)); cb(); },
  });
  socket.setNoDelay = socket.setKeepAlive = socket.setTimeout = () => socket;
  return socket;
}
async function capture() {
  const chunks = [];
  const client = http2.connect('http://127.0.0.1', { createConnection: () => transport(chunks) });
  await new Promise(resolve => client.once('connect', resolve));
  const request = client.request({ ':method': 'POST' }, { waitForTrailers: true });
  const trailers = new Promise(resolve => {
    request.once('wantTrailers', () => {
      request.sendTrailers({ 'x-final': 'complete' });
      resolve();
    });
  });
  request.end('body');
  await trailers;
  client.request({ ':path': '/next' }).end();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const wire = Buffer.concat(chunks);
  client.destroy();
  return wire;
}
function cancel(wire, onData) {
  const socket = transport([]);
  const server = http2.createServer();
  const events = [];
  return new Promise((resolve, reject) => {
    server.on('sessionError', reject);
    server.on('session', session => session.once('close', () => setImmediate(() => resolve(events))));
    server.on('stream', stream => {
      events.push(['stream', stream.id]);
      stream.on('data', chunk => { events.push(['data', chunk.toString()]); socket.destroy(); });
      stream.on('trailers', () => events.push(['trailers']));
      stream.on('close', () => events.push(['close', stream.rstCode]));
      if (!onData) socket.destroy();
    });
    server.emit('connection', socket);
    socket.push(wire);
  });
}
const watchdog = setTimeout(() => { throw new Error('cancel test stalled'); }, 3000);
capture().then(async wire => {
  console.log(JSON.stringify([await cancel(wire, false), await cancel(wire, true)]));
  clearTimeout(watchdog);
  console.log('closed');
});
