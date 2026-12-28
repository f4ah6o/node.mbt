'use strict';
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { writeSync } = require('node:fs');

if (process.argv[2] === 'child') {
  // Send the header in pieces and stop partway through the body. No
  // allocation is proportional to the declared (unsigned 32-bit) size.
  const frame = Buffer.alloc(6, 0x55);
  frame.writeUInt32BE(Number(process.argv[3]));
  writeSync(process.channel.fd, frame.subarray(0, 3));
  setImmediate(() => writeSync(process.channel.fd, frame.subarray(3)));
} else (async () => {
  for (const size of [3, 65536, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1]) {
    const child = fork(__filename, ['child', String(size)], {
      serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let messages = 0, disconnected = 0, stderr = '';
    child.stderr.setEncoding('utf8').on('data', s => stderr += s);
    child.on('message', () => messages++);
    child.on('disconnect', () => disconnected++);
    const closed = await once(child, 'close');
    console.log(JSON.stringify([size, closed, child.connected, messages, disconnected, stderr]));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
