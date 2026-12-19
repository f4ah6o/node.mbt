'use strict';

const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const server = http2.performServerHandshake(a);
const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
const watchdog = setTimeout(() => { throw new Error('header test stalled'); }, 3000);
const observations = [];
server.on('stream', (stream, fields) => {
  observations.push(['request', fields[':method'], fields[':path'], fields.example, fields.cookie]);
  stream.resume();
  stream.once('end', () => {
    try { stream.additionalHeaders([':status', 103]); } catch (error) { observations.push(error.code); }
    try { stream.pushStream([':path', '/asset'], () => {}); } catch (error) { observations.push(error.code); }
    stream.additionalHeaders({ ':status': 103, link: '</a>' });
    stream.respond([':status', 203, 'set-cookie', 'one=1', 'set-cookie', 'two=2'],
      { sendDate: false, waitForTrailers: true });
    stream.on('wantTrailers', () => {
      try { stream.sendTrailers(['x-done', 'ok']); } catch (error) { observations.push(error.code); }
      stream.sendTrailers({ 'x-done': 'ok' });
    });
    stream.end('body');
  });
});
client.once('connect', async () => {
  for (const headers of [
    { ':method': 'CONNECT' },
    { ':method': 'CONNECT', ':authority': 'local.test', ':scheme': 'http' },
    [':method', 'CONNECT', ':authority', 'local.test', ':path', '/'],
    [':method', 'GET', ':method', 'POST'],
    null,
  ]) {
    try { client.request(headers).end(); }
    catch (error) { observations.push([error.name, error.code]); }
  }
  const stream = client.request([':path', '/example', 'example', 'abc', 'example', 'def',
    'cookie', 'one=1', 'cookie', 'two=2']);
  observations.push(['sent', Object.getPrototypeOf(stream.sentHeaders) === null, stream.sentHeaders.example]);
  stream.on('headers', fields => observations.push(['info', fields[':status'], fields.link]));
  stream.on('response', fields => observations.push(['response', fields[':status'], fields['set-cookie']]));
  stream.on('trailers', fields => observations.push(['trailers', fields['x-done']]));
  stream.end();
  let body = '';
  for await (const bytes of stream) body += bytes;
  console.log(JSON.stringify([observations, body]));
  client.close();
  server.close();
});
let closed = 0;
for (const session of [server, client]) session.on('close', () => {
  if (++closed === 2) { clearTimeout(watchdog); console.log('closed'); }
});
