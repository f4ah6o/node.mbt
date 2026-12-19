'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');
const { PerformanceObserver, performance } = require('node:perf_hooks');
const { exchange } = require('./duplex.cjs');

module.exports = async function run() {
  const rows = [];
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntriesByType('http')) {
      const { req, res } = entry.detail;
      rows.push([entry.name, entry.entryType, entry.startTime >= 0, entry.duration >= 0,
        req.method, req.url, req.headers.host, req.headers['x-in'], res.statusCode,
        res.statusMessage, res.headers['x-out']]);
    }
  });
  observer.observe({ type: 'http' });
  const server = http.createServer((req, res) => {
    req.resume();
    res.setHeader('X-Out', 'response');
    res.statusCode = 201;
    res.end('done');
  });
  await exchange(server, ['POST /post?size=1 HTTP/1.1\r\nHost: localhost\r\nX-In: request\r\n' +
    'Connection: close\r\nContent-Length: 1\r\n\r\nx']);
  for (const host of ['127.0.0.1', '::1']) {
    const socket = new Duplex({
      read() {},
      write(chunk, enc, done) {
        done();
        setImmediate(() => socket.push(Buffer.from(
          'HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nX-Out: client\r\nConnection: close\r\n\r\n')));
      },
    });
    socket.setTimeout = () => socket;
    await new Promise((resolve, reject) => {
      const req = http.request({ host, port: 8443, path: '/get?k=v', headers: {
        'X-In': 'a', Host: 'virtual.test',
      }, createConnection: () => socket }, res => {
        res.resume();
        res.once('end', resolve);
      });
      req.on('error', reject);
      req.end();
    });
  }
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  observer.disconnect();
  if (rows.length !== 3) throw new Error('missing HTTP measurements');
  console.log(JSON.stringify([rows, performance.getEntriesByType('http').length]));
};
