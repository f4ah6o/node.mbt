'use strict';

// Rejection of a malformed path belongs to that stream. A following
// request on the same session must still complete normally.
const h2 = require('node:http2');
const { once } = require('node:events');
(async () => {
  const received = [];
  const server = h2.createServer((req, res) => {
    received.push(req.url);
    req.resume();
    res.end('done');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  for (const path of ['/first', '/invalid\u0001path', '/invalid\tpath', '/next']) {
    const trace = [];
    try {
      const req = client.request({ ':path': path });
      trace.push('returned');
      req.on('error', (e) => trace.push(['error', e.name, e.code, e.message]));
      req.on('response', (h) => trace.push(['response', h[':status']]));
      req.on('end', () => trace.push('end'));
      req.resume();
      await new Promise((resolve) => req.on('close', resolve));
      trace.push(['close', req.rstCode]);
    } catch (e) {
      trace.push(['thrown', e.name, e.code]);
    }
    console.log(JSON.stringify(trace));
  }
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify(received));
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
