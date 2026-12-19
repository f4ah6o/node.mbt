'use strict';

const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const server = http2.performServerHandshake(a);
const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
const watchdog = setTimeout(() => { throw new Error('header test stalled'); }, 3000);
const observations = [];
server.on('stream', (stream, fields) => {
  observations.push(['request', fields[':method'], fields[':path'], fields.example, fields.cookie,
    fields[http2.sensitiveHeaders]]);
  stream.resume();
  stream.once('end', () => {
    try { stream.additionalHeaders([':status', 103]); } catch (error) { observations.push(error.code); }
    try { stream.pushStream([':path', '/asset'], () => {}); } catch (error) { observations.push(error.code); }
    stream.additionalHeaders({ ':status': 103, link: '</a>' });
    const response = [':status', 203, 'set-cookie', 'one=1', 'set-cookie', 'two=2', 'X-Locale', 'ja'];
    response[http2.sensitiveHeaders] = ['X-LOCALE'];
    stream.respond(response, { sendDate: false, waitForTrailers: true });
    stream.on('wantTrailers', () => {
      try { stream.sendTrailers(['x-done', 'ok']); } catch (error) { observations.push(error.code); }
      stream.sendTrailers({ 'x-done': 'ok' });
    });
    stream.end('body');
  });
});
client.once('connect', async () => {
  observations.push(String(http2.sensitiveHeaders));
  for (const strictSingleValueFields of ['true', null]) {
    try { http2.createServer({ strictSingleValueFields }); }
    catch (error) { observations.push([error.name, error.code]); }
  }
  for (const headers of [
    { ':method': 'CONNECT' },
    { ':method': 'CONNECT', ':authority': 'local.test', ':scheme': 'http' },
    [':method', 'CONNECT', ':authority', 'local.test', ':path', '/'],
    [':method', 'GET', ':method', 'POST'],
    { 'user-agent': ['first', 'second'] },
    { 'ETag': 'first', etag: 'second' },
    { 'content-language': ['en', 'ja'] },
    { 'if-none-match': ['"one"', '"two"'] },
    { 'retry-after': [2, 3] },
    ['Location', '/a', 'location', '/b'],
    null,
  ]) {
    try { client.request(headers).end(); }
    catch (error) { observations.push([error.name, error.code]); }
  }
  const request = [':path', '/example', 'example', 'abc', 'example', 'def', 'X-Locale', 'ja',
    'cookie', 'one=1', 'cookie', 'two=2'];
  request[http2.sensitiveHeaders] = ['X-LOCALE'];
  const stream = client.request(request);
  observations.push(['sent', Object.getPrototypeOf(stream.sentHeaders) === null, stream.sentHeaders.example]);
  stream.on('headers', fields => observations.push(['info', fields[':status'], fields.link]));
  stream.on('response', fields => observations.push(['response', fields[':status'], fields['set-cookie'],
    fields[http2.sensitiveHeaders]]));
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
