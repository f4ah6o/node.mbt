'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');
const assert = require('node:assert/strict');

function inspect(options) {
  // Hold the request before socket assignment to compare exactly when
  // headers become immutable, and what the writer has queued at that point.
  const agent = { protocol: 'http:', defaultPort: 80, addRequest() {} };
  const req = http.request({ agent, host: '127.0.0.1', port: 8000, ...options });
  req.on('error', err => { throw err; });
  const initial = [req.headersSent, req._headerSent, req.outputSize, req.getHeaders(), req.shouldKeepAlive];
  req.end(options.method === 'POST' ? 'abc' : undefined);
  console.log(JSON.stringify([initial, req._header]));
  req.destroy();
}

async function continueRequest(raw) {
  const events = [];
  const wire = [];
  const socket = new Duplex({
    read() {},
    write(chunk, encoding, callback) {
      wire.push(Buffer.from(chunk));
      const message = Buffer.concat(wire).toString('latin1');
      if (events.length === 0 && message.includes('\r\n\r\n')) {
        // No application write() or end() until this interim response.
        assert.ok(message.endsWith('\r\n\r\n'));
        events.push('headers');
        setImmediate(() => this.push(Buffer.from('HTTP/1.1 100 Continue\r\n\r\n')));
      } else if (message.endsWith('abc')) {
        events.push('body');
        setImmediate(() => this.push(Buffer.from(
          'HTTP/1.1 201 Created\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')));
      }
      callback();
    },
  });
  socket.setKeepAlive = socket.setNoDelay = socket.setTimeout = () => socket;
  const headers = { Host: 'localhost', Expect: '100-continue', 'Content-Length': 3 };
  const agent = new http.Agent();
  agent.createConnection = () => socket;
  try {
    await new Promise((resolve, reject) => {
      const req = http.request({ method: 'POST', agent, headers: raw ? Object.entries(headers) : headers });
      req.once('error', reject);
      req.on('continue', () => {
        events.push('continue');
        req.end('abc');
      });
      req.on('information', info => events.push(info.statusCode));
      req.once('response', response => {
        events.push(response.statusCode);
        response.on('data', chunk => events.push(chunk.toString()));
        response.once('end', resolve);
        response.once('error', reject);
      });
    });
    console.log(JSON.stringify([raw, events, Buffer.concat(wire).toString('latin1')]));
  } finally {
    agent.destroy();
  }
}

module.exports = async function () {
  for (const options of [
    { headers: ['X-Tag', 'one', 'x-tag', 'two'] },
    { headers: [['X-Tag', 'one'], ['x-tag', 'two']] },
    { headers: { 'X-Tag': 'one', 'x-tag': 'two' } },
    { method: 'POST', headers: [['Host', 'localhost'], ['X-Tag', 'one']] },
    { method: 'POST', headers: { Expect: '100-continue', 'X-Tag': 'one' } },
    { method: 'POST', headers: ['Host', 'localhost', 'Expect', '100-continue'] },
    { setDefaultHeaders: false, headers: { 'X-Tag': 'one' } },
    { setDefaultHeaders: false, setHost: true },
    { setHost: 0 },
    { method: 'POST', setDefaultHeaders: false, headers: { host: 'localhost', 'content-length': 3 } },
    { method: 'CONNECT', path: 'localhost:9000' },
    { headers: { Host: '' } },
    { host: '::1' },
    { host: '[::1]' },
  ]) inspect(options);
  await continueRequest(false);
  await continueRequest(true);
};
