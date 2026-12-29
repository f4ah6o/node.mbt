'use strict';
const assert = require('node:assert/strict');
const net = require('node:net');
const h2 = require('node:http2');
const { once } = require('node:events');

function frame(type, id, payload = Buffer.alloc(0), flags = 0) {
  const header = Buffer.alloc(9);
  header.writeUIntBE(payload.length, 0, 3);
  header[3] = type;
  header[4] = flags;
  header.writeUInt32BE(id, 5);
  return Buffer.concat([header, payload]);
}

async function open() {
  let peer;
  let sent = false;
  const server = net.createServer((socket) => {
    peer = socket;
    socket.on('error', () => {});
    socket.on('data', () => {
      if (!sent) {
        sent = true;
        socket.write(frame(4, 0)); // connection settings
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const client = h2.connect('http://127.0.0.1:' + server.address().port);
  const errors = [];
  client.on('error', (e) => errors.push([e.code, e.errno, e.message]));
  await once(client, 'remoteSettings');
  return { server, client, peer, errors };
}

async function connection(type, id, payload) {
  const { server, client, peer, errors } = await open();
  const closed = new Promise((r) => client.once('close', r));
  peer.write(frame(type, id, payload));
  await closed;
  assert.deepStrictEqual(errors, [['ERR_HTTP2_ERROR', -505, 'Protocol error']]);
  console.log(JSON.stringify([type, id, errors, client.closed, client.destroyed]));
  peer.destroy();
  await new Promise((r) => server.close(r));
}

async function healthy() {
  const { server, client, peer, errors } = await open();
  const ping = once(client, 'ping');
  peer.write(frame(6, 0, Buffer.from('12345678')));
  assert.equal((await ping)[0].toString(), '12345678');
  const closed = new Promise((r) => client.once('close', r));
  client.destroy();
  await closed;
  assert.deepStrictEqual(errors, []);
  console.log(JSON.stringify(['healthy', errors, client.destroyed]));
  peer.destroy();
  await new Promise((r) => server.close(r));
}

async function streamError() {
  const { server, client, peer, errors } = await open();
  const first = client.request();
  const firstErrors = [];
  first.on('error', (e) => firstErrors.push(e.code));
  const firstClosed = new Promise((r) => first.once('close', r));
  first.resume();
  // HPACK: status 200, literal invalid uppercase header X:a.
  peer.write(frame(1, first.id, Buffer.from([0x88, 0x40, 1, 0x58, 1, 0x61]), 5));
  await firstClosed;
  assert.equal(client.destroyed, false);
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(firstErrors, ['ERR_HTTP2_STREAM_ERROR']);

  const second = client.request();
  const response = once(second, 'response');
  const ended = once(second, 'end');
  second.resume();
  peer.write(frame(1, second.id, Buffer.from([0x88]), 5));
  assert.equal((await response)[0][':status'], 200);
  await ended;
  const closed = new Promise((r) => client.once('close', r));
  client.destroy();
  await closed;
  assert.deepStrictEqual(errors, []);
  console.log(JSON.stringify(['stream-error', firstErrors, errors, client.destroyed]));
  peer.destroy();
  await new Promise((r) => server.close(r));
}

(async () => {
  await connection(4, 1, Buffer.alloc(0)); // SETTINGS must be on stream 0
  await connection(6, 1, Buffer.alloc(8)); // PING must be on stream 0
  await connection(4, 0, Buffer.from([0, 2, 0, 0, 0, 2])); // invalid ENABLE_PUSH
  await healthy();
  await streamError();
  console.log('closed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
