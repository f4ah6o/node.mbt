'use strict';
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const { exchange } = require('./duplex.cjs');

const server = createServer();
const io = new Server(server, { serveClient: false });
io.on('connection', socket => {
  socket.on('request', (name, ack) => ack('hello ' + name));
});

async function request(query, packet = '') {
  const method = packet ? 'POST' : 'GET';
  const body = Buffer.from(packet);
  const chunks = [
    method + ' /socket.io/?' + query + ' HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n',
    'Content-Type: text/plain; charset=utf-8\r\nContent-Length: ' + body.length + '\r\n\r\n',
  ];
  if (packet) chunks.push(body);
  const bytes = (await exchange(server, chunks)).toString();
  const offset = bytes.indexOf('\r\n\r\n');
  if (offset < 0) throw new Error('missing HTTP response');
  return [Number(bytes.split(' ')[1]), bytes.slice(offset + 4)];
}

async function main() {
  const query = 'EIO=4&transport=polling';
  const [status, packet] = await request(query);
  if (status !== 200 || packet[0] !== '0') throw new Error('missing Engine.IO session');
  const { sid, upgrades, pingInterval, pingTimeout } = JSON.parse(packet.slice(1));
  if (!sid) throw new Error('empty Engine.IO sid');
  console.log(JSON.stringify([status, upgrades, pingInterval, pingTimeout]));

  const session = query + '&sid=' + encodeURIComponent(sid);
  const open = await request(session, '40');
  const [connected, connect] = await request(session);
  if (!connect.startsWith('40') || !JSON.parse(connect.slice(2)).sid) {
    throw new Error('missing Socket.IO sid');
  }
  console.log(JSON.stringify([open, connected]));
  const sent = await request(session, '421["request","試験"]');
  const ack = await request(session);
  console.log(JSON.stringify([sent, ack]));
  console.log(JSON.stringify(await request(session, '1')));
  console.log(JSON.stringify(await request(query + '&sid=missing')));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => io.close());
