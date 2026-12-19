'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');

function transport() {
  const socket = new Duplex({ read() {}, write(bytes, encoding, done) { done(); } });
  socket.setTimeout = socket.setNoDelay = socket.setKeepAlive = () => socket;
  const closed = new Promise(resolve => socket.once('close', () => setImmediate(resolve)));
  return [socket, closed];
}
function observe(message) {
  const events = [];
  function mark(name) { events.push([name, message.complete, message.aborted, message.signal.aborted]); }
  message.signal.onabort = () => mark('abort');
  message.on('error', error => events.push(['error', error.code]));
  for (const name of ['aborted', 'close', 'end']) message.on(name, () => mark(name));
  return { events, mark };
}
async function serverCase(mode) {
  const [socket, closed] = transport();
  let record;
  const server = http.createServer((req, res) => {
    record = observe(req);
    if (mode === 'early') {
      res.destroy();
      return;
    }
    req.resume();
    req.on('end', () => setImmediate(() => {
      record.mark('delayed');
      if (mode === 'client') socket.destroy();
      else if (mode === 'response') res.destroy();
      else res.end('ok', () => {
        record.mark('finish');
        setImmediate(() => socket.destroy());
      });
    }));
  });
  server.emit('connection', socket);
  socket.push(Buffer.from('POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\n\r\nbody'));
  await closed;
  console.log(JSON.stringify(['server', mode, record.events]));
}
async function clientCase(mode) {
  const [socket, closed] = transport();
  let record;
  const req = http.get({ host: '127.0.0.1', createConnection: () => socket }, res => {
    record = observe(res);
    res.resume();
    if (mode === 'early') req.destroy();
    if (mode === 'peer') setImmediate(() => socket.destroy());
    if (mode === 'normal') res.once('close', () => socket.destroy());
  });
  req.once('finish', () => socket.push(Buffer.from(
    'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 4\r\n\r\n' + (mode === 'normal' ? 'body' : 'b'))));
  await closed;
  console.log(JSON.stringify(['client', mode, record.events]));
}
module.exports = async function run() {
  for (const mode of ['normal', 'early', 'client', 'response']) await serverCase(mode);
  for (const mode of ['normal', 'early', 'peer']) await clientCase(mode);
  const detached = new http.IncomingMessage(null);
  detached.destroy();
  console.log(JSON.stringify([detached.signal === detached.signal, detached.signal.aborted]));
};
