'use strict';

const { AsyncLocalStorage, createHook, executionAsyncResource } = require('node:async_hooks');
const { Duplex } = require('node:stream');
const http = require('node:http');
const storage = new AsyncLocalStorage();

function endpoint(onWrite) {
  const socket = new Duplex({
    read() {},
    write(data, encoding, cb) { cb(); onWrite?.(socket); },
  });
  socket.setTimeout = socket.setKeepAlive = socket.ref = socket.unref = socket.setNoDelay = () => socket;
  return socket;
}
module.exports = async function run() {
  const events = [], ids = new Map(), destroyed = [];
  const hook = createHook({
    init(id, type, trigger, owner) {
      if (type === 'HTTPCLIENTREQUEST' || type === 'HTTPINCOMINGMESSAGE') ids.set(id, type);
      if (ids.has(id) || type === 'QueuedRequest') {
        events.push(['init', type, storage.getStore(), owner.type, Object.keys(owner)]);
      }
    },
    destroy(id) { if (ids.has(id)) destroyed.push(ids.get(id)); },
  }).enable();
  const agent = new http.Agent({ maxSockets: 1, keepAlive: true });
  agent.createConnection = () => endpoint(socket => {
    // The writer's store must not replace the request's store.
    storage.run('transport', () => setImmediate(() => socket.push(Buffer.from(
      'HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: keep-alive\r\n\r\nx'))));
  });
  function send(n) {
    return storage.run('request-' + n, () => new Promise((resolve, reject) => {
      const req = http.get({ agent, host: 'localhost' }, res => {
        events.push(['response', n, storage.getStore(), executionAsyncResource().req === req]);
        for (const name of ['data', 'end']) res.on(name, () => events.push([name, n, storage.getStore()]));
      });
      req.on('error', reject);
      for (const name of ['socket', 'finish', 'close']) {
        req.on(name, () => events.push([name, n, storage.getStore()]));
      }
      req.once('close', resolve);
    }));
  }
  await Promise.all([send(1), send(2)]);
  await new Promise(setImmediate);
  await send(3);
  agent.destroy();
  const server = http.createServer((req, res) => {
    events.push(['request', req.url, storage.getStore(), executionAsyncResource().socket === req.socket]);
    res.end('ok');
  });
  const socket = endpoint();
  storage.run('accepted', () => server.emit('connection', socket));
  storage.run('reader', () => setImmediate(() => socket.push(Buffer.from(
    'GET /one HTTP/1.1\r\nHost: localhost\r\n\r\nGET /two HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'))));
  await new Promise(resolve => socket.once('finish', resolve));
  socket.destroy();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  hook.disable();
  console.log(JSON.stringify([events, destroyed]));
};
