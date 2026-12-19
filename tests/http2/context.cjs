'use strict';

const http2 = require('node:http2');
const { AsyncLocalStorage, createHook, executionAsyncId } = require('node:async_hooks');
const storage = new AsyncLocalStorage();
const [a, b] = require('./duplex.cjs')();
const watchdog = setTimeout(() => { throw new Error('HTTP/2 context stalled'); }, 4200);
const resources = new Map();
const hook = createHook({
  init(id, type) { if (type.startsWith('HTTP2')) resources.set(id, type); },
}).enable();
function scope() { return [storage.getStore(), resources.get(executionAsyncId())]; }

async function main() {
  const server = http2.createServer();
  const arrival = [];
  server.on('stream', (stream, fields) => {
    const path = fields[':path'];
    arrival.push([path, storage.getStore()]);
    storage.run('writer-' + path, () => setImmediate(() => {
      stream.respond({}, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'x-result': path }));
      stream.end('data');
    }));
  });
  storage.run('accepted', () => server.emit('connection', a));
  const client = storage.run('session', () => http2.connect('http://127.0.0.1', { createConnection: () => b }));
  const settings = await new Promise(resolve => client.once('localSettings', () => resolve(scope())));
  const control = await Promise.all([
    storage.run('settings', () => new Promise(resolve => {
      client.settings({ maxConcurrentStreams: 10 }, () => resolve(scope()));
    })),
    storage.run('ping', () => new Promise(resolve => client.ping(() => resolve(scope())))),
  ]);
  function request(n) {
    return storage.run('stream-' + n, () => new Promise((resolve, reject) => {
      const events = [];
      const req = client.request({ ':path': '/' + n });
      req.on('error', reject);
      for (const name of ['response', 'data', 'trailers', 'end', 'close']) {
        req.on(name, () => events.push([name, storage.getStore()]));
      }
      req.once('close', () => resolve(events));
    }));
  }
  const results = await Promise.all([request(1), request(2)]);
  await new Promise(resolve => client.close(resolve));
  hook.disable();
  clearTimeout(watchdog);
  console.log(JSON.stringify([settings, control, arrival, results]));
  console.log('closed');
}
main();
