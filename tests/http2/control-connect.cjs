'use strict';
const h2 = require('node:http2');
const { once } = require('node:events');
(async () => {
  // Extended CONNECT cannot be turned off after it has been advertised.
  const events = [];
  const server = h2.createServer({ settings: { enableConnectProtocol: true } });
  server.on('session', (session) => session.settings({ enableConnectProtocol: false }));
  server.on('sessionError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  client.on('remoteSettings', (s) => events.push(['remote', s.enableConnectProtocol]));
  client.on('error', (e) => events.push(['error', e.name, e.code, e.errno, e.message]));
  await new Promise((resolve) => client.once('close', resolve));
  events.push(['close', client.destroyed, client.closed]);
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify(events));
  console.log('closed');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
