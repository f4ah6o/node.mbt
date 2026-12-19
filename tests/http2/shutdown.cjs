'use strict';

const { readFileSync } = require('node:fs');
const http2 = require('node:http2');
const tls = require('node:tls');
const pair = require('./duplex.cjs');
const watchdog = setTimeout(() => { throw new Error('HTTP/2 shutdown stalled'); }, 4200);

async function drain() {
  const [a, b] = pair();
  const records = [];
  const server = http2.createServer();
  let closing;
  server.on('stream', stream => {
    const session = stream.session;
    stream.resume();
    stream.respond();
    stream.write('first/');
    const result = server.close();
    closing = [result === undefined, session.closed, session.destroyed, stream.closed];
    setImmediate(() => stream.end('last'));
  });
  server.emit('connection', a);
  const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
  client.on('goaway', (code, id) => records.push(['goaway', code, id]));
  const req = client.request();
  const chunks = [];
  req.on('data', part => chunks.push(part));
  req.on('end', () => records.push(['done', Buffer.concat(chunks).toString()]));
  await new Promise(resolve => client.on('close', resolve));
  records.push(['close', client.closed, client.destroyed]);
  console.log(JSON.stringify([closing, records]));
}
async function missingProtocol(custom) {
  const [a, b] = pair();
  const server = http2.createSecureServer({
    key: readFileSync('server.key'), cert: readFileSync('server.pem'), unknownProtocolTimeout: 500,
  });
  const events = [];
  server.on('secureConnection', socket => events.push(['secure', socket.alpnProtocol]));
  server.on('session', () => { throw new Error('unexpected h2 session'); });
  if (custom) server.on('unknownProtocol', socket => {
    events.push(['unknown', socket.alpnProtocol]);
    setImmediate(() => socket.end('local'));
  });
  server.emit('connection', a);
  const client = tls.connect({ socket: b, ca: readFileSync('ca.pem'), servername: 'localhost' });
  const chunks = [];
  client.on('data', chunk => chunks.push(chunk));
  client.once('end', () => client.end());
  await new Promise(resolve => client.once('close', resolve));
  console.log(JSON.stringify([custom, events, Buffer.concat(chunks).toString()]));
}
async function main() {
  for (const n of [0, 1, 1.5, -1, 0xffffffff, 0x100000000, '123', null]) {
    const result = [n];
    for (const make of [http2.createServer, http2.createSecureServer]) {
      try { make({ unknownProtocolTimeout: n }); result.push('ok'); }
      catch (err) { result.push([err.name, err.code]); }
    }
    console.log(JSON.stringify(result));
  }
  await drain();
  await missingProtocol(false);
  await missingProtocol(true);
  clearTimeout(watchdog);
  console.log('closed');
}
main();
