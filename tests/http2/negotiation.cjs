'use strict';
const fs = require('node:fs');
const tls = require('node:tls');
const http2 = require('node:http2');
const https = require('node:https');
const pair = require('./duplex.cjs');
const credentials = { ca: fs.readFileSync('ca.pem'), servername: 'localhost' };
const server = http2.createSecureServer({
  key: fs.readFileSync('server.key'), cert: fs.readFileSync('server.pem'), allowHTTP1: true,
});
function handler(req, res) {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    res.setHeader('x-version', req.httpVersion);
    res.end(req.url + Buffer.concat(chunks).toString());
  });
}
let continued = 0;
server.on('request', handler);
server.on('checkContinue', (req, res) => {
  continued++;
  res.writeContinue();
  handler(req, res);
});
function transport(protocols) {
  const [a, b] = pair();
  server.emit('connection', a);
  return tls.connect({ ...credentials, ALPNProtocols: protocols, socket: b });
}
async function requestHTTP2() {
  const session = http2.connect('https://localhost', {
    createConnection() { return transport(['h2', 'http/1.1']); },
  });
  const record = await new Promise((resolve, reject) => {
    session.on('error', reject);
    const req = session.request({ ':path': '/two' });
    let version;
    const chunks = [];
    req.on('response', h => { version = h['x-version']; });
    req.on('data', chunk => chunks.push(chunk));
    req.on('error', reject);
    req.on('end', () => resolve([session.alpnProtocol, session.socket.authorized,
      version, Buffer.concat(chunks).toString()]));
    req.end();
  });
  await new Promise(resolve => session.close(resolve));
  return record;
}
function requestHTTP1() {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: 'localhost', method: 'POST', path: '/one',
      headers: { expect: '100-continue', 'content-length': 5, connection: 'close' },
      createConnection() { return transport(['http/1.1']); },
    }, res => {
      const socket = res.socket;
      const chunks = [];
      res.on('error', reject);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve([socket.alpnProtocol, socket.authorized, res.headers['x-version'],
        Buffer.concat(chunks).toString()]));
    });
    req.on('error', reject);
    req.on('continue', () => req.end('hello'));
    req.flushHeaders();
  });
}
const watchdog = setTimeout(() => { throw new Error('TLS negotiation stalled'); }, 3500);
Promise.all([requestHTTP2(), requestHTTP1()]).then(rows => {
  console.log(JSON.stringify([rows, continued]));
  clearTimeout(watchdog);
  console.log('negotiated');
});
