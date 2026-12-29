'use strict';

// An error on the HTTP/2 stream does not imply a second error on the compatibility request.
const h2 = require('node:http2');
(async () => {
  const srv = [],
    cli = [];
  const reason = new Error('synthetic');
  const server = h2.createServer((req, res) => {
    for (const [name, emitter] of [
      ['request', req],
      ['response', res],
      ['stream', req.stream],
    ]) {
      for (const event of ['error', 'aborted', 'close', 'finish']) {
        emitter.on(event, (err) => srv.push([name, event, err === reason, err?.code]));
      }
    }
    res.write('partial');
    res.stream.destroy(reason);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  await new Promise((resolve) => {
    const req = client.request({ ':path': '/test' });
    req.on('response', (fields) => cli.push(['status', fields[':status']]));
    req.on('data', (part) => {
      cli.push(['body', String(part)]);
      client.destroy();
    });
    req.on('error', (e) => cli.push(['error', e.code]));
    req.on('close', resolve);
  });
  if (!client.destroyed) client.destroy();
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([srv, cli]));
})()
  .then(() => console.log('closed'))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
