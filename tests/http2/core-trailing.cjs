'use strict';
const h2 = require('node:http2');
const { once } = require('node:events');
async function exercise(mode) {
  const seen = [],
    sent = [];
  const server = h2.createServer();
  server.on('stream', (stream) => {
    stream.resume();
    stream.respond({ ':status': 200 }, { waitForTrailers: true, sendDate: false });
    if (mode !== 'implicit')
      stream.on('wantTrailers', () => {
        const headers = mode === 'empty' ? {} : { 'x-suffix': 'finished' };
        stream.sendTrailers(headers);
        sent.push([stream.sentTrailers === headers, stream.sentTrailers]);
      });
    stream.on('close', () => sent.push([stream.rstCode, stream.sentTrailers]));
    stream.end('data');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  const req = client.request();
  req.on('trailers', (fields, flags, raw) => seen.push(['trailers', fields, flags, raw]));
  req.on('data', (chunk) => seen.push(['data', String(chunk)]));
  req.on('end', () => seen.push('end'));
  await once(req, 'close');
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([mode, sent, seen]));
}
(async () => {
  for (const mode of ['implicit', 'empty', 'explicit']) await exercise(mode);
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
