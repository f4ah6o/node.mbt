'use strict';

const h2 = require('node:http2');
const events = require('node:events');
events.captureRejections = true;
async function exercise(mode) {
  const server = h2.createServer();
  const error = new Error('rejected');
  const side = [],
    peer = [];
  const source = mode.startsWith('request') ? 'request' : 'stream';
  server.on(source, async (item, response) => {
    const stream = source === 'request' ? item.stream : item;
    stream.on('error', (failure) => side.push(['error', failure === error]));
    if (source === 'request') {
      response.setHeader('x-before', 'before');
      if (mode === 'request-sent') response.write('partial');
    } else if (mode === 'stream-sent') stream.respond({ ':status': 202 });
    await Promise.resolve();
    throw error;
  });
  server.listen(0, '127.0.0.1');
  await events.once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  const req = client.request();
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (text) => {
    body += text;
  });
  req.on('error', (e) => peer.push(['error', e.code]));
  req.on('response', (h) => peer.push(['response', h[':status'], h['x-before']]));
  await new Promise((resolve) => req.on('close', resolve));
  client.close();
  await events.once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([mode, side, peer, body]));
}
(async () => {
  for (const mode of ['request', 'stream', 'stream-sent', 'request-sent']) await exercise(mode);
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
