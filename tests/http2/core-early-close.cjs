'use strict';
const h2 = require('node:http2');
const events = require('node:events');
async function probe(pending) {
  const order = [];
  const server = h2.createServer((request, response) => {
    request.resume();
    response.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await events.once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  function mark(event) {
    order.push([event, client.connecting, client.closed, client.destroyed]);
  }
  client.on('error', (err) => mark(err.code));
  client.on('connect', () => mark('connect'));
  const closed = new Promise((resolve) =>
    client.on('close', () => {
      mark('close');
      resolve();
    }),
  );
  if (pending) {
    const req = client.request();
    req.on('response', (h) => order.push(['status', h[':status']]));
    req.on('error', (err) => order.push(['error', err.code]));
    req.on('end', () => mark('end'));
    req.resume();
  }
  mark('before');
  client.close(() => mark('callback'));
  mark('after');
  await closed;
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([pending, order]));
}
(async () => {
  await probe(false);
  await probe(true);
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
