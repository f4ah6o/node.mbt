'use strict';
const h2 = require('node:http2');
const { once } = require('node:events');
async function one(code, mode) {
  const received = [],
    trace = [],
    writes = [];
  const server = h2.createServer();
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  server.on('stream', (stream) => {
    received.push(stream.id);
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    for (const name of ['aborted', 'end', 'error', 'close']) {
      stream.on(name, (err) => {
        received.push([name, err?.code]);
        if (name === 'close') {
          received.push([stream.rstCode, Buffer.concat(chunks).toString()]);
          finish();
        }
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  const req = client.request({ ':method': mode === 'get' ? 'GET' : 'POST' });
  function mark(name) {
    trace.push([name, req.id, req.pending, req.closed, req.destroyed, req.rstCode, req.aborted]);
  }
  const closed = new Promise((resolve) => req.on('close', resolve));
  for (const name of ['ready', 'aborted', 'finish', 'end', 'error', 'close']) {
    req.on(name, (err) => {
      if (name === 'error') trace.push([err.name, err.code, err.message]);
      mark(name);
    });
  }
  if (mode === 'end') {
    for (const data of ['a', 'bb', 'ccc']) {
      req.write(data, (err) => writes.push([data, err?.code]));
      writes.push(req.bufferSize);
    }
    req.end();
  }
  req.close(code, () => mark('callback'));
  req.close(8, () => mark('ignored'));
  mark('after');
  req.resume();
  await closed;
  await done;
  client.close();
  await once(client, 'close');
  await new Promise((r) => server.close(r));
  console.log(JSON.stringify([code, mode, trace, received, writes]));
}
(async () => {
  for (const [code, mode] of [
    [1, 'get'],
    [8, 'open'],
    [0, 'end'],
  ])
    await one(code, mode);
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
