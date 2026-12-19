'use strict';

const http = require('node:http');
const h2 = require('node:http2');
const { Stream } = require('node:stream');
const [a, b] = require('./duplex.cjs')();
const watchdog = setTimeout(() => { throw new Error('HTTP/2 response stalled'); }, 3000);
const serverEvents = [], clientEvents = [], warnings = [];
process.on('warning', warning => warnings.push([warning.name, warning.message]));
function result(fn) {
  try { return fn(); } catch (err) { return [err.name, err.code]; }
}
const server = h2.createServer((request, response) => {
  const res = response;
  const state = label => serverEvents.push([label, res.headersSent, res._header, res.finished,
    res.writableEnded, res.writableFinished, !!res.connection, res.getHeaderNames()]);
  serverEvents.push(['identity', res instanceof Stream, res instanceof http.OutgoingMessage,
    res.writableObjectMode, typeof res.getRawHeaderNames, typeof res.setHeaders]);
  state('initial');
  // HTTP/2 has no reason phrase or connection-specific response field.
  res.statusMessage = 'alternative';
  res.setHeader('Connection', 'close');
  serverEvents.push(['unsupported', res.statusMessage, res.hasHeader('connection')]);
  for (const [key, value] of [['X-A', 3], [' X-B ', 'value'], [':path', '/other'], ['X-C', null],
    ['X-D', undefined], ['X-E', ['one', 'two']]]) {
    serverEvents.push([key, result(() => res.setHeader(key, value)), res.hasHeader(key), res.getHeader(key)]);
  }
  res.removeHeader('x-a');
  res.appendHeader('x-e', ['three', 'four']);
  res.setHeader('Set-Cookie', ['a=1', 'b=2']);
  const copy = res.getHeaders();
  copy['x-b'] = 'unrelated';
  serverEvents.push(['headers', Object.getPrototypeOf(copy) === null, res.getHeaders()]);
  serverEvents.push(['write head', res.writeHead(203, { 'x-info': 'test' }) === res]);
  state('sent');
  serverEvents.push(['late', result(() => res.setHeader('x-late', 1)),
    result(() => res.removeHeader('x-b')), result(() => res.appendHeader('x-e', 'late'))]);
  res.setTrailer('X-Final', 'done');
  res.once('finish', () => state('finish'));
  res.once('close', () => state('close'));
  request.resume();
  res.end('ok');
  state('ended');
});
server.emit('connection', a);
const client = h2.connect('http://127.0.0.1', { createConnection: () => b });
const stream = client.request();
stream.once('response', fields => clientEvents.push([fields[':status'], fields['x-b'], fields['x-e'],
  fields['set-cookie'], fields['x-info'], fields.connection, !!fields.date]));
stream.once('trailers', fields => clientEvents.push(['trailer', fields['x-final']]));
stream.on('data', bytes => clientEvents.push(['body', bytes.toString()]));
stream.once('end', () => client.close());
client.once('close', () => {
  clearTimeout(watchdog);
  console.log(JSON.stringify([serverEvents, clientEvents, warnings]));
  console.log('closed');
});
