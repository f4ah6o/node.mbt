'use strict';

const http2 = require('node:http2');
const { PerformanceObserver, performance } = require('node:perf_hooks');
const [a, b] = require('./duplex.cjs')();
const watchdog = setTimeout(() => { throw new Error('HTTP/2 measurements stalled'); }, 4000);
const rows = [];
const measured = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const observer = new PerformanceObserver(entries => {
  for (const entry of entries.getEntriesByType('http2')) {
    const d = entry.detail;
    const common = [entry.name, measured(entry.startTime), measured(entry.duration), Object.keys(d).sort()];
    if (entry.name === 'Http2Stream') {
      rows.push([...common, d.id, d.bytesRead, d.bytesWritten, measured(d.timeToFirstByte),
        measured(d.timeToFirstByteSent), measured(d.timeToFirstHeader)]);
    } else {
      // JS Duplex callbacks can split the final GOAWAY read across close.
      // Check the received byte lower bound, and compare the number of
      // completed frames and the bytes written by each endpoint exactly.
      rows.push([...common, d.type, d.streamCount, d.maxConcurrentStreams,
        d.bytesRead > 32, d.bytesWritten, d.framesSent, d.framesReceived,
        d.streamAverageDuration > 0, d.pingRTT > 0]);
    }
  }
});
observer.observe({ type: 'http2' });
const server = http2.performServerHandshake(a);
const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
const ended = new Promise(resolve => server.once('close', resolve));
server.on('stream', stream => {
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  stream.on('end', () => {
    stream.respond({}, { sendDate: false });
    stream.write('hello');
    stream.end(Buffer.concat(chunks));
  });
});
client.once('connect', async () => {
  await new Promise((resolve, reject) => client.ping(err => err ? reject(err) : resolve()));
  const req = client.request({ ':method': 'POST' });
  req.end('123');
  req.resume();
  await new Promise(resolve => req.once('close', resolve));
  await new Promise(resolve => client.close(resolve));
  await ended;
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  observer.disconnect();
  if (rows.length !== 4) throw new Error('missing session or stream entries');
  rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  console.log(JSON.stringify([rows, performance.getEntriesByType('http2').length]));
  clearTimeout(watchdog);
  console.log('closed');
});
