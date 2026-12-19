'use strict';

const http2 = require('node:http2');
const tls = require('node:tls');
const fs = require('node:fs');
const pair = require('./duplex.cjs');
const watchdog = setTimeout(() => { throw new Error('extension test stalled'); }, 4000);
function result(action) {
  try { return action(); } catch (error) { return [error.name, error.code]; }
}
function exchange(secure, limit) {
  return new Promise((resolve, reject) => {
    const events = [];
    const origins = ['https://other.test/example'];
    const server = secure ? http2.createSecureServer({
      key: fs.readFileSync('server.key'), cert: fs.readFileSync('server.pem'), origins,
    }) : http2.createServer();
    server.on('sessionError', reject);
    server.on('session', session => {
      if (limit === 1) return;
      const outcomes = [
        result(() => session.origin(42)),
        result(() => session.origin('not a valid URL')),
        result(() => session.origin('file:///unit')),
        result(() => session.altsvc('clear', 0)),
        result(() => session.altsvc('clear', {})),
        result(() => session.altsvc('clear', { origin: '' })),
        result(() => session.altsvc('あ', 1)),
      ];
      events.push([session.constructor.name, outcomes]);
      session.origin();
      session.origin(new URL('https://next.test/path'), 'https://final.test/');
      session.altsvc('clear', new URL(origins[0]));
      session.altsvc('clear', { origin: 'https://final.test' });
    });
    server.on('stream', stream => {
      stream.session.altsvc('clear', stream.id);
      stream.respond({ ':status': 421 });
      stream.end();
    });
    const [a, b] = pair();
    server.emit('connection', a);
    const client = http2.connect((secure ? 'https' : 'http') + '://localhost', {
      maxOriginSetSize: limit,
      createConnection() {
        return secure ? tls.connect({
          socket: b, servername: 'localhost', ALPNProtocols: ['h2'], ca: fs.readFileSync('ca.pem'),
        }) : b;
      },
    });
    client.once('connect', () => {
      if (limit === 1) return;
      const request = client.request({ ':authority': 'other.test' });
      request.on('error', reject);
      request.on('response', headers => events.push([headers[':status'], client.originSet]));
      request.on('close', () => client.close());
      request.resume();
    });
    client.on('origin', names => {
      events.push(['origin', names, client.originSet]);
      // Mutating a returned array must leave the session's origin list alone.
      client.originSet.pop();
    });
    client.on('altsvc', (alt, origin, id) => events.push(['altsvc', alt, origin, id]));
    client.on('error', error => {
      if (limit === 1) events.push(['error', error.code]);
      else reject(error);
    });
    client.once('close', () => resolve([client.constructor.name, events]));
  });
}
async function main() {
  const validation = ['1', -1, NaN].map(maxOriginSetSize => result(() => http2.connect('https://localhost', {
    maxOriginSetSize, createConnection() { throw new Error('validation must precede connection'); },
  })));
  console.log(JSON.stringify(validation));
  for (const [secure, limit] of [[false, 8], [true, 8], [true, 1]]) {
    console.log(JSON.stringify(await exchange(secure, limit)));
  }
  clearTimeout(watchdog);
  console.log('closed');
}
main();
