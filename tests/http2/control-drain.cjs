'use strict';
const h2 = require('node:http2');
const { once } = require('node:events');
// A peer reset with NO_ERROR may cancel the outgoing upload without
// discarding a response already waiting on the paused readable side.
async function probe(held) {
  const body = Buffer.alloc(257, 0x6d);
  const server = h2.createServer();
  const events = [],
    chunks = [];
  server.on('stream', (stream) => {
    stream.on('error', (err) => events.push(['server-error', err.code]));
    stream.resume();
    stream.respond({ ':status': 201 });
    stream.write(body, () => stream.close());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  const req = client.request({ ':method': 'POST' });
  req.on('response', (headers) => events.push(['response', headers[':status']]));
  req.on('data', (data) => chunks.push(data));
  req.on('end', () => events.push(['end', Buffer.concat(chunks).equals(body)]));
  req.on('error', (err) => events.push(['error', err.code]));
  if (held) {
    req.pause();
    req.read(0);
  }
  req.on('aborted', () => {
    events.push(['aborted', req.destroyed, req.rstCode]);
    if (held)
      setImmediate(() => {
        events.push(['resume', req.destroyed, req.readableLength]);
        req.resume();
      });
  });
  req.write('open upload');
  await new Promise((resolve) => req.on('close', resolve));
  events.push(['close', req.readableEnded, req.destroyed, req.rstCode]);
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([held, events]));
}
(async () => {
  await probe(false);
  await probe(true);
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
