'use strict';

const http = require('node:http');
const { Duplex } = require('node:stream');

function connection(server) {
  const socket = new Duplex({
    read() {},
    write(data, encoding, done) { done(); },
  });
  socket.setTimeout = socket.setKeepAlive = socket.setNoDelay = () => socket;
  server.emit('connection', socket);
  return socket;
}

async function receive(sizes, split, text) {
  const rows = [];
  let done;
  const finished = new Promise(resolve => { done = resolve; });
  const server = http.createServer((req, res) => {
    if (text) req.setEncoding('utf8');
    req.on('data', chunk => rows.push([typeof chunk, chunk.length, chunk[0], chunk.at(-1)]));
    req.on('end', () => {
      res.end('ok');
      done();
    });
  });
  const socket = connection(server);
  const body = sizes.map((n, i) => n.toString(16) + '\r\n' + String(i % 10).repeat(n) + '\r\n');
  const header = 'POST / HTTP/1.1\r\nHost: loopback\r\nTransfer-Encoding: chunked\r\n\r\n';
  if (split) {
    socket.push(Buffer.from(header + body.shift()));
    await new Promise(resolve => setImmediate(resolve));
    socket.push(Buffer.from(body.join('') + '0\r\n\r\n'));
  } else {
    socket.push(Buffer.from(header + body.join('') + '0\r\n\r\n'));
  }
  await finished;
  socket.destroy();
  console.log(JSON.stringify([sizes.length, sizes[0], split, text, rows]));
}

// An early reply must leave the parser attached until the remaining body
// has been read. Once idle it must not retain a reference to either request.
async function retention(early) {
  const rows = [];
  const server = http.createServer((req, res) => {
    const parser = socket.parser;
    function mark(stage) {
      rows.push([stage, parser?.incoming === req, parser?.incoming === null, req.readableEnded]);
    }
    mark('request');
    res.on('finish', () => {
      mark('finish');
      if (early) setImmediate(() => socket.push(Buffer.from('ok')));
    });
    req.on('end', () => {
      mark('end');
      if (!early) res.end('ok');
    });
    req.resume();
    if (early) res.end('ok');
  });
  const socket = connection(server);
  socket.push(Buffer.from('POST / HTTP/1.1\r\nHost: loopback\r\nContent-Length: 2\r\n\r\n' +
    (early ? '' : 'ok')));
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  rows.push(['idle', socket.parser?.incoming === null]);
  socket.destroy();
  console.log(JSON.stringify([early, rows]));
}

module.exports = async () => {
  for (const split of [false, true]) {
    for (const sizes of [[1, 2, 3], [32768, 32768], [32768, 32769], [65537, 5],
      [40000, 40000, 40000], [80000, 1, 3], Array(1024).fill(75)]) {
      await receive(sizes, split, false);
    }
    await receive([3, 3, 5], split, true);
    await retention(split);
  }
};
