'use strict';
const h2 = require('node:http2');
const { once } = require('node:events');
(async () => {
  const log = [],
    info = [];
  const server = h2.createServer();
  server.on('stream', (stream) => {
    stream.resume();
    for (const status of ['103.75', 101.25, 'invalid', 102.9, 4294967399]) {
      const fields = Object.freeze({ ':status': status, 'x-a': 'first' });
      try {
        stream.additionalHeaders(fields);
        const sent = stream.sentInfoHeaders.at(-1);
        log.push([
          status,
          'sent',
          sent[':status'],
          sent === fields,
          Object.getPrototypeOf(sent) === null,
        ]);
      } catch (e) {
        log.push([status, e.name, e.code, e.message]);
      }
    }
    stream.respond({ ':status': 204 });
    stream.on('close', () => {
      try {
        stream.additionalHeaders({ ':status': 103 });
      } catch (e) {
        log.push(['after', e.name, e.code, e.message]);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  const request = client.request();
  request.on('headers', (h) => info.push([h[':status'], h['x-a']]));
  request.resume();
  await once(request, 'close');
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([log, info]));
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
