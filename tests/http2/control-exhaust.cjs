'use strict';
const h2 = require('node:http2');
const { once } = require('node:events');
const util = require('node:util');
function inspect(target, labels) {
  const s = util.inspect(target);
  return [s.slice(0, s.indexOf(' {')), ...labels.map((k) => s.includes('  ' + k + ':'))];
}
(async () => {
  const seen = [],
    trace = [];
  const server = h2.createServer();
  server.on('stream', (stream, headers) => {
    seen.push([
      headers[':path'],
      stream.id,
      inspect(stream, ['state', 'id', 'readableState', 'writableState']),
    ]);
    stream.respond({ ':status': 204 });
    stream.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  await once(client, 'connect');
  trace.push(
    inspect(client, ['type', 'closed', 'destroyed', 'state', 'localSettings', 'remoteSettings']),
  );
  for (const size of [131072, 1024, 65535]) {
    client.setLocalWindowSize(size);
    const s = client.state;
    trace.push([s.effectiveLocalWindowSize, s.localWindowSize, s.remoteWindowSize]);
  }
  const max = 2 ** 31 - 1;
  client.setNextStreamID(max - 2);
  for (const path of ['/penultimate', '/last', '/overflow']) {
    const history = [];
    const req = client.request({ ':path': path });
    history.push(['open', req.id, req.pending, req.destroyed]);
    req.on('response', (h) => history.push(['response', h[':status']]));
    req.on('error', (e) => history.push(['error', e.name, e.code, e.message]));
    req.on('end', () => history.push(['end']));
    req.resume();
    await new Promise((resolve) => req.once('close', resolve));
    history.push(['close', req.rstCode, req.destroyed, client.destroyed]);
    trace.push([path, history]);
  }
  client.close();
  await once(client, 'close');
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify([seen, trace]));
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
