'use strict';

const http = require('node:http');
const events = require('node:events');

async function exchange(mode) {
  let release;
  const received = new Promise(resolve => { release = resolve; });
  const server = http.createServer(async (req, res) => {
    res.setHeader('x-response', 'application');
    res.setHeader('Set-Cookie', 'example=local');
    if (mode === 'staged') res.writeHead(202);
    if (mode === 'started') {
      res.write('incomplete');
      await received;
    }
    throw new Error('application error');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const rows = [];
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    const req = http.get({ host: '127.0.0.1', port: server.address().port, agent: false }, res => {
      rows.push([res.statusCode, res.headers['x-response'], res.headers['set-cookie']]);
      let text = '';
      res.on('data', part => { text += part; release(); });
      res.on('aborted', () => rows.push('aborted'));
      res.on('error', err => rows.push([err.code, err.message]));
      res.on('end', () => rows.push('end'));
      res.on('close', () => { rows.push(['close', text, res.complete]); resolve(); });
    });
    req.on('error', err => { rows.push(['request', err.code]); resolve(); });
  });
  await new Promise(resolve => server.close(resolve));
  console.log(JSON.stringify([mode, rows]));
}

module.exports = async function responseErrors() {
  const previous = events.captureRejections;
  events.captureRejections = true;
  try {
    for (const mode of ['initial', 'staged', 'started']) await exchange(mode);
    const server = http.createServer();
    const marker = new Error('event error');
    server.once('other', async () => { throw marker; });
    const error = new Promise(resolve => server.once('error', resolve));
    server.emit('other');
    console.log(JSON.stringify(['other', await error === marker]));
  } finally {
    events.captureRejections = previous;
  }
};
