'use strict';
const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const events = [];
const watch = setTimeout(() => { throw new Error('compatibility request stalled'); }, 3000);
function attempt(action) {
  try { return action(); } catch (err) { return [err.name, err.code]; }
}
const server = http2.createServer((req, res) => {
  const initial = req.trailers;
  const raw = req.rawTrailers;
  function state(phase) {
    events.push([phase, req.aborted, req.complete, req.readableEnded, req.destroyed,
      req.closed, res.finished, res.writableFinished, !!res.socket, !!req.socket]);
  }
  state('initial');
  events.push(['fields', req.method, req.url, req.authority, req.scheme,
    Object.getPrototypeOf(initial) === Object.prototype, req.stream === res.stream, req.socket === res.socket,
    Object.hasOwn(req, 'headers'), Object.hasOwn(req, 'url'), Object.hasOwn(res, 'finished')]);
  events.push(['method errors', attempt(() => req.method = '  '), attempt(() => req.method = 32),
    attempt(() => req.authority = 'ignored'), attempt(() => req.headers = req.headers)]);
  req.method = 'PATCH';
  req.url = '/changed';
  events.push(['rewrite', req.headers[':method'], req.headers[':path']]);
  req.headers[':authority'] = 'example.test';
  req.headers[':path'] = '/routed';
  res.sendDate = 0;
  events.push(['route', req.authority, req.url, res.sendDate]);
  req.on('timeout', () => events.push(['request timeout']));
  res.on('timeout', () => events.push(['response timeout']));
  req.stream.emit('timeout');
  req.on('close', () => state('request close'));
  res.on('finish', () => state('response finish'));
  res.on('close', () => state('response close'));
  const chunks = [];
  req.on('data', chunk => { chunks.push(chunk); req.pause(); setImmediate(() => req.resume()); });
  req.once('end', () => {
    state('request end');
    events.push(['body', Buffer.concat(chunks).toString(), req.trailers === initial, req.rawTrailers === raw,
      initial['x-last'], raw]);
    res.end('ok', () => state('callback'));
  });
});
server.emit('connection', a);
const client = http2.connect('http://localhost', { createConnection: () => b });
const req = client.request({ ':method': 'POST', ':path': '/in' }, { waitForTrailers: true });
req.on('wantTrailers', () => req.sendTrailers({ 'x-last': 'ok' }));
req.end('payload');
req.resume();
req.on('close', () => client.close());
client.on('close', () => {
  clearTimeout(watch);
  console.log(JSON.stringify(events));
  console.log('closed');
});
