'use strict';
const { fork } = require('node:child_process');
const { Socket } = require('node:net');
const { once } = require('node:events');
const fs = require('node:fs');

if (process.argv[2] === 'child') {
  const socket = new Socket({ fd: 3, allowHalfOpen: true });
  const received = [];
  socket.on('data', chunk => received.push(chunk));
  socket.on('end', () => {
    const bytes = Buffer.concat(received);
    // Reply after the peer shuts down its write side.
    socket.end(Buffer.from([bytes[0], bytes[1], bytes.at(-1)]));
    fs.writeSync(5, 'extra \u2603');
    process.send([bytes.length, bytes.indexOf(42), socket instanceof Socket],
      () => process.disconnect());
  });
} else (async () => {
  const child = fork(__filename, ['child'], {
    execPath:process.argv[2] || process.execPath,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'ipc', -1, null],
  });
  const closed = once(child, 'close');
  const shapes = child.stdio.map(pipe => pipe && [pipe instanceof Socket,
    pipe.readable, pipe.writable, pipe.allowHalfOpen]);
  const fromPeer = [], extra = [], messages = [];
  const duplex = child.stdio[3];
  duplex.on('data', chunk => fromPeer.push(chunk));
  child.stdio[5].setEncoding('utf8').on('data', chunk => extra.push(chunk));
  child.on('message', message => messages.push(message));
  duplex.cork();
  duplex.write(Buffer.from([17, 0]));
  duplex.write(Buffer.alloc(260000, 42));
  duplex.uncork();
  duplex.end(Buffer.from([255]));
  const status = await closed;
  console.log(JSON.stringify([status, shapes, messages, [...Buffer.concat(fromPeer)],
    extra.join(''), duplex.writableFinished, duplex.readableEnded]));
})().catch(error => { console.error(error); process.exitCode = 1; });
