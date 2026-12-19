'use strict';

const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const watchdog = setTimeout(() => { throw new Error('Informational response stalled'); }, 4000);
const sent = [], received = [];
function result(fn) {
  try { return fn(); } catch (err) { return [err.name, err.code]; }
}
const server = http2.createServer((req, res) => {
  for (const code of [99, 101, 200, '103', null]) {
    sent.push(['status', code, result(() => res.writeInformation(code))]);
  }
  for (const link of [null, undefined, [], 'invalid', ['</a>', 'bad']]) {
    sent.push(['hint', link, result(() => res.writeEarlyHints({ link }))]);
  }
  sent.push(['invalid', result(() => res.writeEarlyHints({ link: '</a>', 'x-phase': undefined })),
    result(() => res.writeEarlyHints({ link: '</a>', 'bad name': 'value' }))]);
  sent.push(['upgrade', result(() => res.stream.additionalHeaders({ ':status': 101 }))]);
  sent.push(['hints', res.writeEarlyHints({ link: ['</a>', '</b>'], 'x-phase': 'preload' },
    () => sent.push('hints callback'))]);
  sent.push(['info', res.writeInformation(102, { 'x-phase': 'processing' }, () => sent.push('info callback'))]);
  sent.push(['continue', res.writeContinue(() => sent.push('continue callback'))]);
  sent.push(['fields', res.headersSent, res.stream.sentInfoHeaders]);
  req.resume();
  res.end('ok');
  sent.push(['late', res.writeContinue(), res.writeInformation(102), res.writeEarlyHints({ link: '</late>' })]);
});
server.emit('connection', a);
const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
const req = client.request();
req.on('headers', fields => received.push([fields[':status'], fields.link, fields['x-phase']]));
req.on('continue', () => received.push('continue'));
req.on('response', fields => received.push(['response', fields[':status']]));
req.on('end', () => client.close());
req.resume();
client.on('close', () => {
  clearTimeout(watchdog);
  console.log(JSON.stringify([sent, received]));
  console.log('closed');
});
