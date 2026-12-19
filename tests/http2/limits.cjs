'use strict';

const http2 = require('node:http2');
const connect = require('node:util').promisify(http2.connect);
const pair = require('./duplex.cjs');
const watchdog = setTimeout(() => { throw new Error('stream limits stalled'); }, 4000);
function once(target, event) { return new Promise(resolve => target.once(event, resolve)); }

async function headerLimit(serverOptions, clientOptions) {
  const [a, b] = pair();
  const server = http2.performServerHandshake(a, serverOptions);
  const client = await connect('http://127.0.0.1', { createConnection: () => b, ...clientOptions });
  const done = Promise.all([once(server, 'close'), once(client, 'close')]);
  const events = [];
  server.on('stream', stream => {
    events.push(['stream', stream.id]);
    stream.resume();
    stream.respond({ ':status': 204 });
    stream.end();
  });
  await once(client, 'remoteSettings');
  const request = client.request({ 'x-unit': 'example' });
  request.on('error', error => events.push(['error', error.code, error.message]));
  request.on('response', headers => events.push(['response', headers[':status']]));
  request.resume();
  request.end();
  await once(request, 'close');
  events.push(['close', request.rstCode, request.aborted]);
  console.log(JSON.stringify(events));
  client.destroy();
  server.destroy();
  await done;
}
async function resets() {
  const [a, b] = pair();
  const server = http2.performServerHandshake(a);
  const client = await connect('http://127.0.0.1', { createConnection: () => b });
  const done = Promise.all([once(server, 'close'), once(client, 'close')]);
  const events = { server: [], client: [] };
  function observe(stream, role) {
    const rows = events[role];
    stream.on('aborted', () => rows.push(['aborted', stream.id, stream.writableEnded, stream.closed]));
    stream.on('error', error => rows.push(['error', stream.id, error.code]));
    stream.on('close', () => rows.push(['close', stream.id, stream.rstCode, stream.aborted,
      stream.writableEnded, stream.writableFinished]));
  }
  server.on('stream', (stream, headers) => {
    observe(stream, 'server');
    stream.close(Number(headers['x-code']));
  });
  for (const method of ['GET', 'POST']) {
    for (const code of [0, http2.constants.NGHTTP2_CANCEL, http2.constants.NGHTTP2_INTERNAL_ERROR]) {
      const request = client.request({ ':method': method, 'x-code': code });
      observe(request, 'client');
      request.resume();
      await once(request, 'close');
    }
  }
  client.close();
  server.close();
  await done;
  console.log(JSON.stringify(events));
}
async function main() {
  // A normal request contains four pseudo-headers and one custom field.
  await headerLimit({ maxHeaderListPairs: 4 }, {});
  await headerLimit({ maxHeaderListPairs: 5 }, {});
  await headerLimit({}, { maxSendHeaderBlockLength: 12 });
  await resets();
  clearTimeout(watchdog);
  console.log('closed');
}
main();
