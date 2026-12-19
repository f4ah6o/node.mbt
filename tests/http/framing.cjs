'use strict';

const { Writable } = require('node:stream');
const { ServerResponse } = require('node:http');

// Framing depends on what was known when the first byte was sent. Compare the
// complete HTTP/1 response and public state, including bodyless responses.
async function exchange(method, minor, status, mode) {
  const chunks = [], events = [];
  const socket = new Writable({
    write(data, enc, done) { chunks.push(Buffer.from(data)); done(); },
  });
  const res = new ServerResponse({ method, httpVersionMajor: 1, httpVersionMinor: minor, headers: {} });
  res.sendDate = false;
  res.assignSocket(socket);
  res.statusCode = status;
  function mark(tag) {
    events.push([tag, res.writableCorked, res.writableLength, res.headersSent,
      res.chunkedEncoding, res.shouldKeepAlive]);
  }
  res.on('finish', () => mark('finish'));
  if (mode === 'manual') res.setHeader('Content-Length', '4');
  if (mode === 'early' || mode === 'manual') res.writeHead(status);
  if (mode === 'flush') res.flushHeaders();
  if (mode === 'none') res.end();
  else if (mode === 'single') res.end('body');
  else {
    res.write('bo', () => mark('write'));
    mark('written');
    res.end('dy');
  }
  await new Promise(setImmediate);
  console.log(JSON.stringify([method, minor, status, mode, Buffer.concat(chunks).toString(), events]));
  socket.destroy();
}

module.exports = async function framing() {
  for (const method of ['GET', 'HEAD']) {
    for (const minor of [0, 1]) {
      for (const status of [200, 204, 304]) {
        for (const mode of ['none', 'single', 'stream', 'manual', 'early', 'flush']) {
          if (status !== 200 && mode === 'manual') continue;
          await exchange(method, minor, status, mode);
        }
      }
    }
  }
};
