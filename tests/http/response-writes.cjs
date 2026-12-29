'use strict';

const http = require('node:http');
const { finished } = require('node:stream');

async function probe(mode) {
  const events = [], writes = [];
  const server = http.createServer((req, res) => {
    res.sendDate = false;
    const socket = res.socket;
    const write = socket.write;
    // Observe the public transport calls as well as the client's decoded body.
    socket.write = function (chunk, enc, cb) {
      writes.push([typeof chunk === 'string' ? 'string' : 'bytes', String(chunk),
        typeof enc === 'string' ? enc : null, typeof enc === 'function' || typeof cb === 'function',
        this.writableCorked]);
      return write.apply(this, arguments);
    };
    res.once('finish', () => events.push('finish'));
    res.once('close', () => {
      events.push('close');
      finished(res, err => events.push(['after', err?.code]));
    });
    if (mode.startsWith('cork')) { res.cork(); res.cork(); }
    if (mode !== 'length') res.writeHead(200, { 'x-test': 'ok' });
    if (mode.startsWith('cork')) res.uncork();
    if (mode.endsWith('parts')) {
      res.write('Ω', () => events.push('part1'));
      res.write(Buffer.from('b'), () => events.push('part2'));
    }
    res.end(mode.endsWith('bin') ? Buffer.from('ab') : 'あ', () => events.push('ended'));
    finished(res, err => events.push(['before', err?.code]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const data = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, agent: false }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString()));
      res.on('error', reject);
    }).on('error', reject);
  });
  await new Promise(resolve => server.close(resolve));
  await new Promise(setImmediate);
  console.log(JSON.stringify([mode, writes, events, data]));
}

module.exports = async function responseWrites() {
  for (const mode of ['cork', 'cork-bin', 'cork-parts', 'parts', 'direct', 'bin', 'length']) await probe(mode);
};
