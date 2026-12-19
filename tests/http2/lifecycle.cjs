'use strict';

const http2 = require('node:http2');
const tls = require('node:tls');
const fs = require('node:fs');
const pair = require('./duplex.cjs');
const watchdog = setTimeout(() => { throw new Error('HTTP/2 lifecycle stalled'); }, 5000);
function once(source, event) { return new Promise(resolve => source.once(event, resolve)); }
function record(...events) { console.log(JSON.stringify(events)); }
function check(fn) {
  try { return fn(); } catch (err) { return err.code; }
}

async function pending(mode) {
  const [a, b] = pair();
  const events = [];
  const server = http2.createSecureServer({
    cert: fs.readFileSync('server.pem'), key: fs.readFileSync('server.key'),
  });
  server.on('stream', (stream, fields) => {
    events.push(['peer', stream.id, fields[':method'], fields[':scheme']]);
    stream.resume();
    stream.respond();
    stream.end('hello');
  });
  server.emit('connection', a);
  const client = http2.connect('https://localhost', {
    createConnection: () => tls.connect({
      socket: b, ca: fs.readFileSync('ca.pem'), servername: 'localhost', ALPNProtocols: ['h2'],
    }),
  });
  function snapshot(event) {
    events.push([event, client.connecting, client.closed, client.destroyed, client.pendingSettingsAck,
      client.encrypted, client.alpnProtocol, client.localSettings.maxHeaderSize,
      client.remoteSettings.maxHeaderSize, !!client.socket]);
  }
  snapshot('start');
  const closed = once(client, 'close');
  client.on('error', err => events.push(['error', err.code]));
  client.on('connect', () => snapshot('connect'));
  client.once('close', () => snapshot('close'));
  if (mode === 'ping') {
    events.push(['queued ping', client.ping(Buffer.from('12345678'), (err, ms, data) => {
      events.push(['ping', err?.code, data?.length]);
    })]);
  }
  const request = client.request({ ':path': '/message' });
  request.on('ready', () => events.push(['ready', request.id]));
  request.on('response', headers => events.push(['response', headers[':status']]));
  request.on('error', err => events.push(['request error', err.code]));
  request.on('end', () => events.push(['request end', request.id]));
  request.on('close', () => {
    events.push(['request close', request.id, request.rstCode]);
    if (!client.closed && !client.destroyed) client.close();
  });
  request.resume();
  if (mode === 'close') client.close(() => events.push(['callback']));
  if (mode === 'destroy') client.destroy();
  snapshot('queued');
  await closed;
  await new Promise(setImmediate);
  record(mode, events);
  a.destroy();
  b.destroy();
}

async function active(fail) {
  const [a, b] = pair();
  const events = [];
  const server = http2.performServerHandshake(a);
  const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
  await once(client, 'localSettings');
  const stream = client.request({ ':method': 'POST' });
  const closed = once(client, 'close');
  stream.on('aborted', () => events.push(['aborted', stream.rstCode, stream.closed]));
  stream.on('error', err => events.push(['stream error', err.message]));
  stream.on('close', () => events.push(['stream close', stream.rstCode, stream.aborted, !!stream.session]));
  client.on('error', err => events.push(['session error', err.message]));
  client.on('close', () => events.push(['session close', client.closed, client.destroyed]));
  client.destroy(fail ? new Error('stopped') : undefined);
  await closed;
  await new Promise(setImmediate);
  events.push(['after', check(() => client.ping(() => {})), check(() => client.setLocalWindowSize(1024)),
    check(() => client.settings({})), check(() => client.ref())]);
  record('active', fail, events);
  server.destroy();
  a.destroy();
  b.destroy();
}

async function pausedAtEnd() {
  const [a, b] = pair();
  const events = [];
  const server = http2.performServerHandshake(a);
  const client = http2.connect('http://127.0.0.1', { createConnection: () => b });
  server.once('stream', stream => {
    stream.resume();
    stream.respond({}, { waitForTrailers: true });
    stream.on('wantTrailers', () => stream.sendTrailers({ 'x-end': 'yes' }));
    stream.end('last');
  });
  await once(client, 'connect');
  const request = client.request({});
  request.on('data', chunk => {
    events.push(['data', chunk.toString()]);
    request.pause();
  });
  request.on('trailers', fields => events.push(['trailers', fields['x-end'], request.readableFlowing]));
  request.on('end', () => events.push(['end', request.readableLength, request.readableFlowing]));
  await once(request, 'close');
  record('paused', events, request.rstCode);
  await new Promise(resolve => client.close(resolve));
  server.close();
}

async function main() {
  for (const mode of ['close', 'ping', 'destroy']) await pending(mode);
  await active(false);
  await active(true);
  await pausedAtEnd();
  clearTimeout(watchdog);
  console.log('closed');
}
main();
