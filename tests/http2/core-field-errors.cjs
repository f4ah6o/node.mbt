'use strict';

const http2 = require('node:http2');
const { once } = require('node:events');
const checks = [],
  streamErrors = [];
function probe(label, operation) {
  try {
    const result = operation();
    if (result?.on) result.on('error', (e) => streamErrors.push([label, e.name, e.code]));
    checks.push([label, 'ok']);
  } catch (error) {
    checks.push([label, error.name, error.code, error.message]);
  }
}
(async () => {
  const server = http2.createServer();
  server.on('stream', (stream) => {
    stream.resume();
    for (const value of [101, 99, 200, '300']) {
      probe('info.' + value, () => stream.additionalHeaders({ ':status': value }));
    }
    probe('pseudo', () => stream.additionalHeaders({ ':method': 'GET' }));
    probe('respond', () => stream.respond({ ':path': '/' }));
    probe('push', () => stream.pushStream({ connection: 'close' }, () => {}));
    probe('early', () => stream.sendTrailers({}));
    stream.respond({ ':status': 200 }, { waitForTrailers: true, sendDate: false });
    probe('late', () => stream.additionalHeaders({ ':status': 103 }));
    stream.on('wantTrailers', () => {
      stream.sendTrailers({ 'x-last': '1' });
      probe('twice', () => stream.sendTrailers({}));
    });
    stream.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = http2.connect('http://127.0.0.1:' + server.address().port);
  for (const [name, value] of Object.entries({
    'user-agent': ['first', 'last'],
    ':status': 201,
    'transfer-encoding': 'chunked',
    te: 'extra',
  })) {
    probe(name, () => client.request({ [name]: value }));
  }
  const req = client.request();
  req.resume();
  await once(req, 'close');
  probe('closed', () => req.sendTrailers({}));
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([checks, streamErrors]));
  console.log('closed');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
