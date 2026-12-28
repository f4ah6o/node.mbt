'use strict';
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { fstatSync } = require('node:fs');

if (process.argv[2] === 'child') {
  process.once('message', value => {
    const answer = {
      fd: process.channel.fd,
      socket: fstatSync(process.channel.fd).isSocket(),
      clean: process.env.NODE_CHANNEL_FD === undefined &&
        process.env.NODE_CHANNEL_SERIALIZATION_MODE === undefined,
      value: value.text,
      bytes: Array.from(value.bytes),
    };
    process.send(answer, () => process.disconnect());
  });
} else (async () => {
  for (const fd of [0, 1, 2, 3, 4, 7]) {
    const stdio = Array(Math.max(3, fd + 1)).fill('ignore');
    stdio[fd] = 'ipc';
    const serialization = fd % 2 ? 'json' : 'advanced';
    const child = fork(__filename, ['child'], {
      execPath:process.argv[2] || process.execPath, stdio, serialization,
    });
    const parentSocket = fstatSync(child.channel.fd).isSocket();
    const events = [], replies = [];
    for (const event of ['spawn', 'message', 'disconnect', 'exit', 'close'])
      child.on(event, () => events.push(event));
    child.on('message', value => replies.push(value));
    const closed = once(child, 'close');
    const bytes = serialization === 'json' ? [0, 1, 255] : Buffer.from([0, 1, 255]);
    const accepted = child.send({ text: '親から子へ', bytes });
    const result = await closed;
    // EOF and process exit may race. Both must precede close.
    const before = (a, b) => events.indexOf(a) !== -1 && events.indexOf(a) < events.indexOf(b);
    console.log(JSON.stringify([fd, serialization, child.stdio, parentSocket, accepted, replies,
      result, events.length, before('spawn', 'message'), before('message', 'disconnect'),
      before('disconnect', 'close'), before('exit', 'close'), child.connected, child.channel]));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
