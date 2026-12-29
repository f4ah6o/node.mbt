'use strict';

// Compare completion after a write to HEAD, 204 and 304 responses with no body on the wire.

const h2 = require('node:http2');

async function test(mode, status) {
  const serverRows = [],
    clientRows = [];
  const server = h2.createServer((req, res) => {
    const stream = res.stream;
    const record = (event, ...more) =>
      serverRows.push([
        event,
        ...more,
        res.headersSent,
        res.finished,
        res.writableFinished,
        stream.writableEnded,
        stream.destroyed,
        stream.closed,
      ]);
    const cb = (event) =>
      function (err) {
        record(event, err?.name, err?.code, this === stream, this === res);
      };
    stream.on('error', (e) => record('stream-error', e.code));
    stream.on('aborted', () => record('aborted'));
    stream.on('close', () => record('stream-close'));
    res.on('finish', () => record('finish'));
    res.on('close', () => record('close'));
    res.sendDate = false;
    record('start');
    res.writeHead(status, { 'x-note': 'one' });
    if (mode === 'write') record('write', res.write('data', cb('write-cb')));
    res.end(mode === 'end' ? 'data' : undefined, cb('end-cb'));
    record('end');
    process.nextTick(() => record('tick'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  await new Promise((done) => {
    const req = client.request({ ':method': status === 200 ? 'HEAD' : 'GET' });
    req.on('response', (h, flags) => clientRows.push([h[':status'], h['x-note'], flags]));
    req.on('data', (data) => clientRows.push(['body', String(data)]));
    req.on('error', (e) => clientRows.push(['error', e.code]));
    req.on('close', done);
    req.resume();
    req.end();
  });
  await new Promise((resolve) => client.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([mode, status, serverRows, clientRows]));
}
(async () => {
  for (const code of [200, 204, 304]) for (const mode of ['empty', 'end', 'write']) await test(mode, code);
})()
  .then(() => console.log('closed'))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
