'use strict';

const http = require('node:http');
const common = require('_http_common');
const incoming = require('node:_http_incoming');
const outgoing = require('_http_outgoing');
const agent = require('_http_agent');
const server = require('_http_server');
const { exchange } = require('./duplex.cjs');
const { Duplex } = require('node:stream');

function record(...values) {
  console.log(JSON.stringify(values));
}

// The request must apply its own high water mark before the socket arrives.
// A socket with a larger buffer may never need to emit a drain of its own.
async function upload(highWaterMark) {
  const socket = new Duplex({
    highWaterMark: 131072,
    read() {},
    write(data, encoding, callback) { callback(); },
  });
  socket.setTimeout = socket.setNoDelay = socket.setKeepAlive = () => socket;
  await new Promise((resolve, reject) => {
    const req = http.request({ highWaterMark, method: 'POST', createConnection: () => socket });
    req.on('error', reject);
    req.on('finish', () => socket.push(Buffer.from(
      'HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')));
    req.on('response', res => {
      res.on('end', () => socket.destroy());
      res.resume();
    });
    req.once('close', resolve);
    const ok = req.write(Buffer.alloc(2048));
    record('before', req.writableHighWaterMark, req[outgoing.kHighWaterMark], ok, req.writableNeedDrain);
    if (ok) req.end();
    else req.once('drain', () => {
      record('after', req.writableNeedDrain, req.socket === socket);
      req.end();
    });
  });
}

module.exports = async function () {
  record('identities', require('_http_client').ClientRequest === http.ClientRequest,
    agent.Agent === http.Agent, server.Server === http.Server, server.ServerResponse === http.ServerResponse,
    incoming.IncomingMessage === http.IncomingMessage, outgoing.OutgoingMessage === http.OutgoingMessage,
    common.methods === http.METHODS, common.methods.join(','));
  const original = http.globalAgent;
  const second = new agent.Agent();
  http.globalAgent = second;
  record('replace', agent.globalAgent === second);
  agent.globalAgent = original;
  record('restore', http.globalAgent === original);
  second.destroy();

  // Applications using light-my-request stage and then remove a field so
  // writeHead's additional fields remain visible through getHeaders().
  for (const before of ['none', 'remove', 'set-remove']) {
    const res = new http.ServerResponse({ method: 'GET', httpVersionMinor: 1, headers: {} });
    if (before === 'set-remove') res.setHeader('X-Staged', 'first');
    if (before !== 'none') res.removeHeader('X-Staged');
    res.writeHead(404.5, { 'X-Rendered': 'second', 'Content-Type': 'application/json' });
    record(before, res.statusCode, res.statusMessage, res.getHeaders());
  }
  for (const code of ['400.9', Infinity, 4294967497, 200n]) {
    const res = new http.ServerResponse({ method: 'GET', httpVersionMinor: 1, headers: {} });
    try {
      res.writeHead(code);
      record('status', String(code), res.statusCode, res.statusMessage);
    } catch (err) {
      record('status', String(code), err.name, err.code);
    }
  }

  const raw = ['X-Test', 'one', 'x-test', 'two', 'X-End', 'excluded'];
  const message = new http.IncomingMessage(null);
  message._addHeaderLines(raw, 4);
  message.complete = true;
  message._addHeaderLines(['Example', 'trailer'], 2);
  record('fields', message[incoming.kHeadersCount], message.rawHeaders === raw, message.headers,
    message.headersDistinct, message.trailers, incoming.getRawHeader(message, 'x-test', false),
    incoming.getRawHeader(message, 'x-test', true), incoming.getRawHeader(message, 'x-end', false));
  const lazy = new http.IncomingMessage(null);
  lazy._addHeaderLines(['X-Name', 'initial', 'X-Test', 'value', 'X-Skip', 'excluded'], 4);
  lazy.rawHeaders[1] = 'before';
  record('lazy', Object.hasOwn(lazy, 'headers'), lazy.headers, lazy.headersDistinct);
  lazy.headers = null;
  lazy.rawHeaders[1] = 'after';
  record('reloaded', lazy.headers, lazy.headersDistinct);
  record('ascii', incoming.asciiEqualIgnoreCase('X-Example', 'x-example'),
    incoming.asciiEqualIgnoreCase('X-Example', 'x-Example'), incoming.asciiEqualIgnoreCase('Ü', 'ü'));
  record('option', outgoing.parseUniqueHeadersOption(null),
    [...outgoing.parseUniqueHeadersOption(['X-Foo', 'X-Bar', 'x-foo'])]);
  const events = [];
  const socket = { readable: true, pause() { events.push('pause'); }, resume() { events.push('resume'); },
    _handle: { hasPendingRead() { events.push('peek'); return true; } } };
  incoming.readStart(socket);
  incoming.readStop(socket);
  socket._paused = true;
  incoming.readStart(socket);
  const pending = agent.hasPendingRead(socket);
  socket.connecting = true;
  record('socket', pending, agent.hasPendingRead(socket), events);

  class In extends http.IncomingMessage {}
  class Out extends http.ServerResponse {}
  const listener = http.createServer({
    IncomingMessage: In, ServerResponse: Out, uniqueHeaders: ['X-Joined'], highWaterMark: 2345,
  }, (req, res) => {
    record('selected', listener[common.kIncomingMessage] === In, listener[server.kServerResponse] === Out,
      req instanceof In, res instanceof Out, req[incoming.kHeadersCount],
      incoming.getRawHeader(req, 'x-test', true), res[outgoing.kHighWaterMark],
      res[outgoing.kUniqueHeaders].has('x-joined'));
    res.sendDate = false;
    res.setHeader('X-Joined', ['first', 'second']);
    res.end('ok');
  });
  const reply = await exchange(listener, [
    'GET / HTTP/1.1\r\nHost: local\r\nx-Test: a\r\nX-test: b\r\nConnection: close\r\n\r\n',
  ]);
  record('reply', reply.toString('latin1'));
  const trailers = http.createServer((req, res) => {
    const merged = req.trailers, distinct = req.trailersDistinct, raw = req.rawTrailers;
    req.once('end', () => {
      record('retained', merged === req.trailers, distinct === req.trailersDistinct,
        raw === req.rawTrailers, merged, distinct, req.rawTrailers);
      res.end('ok');
    });
    req.resume();
  });
  await exchange(trailers, [
    'POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n',
    '3\r\nabc\r\n0\r\nX-Final: yes\r\nX-Final: again\r\n\r\n',
  ]);
  await upload(1024);
  await upload(131072);
};
